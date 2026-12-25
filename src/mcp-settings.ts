import { projectRoot } from "./file-paths.ts";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Tool, ToolResult } from "./index.js";
import type { SessionScope } from "./sessions.js";
import type { ToolRequest } from "./tools.js";

export type McpEndpoint =
	{ command: string[] } | { url: string; keyEnv?: string };
export type McpDefinition = Tool & { fingerprint: string };
export type McpServer = {
	label: string;
	name: string;
	endpoint: McpEndpoint;
	selected: McpDefinition[];
	revision: string;
};

export class McpError extends Error {}

export function mcpSettings({
	directory = join(homedir(), ".theseus"),
	project = process.cwd(),
	host,
}: SessionScope) {
	const scope = JSON.stringify([projectRoot(project), host ?? null]);
	const file = join(directory, "mcp.sqlite");

	function use<T>(action: (db: DatabaseSync) => T, readOnly = false) {
		if (!readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
		const fd = openSync(
			file,
			(readOnly ? constants.O_RDONLY : constants.O_RDWR | constants.O_CREAT) |
				constants.O_NOFOLLOW,
			0o600,
		);
		try {
			const info = fstatSync(fd);
			if (
				!info.isFile() ||
				info.nlink !== 1 ||
				(process.platform !== "win32" && info.mode & 0o077)
			)
				throw new McpError("Check access to your MCP settings.");
		} finally {
			closeSync(fd);
		}
		const db = new DatabaseSync(file, { timeout: 5000, readOnly });
		try {
			if (!readOnly)
				db.exec(`
				PRAGMA synchronous = FULL;
				CREATE TABLE IF NOT EXISTS servers (
					scope TEXT NOT NULL, label TEXT NOT NULL, revision TEXT NOT NULL,
					config TEXT NOT NULL CHECK(json_valid(config)), PRIMARY KEY (scope, label)
				);
				CREATE TABLE IF NOT EXISTS evidence (
					id TEXT PRIMARY KEY, result TEXT NOT NULL CHECK(json_valid(result))
				);
			`);
			return action(db);
		} finally {
			db.close();
		}
	}

	function list(readOnly = false): McpServer[] {
		if (!existsSync(file)) return [];
		return use(
			(db) =>
				db
					.prepare("SELECT config FROM servers WHERE scope=? ORDER BY label")
					.all(scope)
					.map(({ config }) => JSON.parse(String(config))),
			readOnly,
		);
	}

	function current({ label, revision }: McpServer) {
		return use(
			(db) =>
				!!db
					.prepare(
						"SELECT 1 FROM servers WHERE scope=? AND label=? AND revision=?",
					)
					.get(scope, label, revision),
		);
	}

	function get(label: string) {
		const server = list().find((server) => server.label === label);
		if (!server) throw new McpError("Server unavailable. Check /mcp.");
		return server;
	}

	function update(config: Omit<McpServer, "revision">, previous?: string) {
		const server = { ...config, revision: randomUUID() };
		const { label, revision } = server;
		const json = JSON.stringify(server);
		const result = use((db) =>
			previous
				? db
						.prepare(
							"UPDATE servers SET revision=?, config=? WHERE scope=? AND label=? AND revision=?",
						)
						.run(revision, json, scope, label, previous)
				: db
						.prepare("INSERT OR IGNORE INTO servers VALUES (?,?,?,?)")
						.run(scope, label, revision, json),
		);
		if (!result.changes)
			throw new McpError("This connection changed. Reopen /mcp.");
		return server;
	}

	function select(server: McpServer, tool: McpDefinition, enabled: boolean) {
		const selected = server.selected.filter(({ name }) => name !== tool.name);
		if (enabled) selected.push(tool);
		return update({ ...server, selected }, server.revision);
	}

	function remove({ label, revision }: McpServer) {
		const result = use((db) =>
			db
				.prepare("DELETE FROM servers WHERE scope=? AND label=? AND revision=?")
				.run(scope, label, revision),
		);
		if (!result.changes)
			throw new McpError("This connection changed. Reopen /mcp.");
	}

	const key = ({ runId, call }: ToolRequest) =>
		createHash("sha256")
			.update(JSON.stringify([scope, runId, call.id]))
			.digest("hex");

	function read(request: ToolRequest): ToolResult | undefined {
		if (!existsSync(file)) return;
		const row = use(
			(db) =>
				db.prepare("SELECT result FROM evidence WHERE id=?").get(key(request)),
			true,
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
		list,
		current,
		get,
		update,
		select,
		remove,
		read,
		save,
		verifyResult: (result: ToolResult) =>
			isDeepStrictEqual(read(result), result),
	};
}
