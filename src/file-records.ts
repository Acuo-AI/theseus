import { closeSync, constants, fstatSync, mkdirSync, openSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { digest, errors, FileError, type FileTarget } from "./file-paths.ts";
import type { ToolResult } from "./index.js";
import type { ToolRequest } from "./tools.js";

type FileResult = { outcome: ToolResult["outcome"]; verified?: FileTarget };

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

	function remember(
		id: string,
		target: string | null,
		file: FileTarget | FileError,
	) {
		use((db) =>
			db
				.prepare(
					"INSERT OR IGNORE INTO selections(id,target,version) VALUES(?,?,?)",
				)
				.run(id, target, selectionVersion(file)),
		);
	}

	function attach(runId: string, path: string, file: FileTarget) {
		remember(
			resource(runId, resolve(root, path)),
			resource(runId, file.target),
			file,
		);
	}

	function propose(request: ToolRequest, file: FileTarget | FileError) {
		remember(proposalId(key(request)), null, file);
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
		const snapshot = (subject: FileTarget | FileError) =>
			subject instanceof FileError
				? null
				: digest(JSON.stringify([target, subject.stamp]));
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
					.prepare("SELECT version FROM selections WHERE id=?")
					.get(proposalId(keys));
				if (proposed && proposed.version !== version) return true;
				if (call.name !== "edit_file" || !target) return false;
				const last = db
					.prepare(`
					SELECT snapshot FROM operations
					WHERE (path=? OR target=?) AND json_extract(outcome,'$.kind') IN ('value','effect')
					ORDER BY rowid DESC LIMIT 1
				`)
					.get(path, target);
				if (last?.snapshot) return last.snapshot !== snapshot(file);
				return !!db
					.prepare(
						"SELECT 1 FROM selections WHERE (id=? OR target=?) AND version<>? LIMIT 1",
					)
					.get(path, target, version);
			});
		const { outcome, verified }: FileResult = changed
			? { outcome: { kind: "failed", reason: errors.changed } }
			: await action();
		const saved = use((db) =>
			db
				.prepare(
					"UPDATE operations SET outcome=?,path=?,target=?,snapshot=? WHERE id=? AND request=? AND outcome IS NULL",
				)
				.run(
					JSON.stringify(outcome),
					verified ? path : null,
					verified ? target : null,
					verified ? snapshot(verified) : null,
					...keys,
				),
		);
		if (!saved.changes) return;
		return { runId: request.runId, call: request.call, outcome };
	}
	return {
		read,
		attach,
		propose,
		perform,
		verifyResult: (result: ToolResult) =>
			isDeepStrictEqual(read(result), result),
	};
}
