import { closeSync, constants, fstatSync, mkdirSync, openSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
	digest,
	errors,
	FileError,
	inside,
	type FileTarget,
} from "./file-paths.ts";
import type { ToolResult } from "./index.js";
import type { ToolRequest } from "./tools.js";

type FileResult = {
	outcome: ToolResult["outcome"];
	verified?: FileTarget;
	passage?: { offset: number; source: string };
};

export function fileRecords(root: string, directory: string) {
	const file = join(directory, "files.sqlite");

	function use<T>(action: (db: DatabaseSync) => T) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const fd = openSync(
			file,
			constants.O_CREAT | constants.O_NOFOLLOW | constants.O_RDWR,
			0o600,
		);
		try {
			const info = fstatSync(fd);
			if (
				!info.isFile() ||
				info.nlink !== 1 ||
				(process.platform !== "win32" && info.mode & 0o077)
			)
				throw new FileError(errors.access);
		} finally {
			closeSync(fd);
		}
		const db = new DatabaseSync(file, { timeout: 5000 });
		try {
			db.exec(`
				PRAGMA synchronous = FULL;
				CREATE TABLE IF NOT EXISTS operations (
					id TEXT PRIMARY KEY,
					request TEXT NOT NULL,
					path TEXT,
					target TEXT,
					snapshot TEXT,
					outcome TEXT CHECK(outcome IS NULL OR json_valid(outcome))
				);
				CREATE INDEX IF NOT EXISTS file_paths ON operations(path);
				CREATE INDEX IF NOT EXISTS file_targets ON operations(target);
				CREATE TABLE IF NOT EXISTS selections (
					id TEXT PRIMARY KEY,
					target TEXT,
					version TEXT NOT NULL
				);
				CREATE INDEX IF NOT EXISTS selected_targets ON selections(target);
				CREATE TABLE IF NOT EXISTS passages (
					id TEXT PRIMARY KEY,
					offset INTEGER NOT NULL,
					source TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS attachments (
					scope TEXT NOT NULL,
					target TEXT NOT NULL,
					PRIMARY KEY(scope,target)
				);
			`);
			return action(db);
		} finally {
			db.close();
		}
	}

	function key({ runId, call }: ToolRequest) {
		return [
			digest(JSON.stringify([root, runId, call.id])),
			digest(
				JSON.stringify([
					call.name,
					Object.keys(call.arguments)
						.sort()
						.map((key) => [key, call.arguments[key]]),
				]),
			),
		] as const;
	}

	function resource(runId: string, path: string) {
		return digest(JSON.stringify([root, runId, path]));
	}

	function proposalId(keys: ReturnType<typeof key>) {
		return digest(JSON.stringify(keys));
	}

	function selectionVersion(file: FileTarget | FileError) {
		return digest(
			JSON.stringify(
				file instanceof FileError
					? [file.message]
					: [file.target, file.parent, file.stamp],
			),
		);
	}

	function snapshot(runId: string, file: FileTarget) {
		return digest(JSON.stringify([resource(runId, file.target), file.stamp]));
	}

	function conflictingVersion(
		db: DatabaseSync,
		{ runId, call }: ToolRequest,
		file: FileTarget | FileError,
	) {
		if (call.name !== "edit_file" || file instanceof FileError) return;
		const path = resource(runId, resolve(root, String(call.arguments.path)));
		const target = resource(runId, file.target);
		const last = db
			.prepare(`
			SELECT snapshot FROM operations
			WHERE (path=? OR target=?) AND snapshot IS NOT NULL
			ORDER BY rowid DESC LIMIT 1
		`)
			.get(path, target);
		if (last)
			return last.snapshot === snapshot(runId, file)
				? undefined
				: String(last.snapshot);
		const attachment = db
			.prepare(
				"SELECT version FROM selections WHERE (id=? OR target=?) AND version<>? LIMIT 1",
			)
			.get(path, target, selectionVersion(file));
		return attachment ? String(attachment.version) : undefined;
	}

	function remember(
		db: DatabaseSync,
		id: string,
		target: string | null,
		version: string,
	) {
		db.prepare(
			"INSERT OR IGNORE INTO selections(id,target,version) VALUES(?,?,?)",
		).run(id, target, version);
	}

	function attach(runId: string, path: string, file: FileTarget) {
		const target = resource(runId, file.target);
		use((db) => {
			db.prepare(
				"INSERT OR IGNORE INTO attachments(scope,target) VALUES(?,?)",
			).run(resource(runId, ""), target);
			if (!inside(root, file.target)) return;
			remember(
				db,
				resource(runId, resolve(root, path)),
				target,
				selectionVersion(file),
			);
		});
	}

	function attachmentCount(runId: string) {
		return use((db) =>
			Number(
				db
					.prepare("SELECT COUNT(*) AS total FROM attachments WHERE scope=?")
					.get(resource(runId, ""))?.total,
			),
		);
	}

	function attached({ runId, outcome }: ToolResult, name: string) {
		if (outcome.kind !== "effect" || typeof outcome.receipt.path !== "string")
			return false;
		const target = resource(runId, resolve(root, outcome.receipt.path));
		const named = name && resource(runId, resolve(root, name));
		const short = name === basename(outcome.receipt.path);
		return use((db) => {
			if (named) {
				const exact = db
					.prepare("SELECT target FROM selections WHERE id=? OR target=?")
					.get(named, named);
				if (exact) return exact.target === target;
				if (!short) return false;
			}
			return !!db
				.prepare("SELECT 1 FROM selections WHERE target=? LIMIT 1")
				.get(target);
		});
	}

	function proposedTarget(file: FileTarget | FileError) {
		return file instanceof FileError
			? null
			: `write:${digest(JSON.stringify([file.target, file.parent]))}`;
	}

	function propose(
		request: ToolRequest,
		file: FileTarget | FileError,
		target = file,
	) {
		use((db) => {
			const conflict = conflictingVersion(db, request, file);
			remember(
				db,
				proposalId(key(request)),
				conflict ? null : proposedTarget(target),
				conflict ?? selectionVersion(file),
			);
		});
	}

	function passage(request: ToolRequest) {
		return use((db) => {
			const row = db
				.prepare(
					"SELECT offset,source FROM passages JOIN operations USING(id) WHERE id=? AND request=?",
				)
				.get(...key(request));
			if (row)
				return { offset: Number(row.offset), source: String(row.source) };
		});
	}

	function read(request: ToolRequest): ToolResult | undefined {
		const saved = use((db) =>
			db
				.prepare("SELECT outcome FROM operations WHERE id=? AND request=?")
				.get(...key(request)),
		);
		if (typeof saved?.outcome === "string")
			return {
				runId: request.runId,
				call: request.call,
				outcome: JSON.parse(saved.outcome),
			};
	}

	async function perform(
		request: ToolRequest,
		file: FileTarget | FileError,
		action: () => Promise<FileResult>,
	) {
		const keys = key(request);
		const { call, runId } = request;
		const path = resource(runId, resolve(root, String(call.arguments.path)));
		const target =
			file instanceof FileError ? null : resource(runId, file.target);
		const acquired = use((db) =>
			db
				.prepare("INSERT OR IGNORE INTO operations(id,request) VALUES(?,?)")
				.run(...keys),
		);
		if (!acquired.changes) return read(request);
		const changed =
			(call.name === "edit_file" || call.name === "create_file") &&
			use((db) => {
				const version = selectionVersion(file);
				const proposed = db
					.prepare("SELECT target,version FROM selections WHERE id=?")
					.get(proposalId(keys));
				if (conflictingVersion(db, request, file)) return true;
				if (!proposed || proposed.version === version) return false;
				if (
					call.name !== "edit_file" ||
					file instanceof FileError ||
					proposed.target !== proposedTarget(file)
				)
					return true;
				return !db
					.prepare(`
					SELECT 1 FROM operations
					WHERE target=? AND snapshot=? AND json_extract(outcome,'$.kind')='effect'
					LIMIT 1
				`)
					.get(target, snapshot(runId, file));
			});
		const { outcome, verified, passage }: FileResult = changed
			? { outcome: { kind: "failed", reason: errors.changed } }
			: await action();
		const saved = use((db) => {
			if (passage)
				db.prepare("INSERT INTO passages(id,offset,source) VALUES(?,?,?)").run(
					keys[0],
					passage.offset,
					passage.source,
				);
			return db
				.prepare(
					"UPDATE operations SET outcome=?,path=?,target=?,snapshot=? WHERE id=? AND request=? AND outcome IS NULL",
				)
				.run(
					JSON.stringify(outcome),
					verified ? path : null,
					verified ? target : null,
					verified ? snapshot(runId, verified) : null,
					...keys,
				);
		});
		if (!saved.changes) return;
		return { runId: request.runId, call: request.call, outcome };
	}
	return {
		read,
		attach,
		attached,
		attachmentCount,
		passage,
		propose,
		perform,
		verifyResult: (result: ToolResult) =>
			isDeepStrictEqual(read(result), result),
	};
}
