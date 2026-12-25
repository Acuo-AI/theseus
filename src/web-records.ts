import { projectRoot } from "./file-paths.ts";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { ToolCall, ToolResult } from "./index.js";
import type { SessionScope } from "./sessions.js";
import type { ToolRequest } from "./tools.js";

export type Redirect = {
	kind: "redirect";
	call: ToolCall;
	url: string;
	visited: string[];
};

export function redirect(result: ToolResult) {
	const { call, outcome } = result;
	if (call.name !== "read_page" && call.name !== "search_web") return;
	if (outcome.kind !== "value") return;
	const value = outcome.value;
	if (
		value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		value.kind === "redirect"
	)
		return value as Redirect;
}

export function webRecords({
	directory = join(homedir(), ".theseus"),
	project = process.cwd(),
	host,
}: SessionScope) {
	const owner = [projectRoot(project), host ?? null];
	const file = join(directory, "web.sqlite");
	function use<T>(action: (db: DatabaseSync) => T) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const fd = openSync(
			file,
			constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
			0o600,
		);
		try {
			const info = fstatSync(fd);
			if (
				!info.isFile() ||
				info.nlink !== 1 ||
				(process.platform !== "win32" && info.mode & 0o077)
			)
				throw new Error("Check access to your saved web results.");
		} finally {
			closeSync(fd);
		}
		const db = new DatabaseSync(file, { timeout: 5000 });
		try {
			db.exec(
				"PRAGMA synchronous = FULL; CREATE TABLE IF NOT EXISTS evidence (id TEXT PRIMARY KEY, result TEXT NOT NULL CHECK(json_valid(result)), next TEXT UNIQUE)",
			);
			return action(db);
		} finally {
			db.close();
		}
	}
	const key = ({ runId, call }: ToolRequest) =>
		createHash("sha256")
			.update(JSON.stringify([owner, runId, call.id]))
			.digest("hex");
	function read(request: ToolRequest): ToolResult | undefined {
		const row = use((db) =>
			db.prepare("SELECT result FROM evidence WHERE id=?").get(key(request)),
		);
		if (typeof row?.result !== "string") return;
		const result: ToolResult = JSON.parse(row.result);
		if (
			result.runId === request.runId &&
			isDeepStrictEqual(result.call, request.call)
		)
			return result;
	}
	function save(result: ToolResult) {
		const next = redirect(result);
		use((db) =>
			db
				.prepare("INSERT INTO evidence VALUES (?,?,?)")
				.run(
					key(result),
					JSON.stringify(result),
					next ? key({ runId: result.runId, call: next.call }) : null,
				),
		);
		return result;
	}
	function previous(request: ToolRequest) {
		const row = use((db) =>
			db.prepare("SELECT result FROM evidence WHERE next=?").get(key(request)),
		);
		if (typeof row?.result !== "string") return;
		const result: ToolResult = JSON.parse(row.result);
		const next = redirect(result);
		if (
			!next ||
			result.runId !== request.runId ||
			!isDeepStrictEqual(next.call, request.call)
		)
			throw new Error("Check the saved redirect before continuing.");
		return next;
	}
	return {
		read,
		save,
		previous,
		verifyResult: (result: ToolResult) =>
			isDeepStrictEqual(read(result), result),
	};
}
