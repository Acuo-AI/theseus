import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	mkdirSync,
	openSync,
	realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { ToolResult } from "./index.js";
import type { SessionScope } from "./sessions.js";
import type { ToolRequest } from "./tools.js";

export function webRecords({
	directory = join(homedir(), ".theseus"),
	project = process.cwd(),
	host,
}: SessionScope) {
	const owner = [realpathSync(project), host ?? null];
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
				"PRAGMA synchronous = FULL; CREATE TABLE IF NOT EXISTS evidence (id TEXT PRIMARY KEY, result TEXT NOT NULL CHECK(json_valid(result)))",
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
		use((db) =>
			db
				.prepare("INSERT INTO evidence VALUES (?,?)")
				.run(key(result), JSON.stringify(result)),
		);
		return result;
	}
	return {
		read,
		save,
		verifyResult: (result: ToolResult) =>
			isDeepStrictEqual(read(result), result),
	};
}
