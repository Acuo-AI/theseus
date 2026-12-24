import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { protocolVersion } from "./index.ts";
import type {
	Command,
	Engine,
	Event,
	ModelMessage,
	RunState,
	Store,
} from "./index.js";
import type { RecoveryJournal, RecoveryRecord } from "./recovery.js";

export type SessionScope = {
	directory?: string;
	project?: string;
	host?: string;
};
export type SessionOptions = SessionScope & { id?: string; title?: string };
export type SessionSummary = { id: string; title: string; lastInput: string };
type Owner = { store?: Store; journal?: RecoveryJournal; engine?: Engine };
type Turn = Pick<
	RunState,
	"runId" | "revision" | "input" | "status" | "candidate"
>;
type Entry =
	{ external: true; state: Turn } | { external: false; state: RunState };

class SessionError extends Error {}

function check(value: unknown, message: string): asserts value {
	if (!value) throw new SessionError(message);
}

function folder({ directory, project, host }: SessionScope) {
	const home = directory ?? join(homedir(), ".theseus", "sessions");
	const key = createHash("sha256")
		.update(
			JSON.stringify([realpathSync(project ?? process.cwd()), host ?? null]),
		)
		.digest("hex");
	return join(home, key);
}

function database(path: string) {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const file = join(path, "sessions.sqlite");
	closeSync(openSync(file, "a", 0o600));
	const db = new DatabaseSync(file, { timeout: 5000 });
	try {
		db.exec(`
			PRAGMA synchronous = FULL;
			CREATE TABLE IF NOT EXISTS turns (
				position INTEGER PRIMARY KEY,
				session TEXT NOT NULL,
				run TEXT NOT NULL,
				title TEXT NOT NULL,
				external INTEGER NOT NULL,
				state TEXT NOT NULL CHECK(json_valid(state)),
				UNIQUE (session, run)
			);
			CREATE TABLE IF NOT EXISTS journal (
				session TEXT NOT NULL,
				run TEXT NOT NULL,
				offset INTEGER NOT NULL,
				record TEXT NOT NULL CHECK(json_valid(record)),
				PRIMARY KEY (session, run, offset),
				FOREIGN KEY (session, run) REFERENCES turns(session, run)
			);
		`);
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

export function listSessions(options: SessionScope = {}): SessionSummary[] {
	const file = join(folder(options), "sessions.sqlite");
	if (!existsSync(file)) return [];
	const db = new DatabaseSync(file, { timeout: 5000 });
	try {
		const rows = db
			.prepare(`
			SELECT first.session AS id, first.title, json_extract(last.state, '$.input') AS lastInput
			FROM (SELECT min(position) AS start, max(position) AS end FROM turns GROUP BY session) AS bounds
			JOIN turns AS first ON first.position = bounds.start
			JOIN turns AS last ON last.position = bounds.end
			ORDER BY bounds.end DESC
		`)
			.all();
		return rows.map(({ id, title, lastInput }) => ({
			id: String(id),
			title: String(title),
			lastInput: String(lastInput),
		}));
	} finally {
		db.close();
	}
}

function finished(turn: Turn) {
	return turn.status === "answered" || turn.status === "cancelled";
}

function decode(
	row: Record<string, SQLOutputValue> | undefined,
): Entry | undefined {
	if (!row) return;
	const state = JSON.parse(String(row.state));
	check(
		state?.runId === row.run &&
			Number.isSafeInteger(state.revision) &&
			typeof state.input === "string" &&
			(row.external === 1 ||
				(state.version === protocolVersion &&
					Array.isArray(state.pending) &&
					Array.isArray(state.results))) &&
			(state.status !== "answered" || typeof state.candidate === "string"),
		"Restore the saved conversation before continuing.",
	);
	return { external: !!row.external, state };
}

function acquire(path: string, id: string) {
	const lock = new DatabaseSync(join(path, `${id}.lock`));
	try {
		lock.exec("BEGIN IMMEDIATE");
		return lock;
	} catch (error) {
		lock.close();
		if (
			error &&
			typeof error === "object" &&
			"errcode" in error &&
			error.errcode === 5
		)
			throw new SessionError(
				"This conversation is already open. Close the other worker before resuming.",
			);
		throw error;
	}
}

export function openSession(options: SessionOptions = {}) {
	const path = folder(options);
	const id = options.id ?? randomUUID();
	const unavailable = "No saved conversation matches this selection.";
	if (options.id !== undefined)
		check(
			/^[0-9a-f-]{36}$/.test(id) && existsSync(join(path, "sessions.sqlite")),
			unavailable,
		);
	const db = database(path);
	const last = () =>
		decode(
			db
				.prepare(
					"SELECT run,external,state FROM turns WHERE session=? ORDER BY position DESC LIMIT 1",
				)
				.get(id),
		);
	let lock: DatabaseSync;
	try {
		if (options.id !== undefined) check(last(), unavailable);
		lock = acquire(path, id);
	} catch (error) {
		db.close();
		throw error;
	}

	function close() {
		if (db.isOpen) db.close();
		if (lock.isOpen) lock.close();
	}

	function save<T>(write: () => T): T {
		try {
			db.exec("BEGIN IMMEDIATE");
			const result = write();
			db.exec("COMMIT");
			return result;
		} catch (error) {
			if (db.isTransaction) db.exec("ROLLBACK");
			if (error instanceof SessionError) throw error;
			throw new SessionError(
				"Couldn't save the conversation. Check storage and recover the unfinished request before retrying.",
			);
		}
	}

	function add(state: Turn, external: boolean) {
		const prior = last();
		check(
			!prior || finished(prior.state),
			"Resume or cancel the unfinished request first.",
		);
		const title = options.title?.trim() || state.input.trim().split(/\r?\n/)[0];
		db.prepare(
			"INSERT INTO turns(session,run,title,external,state) VALUES (?,?,?,?,?)",
		).run(id, state.runId, title, Number(external), JSON.stringify(state));
	}

	function replace(state: Turn) {
		db.prepare("UPDATE turns SET state=? WHERE session=? AND run=?").run(
			JSON.stringify(state),
			id,
			state.runId,
		);
	}

	function entry(runId: string) {
		return decode(
			db
				.prepare(
					"SELECT run,external,state FROM turns WHERE session=? AND run=?",
				)
				.get(id, runId),
		);
	}

	function record(runId: string, offset: number) {
		const row = db
			.prepare(
				"SELECT record FROM journal WHERE session=? AND run=? AND offset=?",
			)
			.get(id, runId, offset);
		if (!row) return;
		const data: RecoveryRecord = JSON.parse(String(row.record));
		check(
			data?.runId === runId &&
				data.offset === offset &&
				data.version === protocolVersion &&
				Number.isSafeInteger(data.revision) &&
				data.revision > 0,
			"Restore the original recovery journal before continuing.",
		);
		return data;
	}

	const missing =
		"The recovery journal is missing. Check the outstanding operation with its host before continuing.";

	function load(runId: string) {
		const saved = entry(runId);
		if (!saved) return;
		check(!saved.external, "Open this conversation with its original host.");
		const { state } = saved;
		if (state.pending.length)
			check(record(runId, state.results.length), missing);
		return state;
	}

	const store: Store = {
		load,
		commit(next, previous) {
			return save(() => {
				const prior = load(next.runId);
				if (
					(prior?.revision ?? 0) !== previous ||
					next.revision !== previous + 1 ||
					(prior && finished(prior))
				)
					return false;
				if (prior) replace(next);
				else add(next, false);
				if (next.pending.length && !prior?.pending.length) {
					const batch: RecoveryRecord = {
						version: next.version,
						runId: next.runId,
						offset: next.results.length,
						revision: 1,
						tools: next.tools,
						entries: next.pending.map((call) => ({ kind: "ready", call })),
						failures: [],
						userRetries: 0,
					};
					db.prepare(
						"INSERT INTO journal(session,run,offset,record) VALUES(?,?,?,?)",
					).run(id, next.runId, batch.offset, JSON.stringify(batch));
				}
				return true;
			});
		},
	};

	const journal: RecoveryJournal = {
		load(runId, offset) {
			load(runId);
			return record(runId, offset);
		},
		commit(next, previous) {
			return save(() => {
				const prior = record(next.runId, next.offset);
				if (
					!prior ||
					prior.revision !== previous ||
					next.revision !== previous + 1
				)
					return false;
				db.prepare(
					"UPDATE journal SET record=? WHERE session=? AND run=? AND offset=?",
				).run(JSON.stringify(next), id, next.runId, next.offset);
				return true;
			});
		},
	};

	function history(): ModelMessage[] {
		const turns = db
			.prepare(
				"SELECT run,external,state FROM turns WHERE session=? ORDER BY position",
			)
			.all(id);
		const messages: ModelMessage[] = [];
		for (const row of turns) {
			const turn = decode(row)?.state;
			if (turn?.status === "answered" && turn.candidate !== undefined) {
				messages.push(
					{ role: "user", content: turn.input },
					{ role: "assistant", content: turn.candidate },
				);
			}
		}
		return messages;
	}

	function observe(event: Event) {
		const prior = last();
		if (
			!prior?.external ||
			finished(prior.state) ||
			prior.state.runId !== event.runId ||
			event.revision <= prior.state.revision ||
			event.kind === "progress"
		)
			return;
		const { input, runId } = prior.state;
		const { revision } = event;
		const status =
			event.kind === "candidate"
				? "answered"
				: event.kind === "suspended" || event.kind === "cancelled"
					? event.kind
					: event.kind === "calls" ||
							(event.kind === "resumed" && event.pending.length)
						? "waiting"
						: "running";
		save(() =>
			replace({
				runId,
				input,
				revision,
				status,
				...(event.kind === "candidate" ? { candidate: event.text } : {}),
			}),
		);
	}

	async function current(owner?: Owner): Promise<RunState | undefined> {
		const prior = last();
		if (!prior) return;
		const { runId } = prior.state;
		if (!prior.external) return load(runId);
		const state = await owner?.store?.load(runId);
		check(
			state &&
				state.runId === runId &&
				state.version === protocolVersion &&
				state.revision >= prior.state.revision &&
				(!finished(prior.state) || state.status === prior.state.status) &&
				(state.status !== "answered" || typeof state.candidate === "string") &&
				state.input === prior.state.input,
			"Restore the original host's saved run before continuing.",
		);
		if (state.status === "answered" && state.candidate !== undefined) {
			const position = {
				version: state.version,
				runId,
				revision: state.revision,
			};
			observe({ ...position, kind: "candidate", text: state.candidate });
		} else if (state.status === "cancelled") {
			observe({
				version: state.version,
				runId,
				revision: state.revision,
				kind: "cancelled",
			});
		}
		return state;
	}

	async function start(input: string, owner?: Owner) {
		const previous = last();
		if (previous && !finished(previous.state)) {
			const state = await current(owner);
			check(
				state && finished(state),
				"Resume or cancel the unfinished request first.",
			);
		}
		const request = { kind: "start" as const, runId: randomUUID(), input };
		if (owner && owner.store !== store)
			save(() =>
				add(
					{ runId: request.runId, input, status: "running", revision: 0 },
					true,
				),
			);
		return request;
	}

	async function resume(
		owner: Owner & { harness: { run(command: Command): AsyncIterable<Event> } },
	) {
		const saved = await current(owner);
		check(saved, "Choose a conversation with unfinished work.");
		check(saved.status !== "cancelled", "This request was cancelled.");
		check(
			saved.status !== "answered",
			"This request was answered. Start a follow-up.",
		);
		const { runId, version } = saved;
		if (saved.pending.length && last()?.external)
			check(await owner.journal?.load(runId, saved.results.length), missing);
		check(
			saved.checkpoint === undefined || owner.engine,
			"Use the original engine to resume this checkpoint.",
		);
		owner.engine?.validate?.(structuredClone(saved));
		let revision = saved.revision;
		if (saved.status !== "suspended") {
			let event: Event | undefined;
			for await (const update of owner.harness.run({
				version,
				runId,
				kind: "suspend",
				revision,
			}))
				event = update;
			check(
				event?.kind === "suspended" && event.runId === runId,
				"Reload this conversation before resuming.",
			);
			observe(event);
			revision = event.revision;
		}
		return { kind: "resume" as const, runId, revision };
	}

	return {
		id,
		store,
		journal,
		history,
		current,
		start,
		resume,
		observe,
		close,
	};
}
