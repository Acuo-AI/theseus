import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { projectRoot } from "./file-paths.ts";
import type { Json } from "./index.js";
import type { ToolRequest } from "./tools.js";

export type Preference = {
	visible: boolean;
	mode: "default" | "ask" | "revoke";
};
type Saved = Preference & { revision: string };
type Scope = {
	directory?: string;
	project?: string;
	host?: string;
	askInitially?(name: string): boolean;
};

export function ordered(value: Json): Json {
	if (!value || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map(ordered);
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, ordered(value[key])]),
	);
}

export function createToolSettings({
	directory = join(homedir(), ".theseus"),
	project = process.cwd(),
	host,
	askInitially,
}: Scope = {}) {
	const file = join(directory, "permissions.sqlite");
	const owner = [projectRoot(project), host ?? null];
	const key = (...values: unknown[]) =>
		createHash("sha256")
			.update(JSON.stringify([owner, ...values]))
			.digest("hex");
	const requestKey = ({ runId, call }: ToolRequest) =>
		key(runId, call.id, call.name, ordered(call.arguments));

	function use<T>(run: (db: DatabaseSync) => T): T {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const fd = openSync(
			file,
			constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
			0o600,
		);
		try {
			const info = fstatSync(fd);
			if (!info.isFile() || (process.platform !== "win32" && info.mode & 0o077))
				throw new Error("Check access to your saved permissions.");
		} finally {
			closeSync(fd);
		}
		const db = new DatabaseSync(file, { timeout: 5000 });
		try {
			db.exec(`
				PRAGMA synchronous = FULL;
				CREATE TABLE IF NOT EXISTS preferences (
					tool TEXT PRIMARY KEY,
					visible INTEGER NOT NULL CHECK(visible IN (0,1)),
					mode TEXT NOT NULL CHECK(mode IN ('default','ask','revoke')),
					revision TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS denials (operation TEXT PRIMARY KEY);
			`);
			return run(db);
		} finally {
			db.close();
		}
	}

	function read(name: string): Saved {
		const row = use((db) =>
			db
				.prepare("SELECT visible,mode,revision FROM preferences WHERE tool=?")
				.get(key(name)),
		);
		if (!row)
			return {
				visible: true,
				mode: askInitially?.(name) ? "ask" : "default",
				revision: "",
			};
		if (
			(row.mode !== "ask" && row.mode !== "revoke" && row.mode !== "default") ||
			(row.visible !== 0 && row.visible !== 1) ||
			typeof row.revision !== "string" ||
			!row.revision
		)
			throw new Error("Check your saved tool preferences.");
		return {
			visible: row.visible === 1,
			mode: row.mode,
			revision: row.revision,
		};
	}

	function change(name: string, saved: Saved, patch: Partial<Preference>) {
		const { visible, mode } = { ...saved, ...patch };
		const result = use((db) =>
			saved.revision
				? db
						.prepare(
							"UPDATE preferences SET visible=?,mode=?,revision=? WHERE tool=? AND revision=?",
						)
						.run(Number(visible), mode, randomUUID(), key(name), saved.revision)
				: db
						.prepare("INSERT OR IGNORE INTO preferences VALUES (?,?,?,?)")
						.run(key(name), Number(visible), mode, randomUUID()),
		);
		if (!result.changes)
			throw new Error("This setting changed elsewhere. Open it again.");
	}

	function deny(request: ToolRequest) {
		use((db) =>
			db
				.prepare("INSERT OR IGNORE INTO denials VALUES (?)")
				.run(requestKey(request)),
		);
	}

	function denied(request: ToolRequest) {
		return !!use((db) =>
			db
				.prepare("SELECT 1 FROM denials WHERE operation=?")
				.get(requestKey(request)),
		);
	}

	return { read, change, deny, denied, requestKey };
}

export type ToolSettings = ReturnType<typeof createToolSettings>;
