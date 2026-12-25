import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Json, ToolResult } from "./index.js";
import type { ToolRequest } from "./tools.js";

export type Observation = {
	started: boolean;
	stopped: boolean;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	outputError?: true;
};

export type Change = Record<string, Json>;

function digest(parts: unknown[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function processRecords(
	project: string,
	directory: string,
	host: string | undefined,
	present: (observation: Observation, change: Change) => ToolResult["outcome"],
) {
	const file = join(directory, "commands.sqlite");

	function use<T>(fn: (db: DatabaseSync) => T) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const fd = openSync(
			file,
			constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
			0o600,
		);
		try {
			const info = fstatSync(fd);
			if (
				!info.isFile() ||
				info.nlink !== 1 ||
				(process.platform !== "win32" && info.mode & 0o077)
			)
				throw new Error("Check access to your saved command results.");
		} finally {
			closeSync(fd);
		}
		const db = new DatabaseSync(file, { timeout: 5000 });
		try {
			db.exec(`
				PRAGMA synchronous = FULL;
				CREATE TABLE IF NOT EXISTS commands (
					operation TEXT PRIMARY KEY,
					request TEXT NOT NULL,
					observation TEXT CHECK(observation IS NULL OR json_valid(observation)),
					evidence TEXT CHECK(evidence IS NULL OR json_valid(evidence)),
					outcome TEXT CHECK(outcome IS NULL OR json_valid(outcome))
				);
			`);
			return fn(db);
		} finally {
			db.close();
		}
	}

	function key({ runId, call }: ToolRequest) {
		return [
			digest([project, host ?? null, runId, call.id]),
			digest([
				call.name,
				Object.keys(call.arguments)
					.sort()
					.map((name) => [name, call.arguments[name]]),
			]),
		] as const;
	}

	function reserve(request: ToolRequest) {
		return !!use(
			(db) =>
				db
					.prepare(
						"INSERT OR IGNORE INTO commands(operation, request) VALUES(?, ?)",
					)
					.run(...key(request)).changes,
		);
	}

	function observe(request: ToolRequest, observation: Observation) {
		return !!use(
			(db) =>
				db
					.prepare(
						"UPDATE commands SET observation=? WHERE operation=? AND request=? AND observation IS NULL AND outcome IS NULL",
					)
					.run(JSON.stringify(observation), ...key(request)).changes,
		);
	}

	function record(
		request: ToolRequest,
	): (Observation & { change?: Change }) | undefined {
		const row = use((db) =>
			db
				.prepare(
					"SELECT observation, evidence FROM commands WHERE operation=? AND request=?",
				)
				.get(...key(request)),
		);
		if (typeof row?.observation === "string")
			return {
				...JSON.parse(row.observation),
				...(typeof row.evidence === "string"
					? { change: JSON.parse(row.evidence) }
					: {}),
			};
	}

	function read(
		request: ToolRequest,
		original = false,
	): ToolResult | undefined {
		const row = use((db) =>
			db
				.prepare(
					"SELECT outcome, evidence FROM commands WHERE operation=? AND request=?",
				)
				.get(...key(request)),
		);
		if (typeof row?.outcome !== "string") return;
		let outcome: ToolResult["outcome"] = JSON.parse(row.outcome);
		if (
			!original &&
			outcome.kind !== "effect" &&
			typeof row.evidence === "string"
		) {
			const saved = record(request);
			if (saved?.started && saved.change)
				outcome = present(saved, saved.change);
		}
		return { runId: request.runId, call: request.call, outcome };
	}

	function finish(
		request: ToolRequest,
		outcome: ToolResult["outcome"],
		change?: Change,
		observation?: Observation,
	) {
		use((db) =>
			db
				.prepare(
					"UPDATE commands SET outcome=coalesce(outcome,?),evidence=coalesce(evidence,?),observation=coalesce(observation, ?) WHERE operation=? AND request=?",
				)
				.run(
					JSON.stringify(outcome),
					change ? JSON.stringify(change) : null,
					observation ? JSON.stringify(observation) : null,
					...key(request),
				),
		);
		return read(request);
	}

	return {
		reserve,
		observe,
		record,
		read,
		finish,
		verifyResult: (result: ToolResult) =>
			isDeepStrictEqual(read(result, result.outcome.kind !== "effect"), result),
	};
}
