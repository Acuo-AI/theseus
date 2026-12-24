import { closeSync, constants, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { ToolResult } from "./index.js";
import { connection, type Connection } from "./provider.ts";
import type { ToolRequest } from "./tools.js";

export interface Exercise {
	recovery: "saved" | "lookup" | "missing";
	connection?: Connection;
}

function operation({ runId, call }: ToolRequest) {
	return JSON.stringify([runId, call.id, call.name, call.arguments]);
}

function receipt(request: ToolRequest, line: number): ToolResult {
	const { runId, call } = request;
	return {
		runId,
		call,
		outcome: { kind: "effect", receipt: { line, text: call.arguments.text } },
	};
}

function settings(db: DatabaseSync, initial?: Exercise): Exercise {
	db.exec("PRAGMA synchronous = FULL");
	if (initial) {
		db.exec(`
			CREATE TABLE exercise (recovery TEXT NOT NULL, profile TEXT);
			CREATE TABLE attempts (operation TEXT NOT NULL);
			CREATE TABLE lines (position INTEGER PRIMARY KEY, operation TEXT NOT NULL, text TEXT NOT NULL);
			CREATE TABLE receipts (position INTEGER PRIMARY KEY, operation TEXT NOT NULL, source TEXT NOT NULL);
			CREATE TABLE lookups (operation TEXT NOT NULL);
		`);
		db.prepare("INSERT INTO exercise VALUES (?,?)").run(
			initial.recovery,
			initial.connection ? JSON.stringify(initial.connection) : null,
		);
	}
	const row = db.prepare("SELECT recovery,profile FROM exercise").get();
	if (
		!row ||
		(row.recovery !== "saved" &&
			row.recovery !== "lookup" &&
			row.recovery !== "missing")
	)
		throw new Error("Check the saved notebook.");
	return {
		recovery: row.recovery,
		connection:
			row.profile === null
				? undefined
				: connection(JSON.parse(String(row.profile))),
	};
}

export function openNotebookService(file: string, initial?: Exercise) {
	const flags =
		constants.O_RDWR |
		constants.O_NOFOLLOW |
		(initial ? constants.O_CREAT | constants.O_EXCL : 0);
	closeSync(openSync(file, flags, 0o600));
	const db = new DatabaseSync(file);
	let exercise: Exercise;
	try {
		exercise = settings(db, initial);
	} catch (error) {
		db.close();
		throw error;
	}

	function write<T>(run: () => T) {
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = run();
			db.exec("COMMIT");
			return result;
		} catch (error) {
			if (db.isTransaction) db.exec("ROLLBACK");
			throw error;
		}
	}

	function read(request: ToolRequest) {
		const saved = db
			.prepare(
				"SELECT position FROM receipts WHERE operation=? ORDER BY position LIMIT 1",
			)
			.get(operation(request));
		if (saved) return receipt(request, Number(saved.position));
	}

	function append(request: ToolRequest, signal: AbortSignal) {
		signal.throwIfAborted();
		const key = operation(request);
		db.prepare("INSERT INTO attempts VALUES (?)").run(key);
		return write(() => {
			const line = Number(
				db
					.prepare("INSERT INTO lines(operation,text) VALUES (?,?)")
					.run(key, String(request.call.arguments.text)).lastInsertRowid,
			);
			if (line !== 2 || exercise.recovery === "saved")
				db.prepare("INSERT INTO receipts VALUES (?,?,'saved')").run(line, key);
			if (line !== 2) return receipt(request, line);
		});
	}

	function lookup(request: ToolRequest, signal: AbortSignal) {
		if (exercise.recovery !== "lookup") return;
		signal.throwIfAborted();
		const key = operation(request);
		return write(() => {
			db.prepare("INSERT INTO lookups VALUES (?)").run(key);
			db.prepare(
				`INSERT OR IGNORE INTO receipts SELECT position,operation,'lookup' FROM lines WHERE operation=? ORDER BY position LIMIT 1`,
			).run(key);
			return read(request);
		});
	}

	function inspect() {
		const lines = db
			.prepare("SELECT text FROM lines ORDER BY position")
			.all()
			.map((row) => String(row.text));
		const counts = db
			.prepare(`
			SELECT (SELECT count(*) FROM attempts) AS attempts,
				(SELECT count(*) FROM receipts) AS verified,
				(SELECT count(*) FROM lookups) AS lookups
		`)
			.get();
		const second = db
			.prepare("SELECT source FROM receipts WHERE position=2")
			.get();
		return {
			lines,
			attempts: Number(counts?.attempts),
			verified: Number(counts?.verified),
			lookups: Number(counts?.lookups),
			repeats: lines.length - new Set(lines).size,
			source: second?.source,
		};
	}

	return { exercise, append, read, lookup, inspect, close: () => db.close() };
}
