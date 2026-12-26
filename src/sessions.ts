import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { sessionFolder as folder } from "./session-path.ts";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { createQueue, type ConversationQueue } from "./queue.ts";
import { bindWorker, type WorkerOptions } from "./workers.ts";
import { protocolVersion } from "./index.ts";
import { replayBatch, savedBatches } from "./engine-history.ts";
import { createPreferences } from "./preferences.ts";
import {
	actionOnly,
	actionRecord,
	hasFileReads,
	historySource,
	referenceFor,
	rememberHistory,
	rememberRead,
	resolveReads,
	type Replay as Read,
} from "./file-evidence.ts";
import { historyState } from "./selection-checkpoint.ts";
import { ordered } from "./tool-settings.ts";
import {
	attemptedCount,
	compatible,
	isReconciliation,
	watchJournal,
} from "./recovery.ts";
import type {
	Command,
	Engine,
	Event,
	Json,
	Tool,
	ToolCall,
	ToolResult,
	ModelContext,
	ModelMessage,
	RunState,
	Store,
} from "./index.js";
import type { RecoveryJournal, RecoveryRecord, Release } from "./recovery.js";
export type { ContextSelection, Preferences } from "./preferences.js";

export type { ParentRequest, WorkerOptions } from "./workers.js";

export type SessionScope = {
	directory?: string;
	project?: string;
	host?: string;
};
export type SessionOptions = SessionScope & { id?: string; title?: string };
export type SessionSummary = {
	id: string;
	title: string;
	lastInput: string;
	lastAnswer?: string;
};
type Harness = { run(command: Command): AsyncIterable<Event> };
type Owner = {
	store?: Store;
	journal?: RecoveryJournal;
	engine?: Engine;
	harness?: Harness;
};
export type ApprovalLabel = { description: string; details: string[] };
type Activity = {
	approval?: ApprovalLabel;
	changes: (ApprovalLabel | null)[];
	unconfirmed?: ApprovalLabel[];
};
export type RequestSettings = {
	model?: string;
	connection?: Json;
	deferred?: string;
	context?: string;
	expected: Pick<ToolCall, "name" | "arguments">[];
};
type Replay = {
	tools: readonly Tool[];
	connection?: Json;
	verifyResult(result: ToolResult, tool: Tool): boolean | Promise<boolean>;
};

function destination(connection?: Json) {
	return connection === undefined
		? ""
		: createHash("sha256")
				.update(JSON.stringify(ordered(connection)))
				.digest("hex");
}
type Review = (text: string, results: ToolResult[]) => string;
type Progress = { kinds: string[]; release?: Release };
type Source = "session" | "host" | "untracked";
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

function database(path: string) {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const file = join(path, "sessions.sqlite");
	closeSync(openSync(file, "a", 0o600));
	const db = new DatabaseSync(file, { timeout: 5000 });
	try {
		db.exec(`
			PRAGMA synchronous = FULL;
			BEGIN IMMEDIATE;
			CREATE TABLE IF NOT EXISTS turns (
				position INTEGER PRIMARY KEY,
				session TEXT NOT NULL,
				run TEXT NOT NULL,
				title TEXT NOT NULL,
				external INTEGER NOT NULL,
				state TEXT NOT NULL CHECK(json_valid(state)),
				UNIQUE (session, run)
			);
			CREATE TABLE IF NOT EXISTS activity (
				session TEXT NOT NULL,
				run TEXT NOT NULL,
				approval TEXT CHECK(approval IS NULL OR json_valid(approval)),
				changes TEXT NOT NULL CHECK(json_valid(changes)),
				unconfirmed TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(unconfirmed)),
				PRIMARY KEY (session, run),
				FOREIGN KEY (session, run) REFERENCES turns(session, run)
			);
			CREATE TABLE IF NOT EXISTS requests (
				session TEXT NOT NULL,
				run TEXT NOT NULL,
				settings TEXT NOT NULL CHECK(json_valid(settings)),
				PRIMARY KEY (session, run),
				FOREIGN KEY (session, run) REFERENCES turns(session, run)
			);
			CREATE TABLE IF NOT EXISTS journal (
				session TEXT NOT NULL,
				run TEXT NOT NULL,
				offset INTEGER NOT NULL,
				record TEXT NOT NULL CHECK(json_valid(record)),
				PRIMARY KEY (session, run, offset),
				FOREIGN KEY (session, run) REFERENCES turns(session, run)
			);
			CREATE TABLE IF NOT EXISTS summaries (
				session TEXT PRIMARY KEY,
				run TEXT NOT NULL,
				revision INTEGER NOT NULL,
				messages TEXT NOT NULL CHECK(json_valid(messages)),
				FOREIGN KEY (session, run) REFERENCES turns(session, run)
			);
			CREATE TABLE IF NOT EXISTS model_turns (
				session TEXT NOT NULL,
				run TEXT NOT NULL,
				destination TEXT NOT NULL,
				batches TEXT NOT NULL CHECK(json_valid(batches)),
				PRIMARY KEY (session,run),
				FOREIGN KEY (session,run) REFERENCES turns(session,run)
			);
			CREATE TABLE IF NOT EXISTS summary_replies (
				session TEXT NOT NULL,
				run TEXT NOT NULL,
				revision INTEGER NOT NULL,
				reply INTEGER NOT NULL,
				PRIMARY KEY (session,reply),
				FOREIGN KEY (session,run) REFERENCES model_turns(session,run)
			);
			CREATE TABLE IF NOT EXISTS handoffs (
				session TEXT NOT NULL,
				run TEXT NOT NULL,
				source TEXT NOT NULL,
				offset INTEGER NOT NULL DEFAULT -1,
				revision INTEGER NOT NULL DEFAULT 0,
				stages TEXT,
				PRIMARY KEY (session, run),
				FOREIGN KEY (session, run) REFERENCES turns(session, run)
			);
		`);
		if (
			!db
				.prepare(
					"SELECT 1 FROM pragma_table_info('activity') WHERE name='unconfirmed'",
				)
				.get()
		)
			db.exec(
				"ALTER TABLE activity ADD COLUMN unconfirmed TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(unconfirmed))",
			);
		db.exec("COMMIT");
		return db;
	} catch (error) {
		if (db.isTransaction) db.exec("ROLLBACK");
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
			SELECT first.session AS id, first.title, json_extract(last.state, '$.input') AS lastInput,
				CASE WHEN json_extract(last.state, '$.status') = 'answered'
					THEN json_extract(last.state, '$.candidate') END AS lastAnswer
			FROM (SELECT min(position) AS start, max(position) AS end FROM turns GROUP BY session) AS bounds
			JOIN turns AS first ON first.position = bounds.start
			JOIN turns AS last ON last.position = bounds.end
			ORDER BY bounds.end DESC
		`)
			.all();
		if (
			db
				.prepare(
					"SELECT 1 FROM sqlite_schema WHERE type='table' AND name='waiting'",
				)
				.get()
		) {
			const saved = db
				.prepare(`
				SELECT w.session AS id,w.input AS title,w.input AS lastInput
				FROM waiting AS w
				WHERE w.position=(SELECT min(position) FROM waiting WHERE session=w.session)
				AND NOT EXISTS (SELECT 1 FROM turns WHERE session=w.session)
				ORDER BY w.position DESC
			`)
				.all();
			rows.unshift(...saved);
		}
		return rows.map(({ id, title, lastInput, lastAnswer }) => ({
			id: String(id),
			title: String(title),
			lastInput: String(lastInput),
			...(typeof lastAnswer === "string" ? { lastAnswer } : {}),
		}));
	} finally {
		db.close();
	}
}

function transcript(db: DatabaseSync, id: string) {
	const notes = new Map<string, Activity>();
	if (
		db
			.prepare(
				"SELECT 1 FROM sqlite_schema WHERE type='table' AND name='activity'",
			)
			.get()
	) {
		for (const { run, approval, changes, unconfirmed } of db
			.prepare("SELECT * FROM activity WHERE session=?")
			.all(id)) {
			const request =
				typeof approval === "string" ? JSON.parse(approval) : undefined;
			const effects: (ApprovalLabel | string | null)[] = JSON.parse(
				String(changes),
			);
			notes.set(String(run), {
				unconfirmed:
					typeof unconfirmed === "string" ? JSON.parse(unconfirmed) : [],
				approval:
					request?.label ??
					(request
						? { description: request.description, details: [] }
						: undefined),
				changes: effects.map((effect) =>
					typeof effect === "string" ? null : effect,
				),
			});
		}
	}
	return db
		.prepare(`
		SELECT run, json_extract(state, '$.input') AS input,
			json_extract(state, '$.status') AS status,
			CASE WHEN json_extract(state, '$.status') = 'answered'
				THEN json_extract(state, '$.candidate') END AS answer
		FROM turns WHERE session=? AND json_extract(state,'$.superseded') IS NULL ORDER BY position
	`)
		.all(id)
		.map(({ run, input, status, answer }) => {
			const activity = notes.get(String(run));
			return {
				input: String(input),
				stopped: status === "cancelled",
				answer: typeof answer === "string" ? answer : undefined,
				approval:
					status === "waiting" || status === "suspended"
						? activity?.approval
						: undefined,
				changes: activity?.changes ?? [],
				unconfirmed: activity?.unconfirmed ?? [],
			};
		});
}

export function previewSession(options: SessionScope, id: string) {
	const db = new DatabaseSync(join(folder(options), "sessions.sqlite"), {
		readOnly: true,
		timeout: 5000,
	});
	try {
		return transcript(db, id);
	} finally {
		db.close();
	}
}

function finished(turn: Turn) {
	return turn.status === "answered" || turn.status === "cancelled";
}

function validContext(messages: unknown): messages is ModelMessage[] {
	return (
		Array.isArray(messages) &&
		messages.length > 0 &&
		messages.every(
			(message) =>
				(message?.role === "user" || message?.role === "assistant") &&
				typeof message.content === "string" &&
				Object.keys(message).length === 2,
		) &&
		messages.at(-1).role === "assistant" &&
		(messages.length === 1
			? messages[0].content.trim().length > 0
			: messages.some((message) => message.role === "user"))
	);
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
	let queue: ReturnType<typeof createQueue>;
	let context: ReturnType<typeof createPreferences>;
	try {
		context = createPreferences(db, id, save);
		queue = createQueue(db, id, save);
		if (options.id !== undefined)
			check(last() || queue.waiting().length, unavailable);
		lock = acquire(path, id);
	} catch (error) {
		db.close();
		throw error;
	}

	const active = new Map<
		string,
		{
			source: Source;
			input?: string;
			release(): void;
			settings?: RequestSettings;
			review?: Review;
			messages?: ModelMessage[];
		}
	>();

	let activity = 0;

	function recordModel(runId: string, context: ModelContext) {
		const binding = active.get(runId);
		if (binding && context.purpose === "conversation")
			binding.messages = structuredClone(
				context.messages.filter(
					(message) => message.calls?.length || message.role === "tool",
				),
			);
	}

	function lastTurn() {
		const state = last()?.state;
		if (state)
			return Object.freeze({ input: state.input, status: state.status });
	}

	function pendingSettings(): RequestSettings | undefined {
		const current = last()?.state;
		if (!current || finished(current)) return;
		const row = db
			.prepare("SELECT settings FROM requests WHERE session=? AND run=?")
			.get(id, current.runId);
		if (!row) return;
		const settings = JSON.parse(String(row.settings));
		check(
			Array.isArray(settings?.expected) &&
				(settings.model === undefined || typeof settings.model === "string") &&
				(settings.deferred === undefined ||
					typeof settings.deferred === "string") &&
				(settings.context === undefined ||
					typeof settings.context === "string"),
			"Restore the original model settings before continuing.",
		);
		return settings;
	}

	function release(runId: string) {
		active.get(runId)?.release();
		active.delete(runId);
	}

	function close() {
		for (const binding of active.values()) binding.release();
		active.clear();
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

	function saveSettings(state: Turn) {
		const settings = active.get(state.runId)?.settings;
		if (settings && !finished(state))
			db.prepare(
				"INSERT OR REPLACE INTO requests(session,run,settings) VALUES(?,?,?)",
			).run(id, state.runId, JSON.stringify(settings));
	}

	function add(state: Turn, external: boolean) {
		queue.take(state.runId);
		const prior = last();
		check(
			!prior || finished(prior.state),
			"Resume or cancel the unfinished request first.",
		);
		const title = options.title?.trim() || state.input.trim().split(/\r?\n/)[0];
		db.prepare(
			"INSERT INTO turns(session,run,title,external,state) VALUES (?,?,?,?,?)",
		).run(id, state.runId, title, Number(external), JSON.stringify(state));
		saveSettings(state);
		db.prepare("INSERT INTO handoffs(session,run,source) VALUES (?,?,?)").run(
			id,
			state.runId,
			active.get(state.runId)?.source ?? "session",
		);
	}

	function replace(state: Turn) {
		if (finished(state))
			db.prepare("DELETE FROM requests WHERE session=? AND run=?").run(
				id,
				state.runId,
			);
		db.prepare("UPDATE turns SET state=? WHERE session=? AND run=?").run(
			JSON.stringify(state),
			id,
			state.runId,
		);
		if (finished(state)) context.complete(state.runId);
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
		return JSON.parse(String(row.record)) as RecoveryRecord;
	}

	const missing =
		"The recovery journal is missing. Check the outstanding operation with its host before continuing.";
	const mismatch = "Restore the original recovery journal before continuing.";

	function handoff(runId: string) {
		const row = db
			.prepare(
				"SELECT source,offset,revision,stages FROM handoffs WHERE session=? AND run=?",
			)
			.get(id, runId);
		check(row, mismatch);
		const saved = row.stages === null ? [] : JSON.parse(String(row.stages));
		const progress: Progress = Array.isArray(saved) ? { kinds: saved } : saved;
		return {
			source: row.source,
			offset: Number(row.offset),
			revision: Number(row.revision),
			progress,
		};
	}

	function verify(
		runId: string,
		offset: number,
		batch: RecoveryRecord | undefined,
	) {
		const prior = handoff(runId);
		check(prior.source !== "untracked", mismatch);
		if (batch)
			check(
				batch.version === protocolVersion &&
					batch.runId === runId &&
					batch.offset === offset &&
					Number.isSafeInteger(batch.revision) &&
					batch.revision > 0 &&
					Array.isArray(batch.entries) &&
					batch.entries.every((entry) => typeof entry?.kind === "string"),
				mismatch,
			);
		if (prior.offset === offset) {
			check(batch, missing);
			const { kinds, release } = prior.progress;
			check(
				batch.revision >= prior.revision &&
					batch.entries.length === kinds.length,
				mismatch,
			);
			for (const [index, stage] of kinds.entries()) {
				const next = batch.entries[index].kind;
				if (next === stage) continue;
				check(
					batch.revision > prior.revision &&
						stage !== "stored" &&
						stage !== "confirmed",
					mismatch,
				);
				if (next === "ready")
					check(stage === "started" && release?.index === index, mismatch);
			}
		}
		return prior;
	}

	function remember(batch: RecoveryRecord, release?: Release) {
		const kinds = batch.entries.map((entry) => entry.kind);
		const stages = JSON.stringify(release ? { kinds, release } : kinds);
		db.prepare(
			"UPDATE handoffs SET offset=?,revision=?,stages=? WHERE session=? AND run=?",
		).run(batch.offset, batch.revision, stages, id, batch.runId);
	}

	function selected(owner?: Owner) {
		return (
			owner?.journal ??
			(!owner?.store || owner.store === store ? journal : undefined)
		);
	}

	function sourceOf(target: RecoveryJournal | undefined): Source {
		return target === journal ? "session" : target ? "host" : "untracked";
	}

	function earlierBatch(
		batch: RecoveryRecord,
		limit: number,
		saved = entry(batch.runId),
	) {
		const count = attemptedCount(batch);
		if (
			!saved ||
			saved.external ||
			!count ||
			batch.offset + count > limit ||
			!isDeepStrictEqual(batch.tools, saved.state.tools)
		)
			return false;
		return batch.entries.every((item, i) =>
			i >= count
				? item.kind === "ready"
				: (item.kind === "stored" || item.kind === "confirmed") &&
					isDeepStrictEqual(
						item.call,
						saved.state.results[batch.offset + i]?.call,
					),
		);
	}

	function watch(
		runId: string,
		owner?: Owner,
		pending = false,
		input?: string,
		review?: Review,
		settings?: RequestSettings,
	) {
		const target = selected(owner);
		const source = sourceOf(target);
		release(runId);
		const detach = watchJournal(
			owner?.store ?? store,
			target,
			runId,
			(actual, offset, batch, releasing, reconciling) => {
				if (!actual && !owner?.journal && !pending) {
					const prior = handoff(runId);
					check(
						prior.offset < offset ||
							(prior.offset === offset && prior.revision === 1),
						mismatch,
					);
					save(() =>
						db
							.prepare(
								"UPDATE handoffs SET source='untracked',offset=?,revision=0,stages=NULL WHERE session=? AND run=?",
							)
							.run(offset, id, runId),
					);
					return;
				}
				check(target === actual, mismatch);
				const prior = verify(runId, offset, batch);
				check(prior.source === source, mismatch);
				if (prior.offset > offset) {
					check(
						reconciling && batch && earlierBatch(batch, prior.offset),
						mismatch,
					);
					return;
				}
				if (!batch) return;
				if (releasing)
					check(batch.entries[releasing.index]?.kind === "started", mismatch);
				if (
					releasing ||
					prior.offset !== offset ||
					prior.revision < batch.revision
				)
					save(() => remember(batch, releasing));
				else return prior.progress.release;
			},
		);
		active.set(runId, { source, input, release: detach, review, settings });
	}

	function original(runId: string, owner: Owner) {
		const target = selected(owner);
		const { source } = handoff(runId);
		if (source === "untracked" && !owner.journal) return;
		check(source === sourceOf(target), mismatch);
		return target;
	}

	function withBatches(
		state: RunState,
		recorded?: ReturnType<typeof savedBatches>,
	) {
		const { results, runId } = state;
		if (state.fileBatches || results.length < 2 || !hasFileReads(results))
			return state;
		const batches: string[][] = [];
		const rows = db
			.prepare(
				"SELECT offset,record FROM journal WHERE session=? AND run=? ORDER BY offset",
			)
			.all(id, runId);
		for (const row of rows) {
			const batch = JSON.parse(String(row.record)) as RecoveryRecord;
			if (
				batch.runId !== runId ||
				batch.offset !== row.offset ||
				!batch.entries.length ||
				!batch.entries.every(({ call }, i) =>
					isDeepStrictEqual(call, results[batch.offset + i]?.call),
				)
			)
				continue;
			batches.push(batch.entries.map(({ call }) => call.id));
		}
		if (!batches.length) {
			if (!recorded) {
				const row = db
					.prepare("SELECT batches FROM model_turns WHERE session=? AND run=?")
					.get(id, runId);
				if (row) recorded = JSON.parse(String(row.batches));
			}
			for (const { first, ids } of recorded ?? []) {
				if (ids.length)
					batches.push(first ? [...new Set([first, ...ids])] : ids);
			}
		}
		return batches.length ? { ...state, fileBatches: batches } : state;
	}

	function load(runId: string) {
		const saved = entry(runId);
		if (!saved) return;
		check(!saved.external, "Open this conversation with its original host.");
		const { state } = saved;
		if (state.pending.length && handoff(runId).source === "session") {
			const offset = state.results.length;
			const batch = record(runId, offset);
			check(batch, missing);
			verify(runId, offset, batch);
		}
		return withBatches(state);
	}

	function write(next: RunState, previous: number) {
		const prior = load(next.runId);
		if (
			(prior?.revision ?? 0) !== previous ||
			next.revision !== previous + 1 ||
			(prior && finished(prior))
		)
			return false;
		const review = active.get(next.runId)?.review;
		if (prior && next.candidate !== undefined && next.results.length) {
			const assignment = queue.forRun(next.runId);
			const state = assignment?.current ?? prior;
			const current = assignment?.restored
				? { ...state, results: state.results.slice(assignment.restored) }
				: state;
			const batches = savedBatches(
				historyState(current),
				active.get(next.runId)?.messages,
			);
			if (batches.length || next.fileBatches?.length)
				db.prepare(
					"INSERT OR REPLACE INTO model_turns(session,run,destination,batches) VALUES (?,?,?,?)",
				).run(
					id,
					next.runId,
					destination(pendingSettings()?.connection),
					JSON.stringify(batches),
				);
		}
		if (review && next.status === "answered" && next.candidate !== undefined)
			next = {
				...next,
				candidate: review(next.candidate, structuredClone(next.results)),
			};
		if (prior) replace(next);
		else add(next, false);
		if (
			next.pending.length &&
			!prior?.pending.length &&
			handoff(next.runId).source === "session"
		) {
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
			const replaced = queue.forRun(next.runId)?.replaced;
			const previous = replaced && record(next.runId, batch.offset);
			if (previous) {
				verify(next.runId, batch.offset, previous);
				check(
					previous.entries.every((item) => item.kind === "ready") &&
						isDeepStrictEqual(
							previous.entries.map((item) => item.call),
							replaced,
						),
					mismatch,
				);
				batch.revision = previous.revision + 1;
				db.prepare(
					"UPDATE journal SET record=? WHERE session=? AND run=? AND offset=?",
				).run(JSON.stringify(batch), id, next.runId, batch.offset);
			} else {
				db.prepare(
					"INSERT INTO journal(session,run,offset,record) VALUES(?,?,?,?)",
				).run(id, next.runId, batch.offset, JSON.stringify(batch));
			}
			remember(batch);
		}
		return true;
	}

	const store: Store = {
		load,
		commit(next, previous) {
			const committed = save(() => write(next, previous));
			if (committed && finished(next)) release(next.runId);
			return committed;
		},
	};

	const journal: RecoveryJournal = {
		load(runId, offset) {
			if (!entry(runId)) return;
			const batch = record(runId, offset);
			check(verify(runId, offset, batch).source === "session", mismatch);
			return batch;
		},
		commit(next, previous) {
			return save(() => {
				const turn = entry(next.runId);
				if (!turn) return false;
				const prior = record(next.runId, next.offset);
				const binding = verify(next.runId, next.offset, prior);
				const earlier = next.offset < binding.offset;
				if (
					binding.source !== "session" ||
					(earlier &&
						(!prior ||
							!isReconciliation(journal, next) ||
							!earlierBatch(next, binding.offset, turn))) ||
					(prior?.revision ?? 0) !== previous ||
					next.revision !== previous + 1
				)
					return false;
				verify(next.runId, next.offset, next);
				if (!prior) {
					if (!turn.external) return false;
					db.prepare(
						"INSERT INTO journal(session,run,offset,record) VALUES(?,?,?,?)",
					).run(id, next.runId, next.offset, JSON.stringify(next));
				} else
					db.prepare(
						"UPDATE journal SET record=? WHERE session=? AND run=? AND offset=?",
					).run(JSON.stringify(next), id, next.runId, next.offset);
				if (!earlier) remember(next);
				return true;
			});
		},
	};

	function recordActivity(
		runId: string,
		revision: number,
		{ approval, changes, unconfirmed = [] }: Activity,
	) {
		save(() => {
			const turn = last()?.state;
			if (turn?.runId !== runId || turn.revision !== revision) return;
			const revised =
				turn.status !== "running" && !!queue.forRun(runId)?.previous.length;
			db.prepare(`
				INSERT INTO activity(session,run,approval,changes,unconfirmed) VALUES (?,?,?,?,?)
				ON CONFLICT(session,run) DO UPDATE SET
					approval=excluded.approval,
					unconfirmed=excluded.unconfirmed,
					changes=CASE WHEN ? OR json_array_length(excluded.changes) > json_array_length(activity.changes)
						OR (json_type(activity.changes,'$[0]')='text' AND json_array_length(excluded.changes)=json_array_length(activity.changes))
						THEN excluded.changes ELSE activity.changes END
			`).run(
				id,
				runId,
				!approval || finished(turn)
					? null
					: JSON.stringify({ label: approval }),
				JSON.stringify(changes),
				JSON.stringify(unconfirmed),
				Number(revised),
			);
		});
	}

	function answered(
		after: number,
		sources?: Map<ModelMessage, string>,
		omit?: ReadonlySet<string>,
		project?: ReturnType<typeof context.projection>,
	): ModelMessage[] {
		const turns = db
			.prepare(
				"SELECT turns.run,external,state,model_turns.run AS recorded FROM turns LEFT JOIN model_turns USING(session,run) WHERE session=? AND position>? ORDER BY position",
			)
			.all(id, after);
		const messages: ModelMessage[] = [];
		for (const row of turns) {
			const turn = decode(row)?.state;
			if (
				turn?.status === "answered" &&
				turn.candidate !== undefined &&
				!omit?.has(turn.runId)
			) {
				const input = project
					? project(turn.input, turn.runId, "input")
					: turn.input;
				const reply: ModelMessage = {
					role: "assistant",
					content: project
						? project(turn.candidate, turn.runId, "candidate")
						: turn.candidate,
				};
				if (!input && !reply.content && !row.recorded) continue;
				if (row.recorded) sources?.set(reply, turn.runId);
				messages.push({ role: "user", content: input }, reply);
			}
		}
		return messages;
	}

	function history() {
		return answered(0);
	}

	function summary() {
		const row = db
			.prepare(`
			SELECT summaries.revision, summaries.messages, turns.position
			FROM summaries JOIN turns USING(session, run)
			WHERE session=? AND json_extract(turns.state, '$.status')='answered'
		`)
			.get(id);
		if (!row) return;
		const messages: unknown = JSON.parse(String(row.messages));
		if (!validContext(messages)) return;
		return {
			revision: row.revision,
			position: Number(row.position),
			messages,
		};
	}

	function modelHistory() {
		return context.bind(contextHistory().messages);
	}

	function contextHistory(omit?: ReadonlySet<string>) {
		const revision = context.revision();
		const project = context.projection();
		const prior = omit?.size ? undefined : summary();
		const sources = new Map<ModelMessage, string>();
		if (prior) {
			for (const message of prior.messages)
				message.content = project(message.content);
			const rows = db
				.prepare(
					"SELECT run,reply FROM summary_replies WHERE session=? AND revision=?",
				)
				.all(id, prior.revision);
			for (const row of rows) {
				const reply = prior.messages[Number(row.reply)];
				if (reply?.role === "assistant") sources.set(reply, String(row.run));
			}
		}
		const tail = answered(prior?.position ?? 0, sources, omit, project);
		return {
			prior,
			sources,
			project,
			revision,
			messages: [...(prior?.messages ?? []), ...tail],
			summarized: prior !== undefined && !tail.length,
		};
	}

	const histories = new WeakMap<object, Replay>();
	function requestHistory(options: Replay, signal: AbortSignal) {
		return replayHistory(options, signal);
	}
	async function replayHistory(
		options: Replay,
		signal: AbortSignal,
		omit?: ReadonlySet<string>,
	): Promise<ModelMessage[]> {
		const { tools, connection, verifyResult } = options;
		signal.throwIfAborted();
		const {
			messages: plain,
			sources,
			project,
			revision,
		} = contextHistory(omit);
		const messages: ModelMessage[] = [];
		const definitions = new Map(
			tools.map((tool) => [tool.name, structuredClone(tool)]),
		);
		const saved = db.prepare(`
			SELECT run,external,state,batches,destination FROM turns
			JOIN model_turns USING(session,run)
			WHERE session=? AND run=? AND json_extract(state, '$.status')='answered'
		`);
		const target = destination(connection);
		function load(run: string) {
			const row = saved.get(id, run);
			if (!row || typeof row.batches !== "string" || row.destination !== target)
				return;
			const turn = decode(row);
			if (!turn || turn.external) return;
			const batches: ReturnType<typeof savedBatches> = JSON.parse(row.batches);
			const state = withBatches(turn.state, batches);
			const results = new Map(
				state.results.map((result) => [result.call.id, result]),
			);
			return {
				state,
				results,
				batches,
			};
		}
		const cache = new Map<string, ReturnType<typeof load>>();
		function lookup(run: string) {
			if (!cache.has(run)) cache.set(run, load(run));
			return cache.get(run);
		}
		const resolve = resolveReads(
			(run) => lookup(run)?.state,
			(result, prior) => {
				const tool = definitions.get(result.call.name);
				if (!tool || !isDeepStrictEqual(tool, prior)) return;
				return {
					result,
					allowed: (record) => verifyResult(record, structuredClone(tool)),
				};
			},
		);
		const verified = new Map<Read, boolean>();
		async function allowed(read: Read) {
			if (!verified.has(read)) {
				verified.set(
					read,
					(await read.allowed(structuredClone(read.result))) === true,
				);
				signal.throwIfAborted();
			}
			return verified.get(read);
		}
		async function checked(result: ToolResult) {
			const [record, ...sources] = (await resolve(referenceFor(result))) ?? [];
			if (record) {
				if (!(await allowed(record))) return;
				let valid = true;
				for (const source of sources)
					if (!(await allowed(source))) valid = false;
				if (valid) return { ...record, sources };
			}
			if (!actionRecord(result)) return;
			const tool = definitions.get(result.call.name);
			const original = lookup(result.runId)?.state.tools.find(
				(item) => item.name === result.call.name,
			);
			if (!tool || !isDeepStrictEqual(tool, original)) return;
			const receipt = record ?? {
				result,
				allowed: (value: ToolResult) =>
					verifyResult(value, structuredClone(tool)),
			};
			if (!(await allowed(receipt))) return;
			return { ...receipt, result: actionOnly(result), sources: [] };
		}
		rememberHistory(messages, resolve);
		histories.set(resolve, options);
		for (const [i, message] of plain.entries()) {
			const run = sources.get(message);
			const turn = run && lookup(run);
			if (
				turn &&
				plain[i - 1]?.role === "user" &&
				project(turn.state.input, turn.state.runId, "input") ===
					plain[i - 1].content &&
				turn.state.candidate !== undefined &&
				project(turn.state.candidate, turn.state.runId, "candidate") ===
					message.content
			) {
				for (const [position, { first, ids, text }] of turn.batches.entries()) {
					if (!turn.results.has(first ?? ids[0])) continue;
					const visible: (Read & { sources: Read[] })[] = [];
					for (const id of ids) {
						const result = turn.results.get(id);
						const record = result && (await checked(result));
						if (record) visible.push(record);
					}
					if (!visible.length) continue;
					const batch = replayBatch(
						visible.map(({ result }) => result),
						visible.length === ids.length &&
							visible.every(
								({ result }) => result === turn.results.get(result.call.id),
							)
							? project(text, turn.state.runId, `batch:${position}`)
							: "",
					);
					for (const [index, record] of visible.entries())
						rememberRead(
							batch[index + 1],
							record.result,
							record.allowed,
							record.sources,
							record.parents,
							record.target,
						);
					messages.push(...batch);
				}
			}
			messages.push(message);
		}
		if (context.revision() !== revision)
			return replayHistory(options, signal, omit);
		return context.bind(messages);
	}

	function stageContext() {
		const { prior, sources, messages, summarized, revision } = contextHistory();
		const lastAnswered = db
			.prepare(`
			SELECT run FROM turns WHERE session=? AND json_extract(state, '$.status')='answered'
			ORDER BY position DESC LIMIT 1
		`)
			.get(id);
		const turn = last()?.state;
		const started = activity;
		function current() {
			if (!db.isOpen || started !== activity) return false;
			const latest = last()?.state;
			return (
				turn?.runId === latest?.runId &&
				turn?.revision === latest?.revision &&
				turn?.status === latest?.status &&
				revision === context.revision() &&
				prior?.revision === summary()?.revision
			);
		}
		function commit(messages: ModelMessage[]) {
			if (!lastAnswered || !db.isOpen || !validContext(messages)) return false;
			return save(() => {
				if (!current()) return false;
				const stored = db
					.prepare(`
					INSERT INTO summaries(session,run,revision,messages) VALUES(?,?,1,?)
					ON CONFLICT(session) DO UPDATE SET run=excluded.run,revision=revision+1,messages=excluded.messages
					RETURNING revision
				`)
					.get(id, lastAnswered.run, JSON.stringify(messages));
				check(stored, "Couldn't save the summary.");
				db.prepare("DELETE FROM summary_replies WHERE session=?").run(id);
				const keep = db.prepare(
					"INSERT INTO summary_replies(session,run,revision,reply) VALUES(?,?,?,?)",
				);
				for (const [i, reply] of messages.entries()) {
					const run = sources.get(reply);
					if (run && messages[i - 1]?.role === "user")
						keep.run(id, run, stored.revision, i);
				}
				return true;
			});
		}
		return {
			messages,
			summarized,
			current,
			commit,
		};
	}

	function reflect(
		runId: string,
		revision: number,
		status: Turn["status"],
		candidate?: string,
	) {
		const prior = last();
		const input = active.get(runId)?.input;
		if (input !== undefined && prior?.state.runId !== runId && !entry(runId)) {
			const turn = {
				runId,
				input,
				revision,
				status,
				...(status === "answered" ? { candidate } : {}),
			};
			save(() => add(turn, true));
			if (finished(turn)) release(runId);
			return;
		}
		if (
			!prior?.external ||
			finished(prior.state) ||
			prior.state.runId !== runId ||
			revision <= prior.state.revision
		)
			return;
		save(() =>
			replace({
				runId,
				input: prior.state.input,
				revision,
				status,
				...(status === "answered" ? { candidate } : {}),
			}),
		);
		if (status === "answered" || status === "cancelled") release(runId);
	}

	function observe(event: Event) {
		if (event.kind === "progress") return;
		const status =
			event.kind === "candidate"
				? "answered"
				: event.kind === "suspended" || event.kind === "cancelled"
					? event.kind
					: event.kind === "calls" ||
							(event.kind === "resumed" && event.pending.length)
						? "waiting"
						: "running";
		reflect(
			event.runId,
			event.revision,
			status,
			event.kind === "candidate" ? event.text : undefined,
		);
	}

	async function validate(saved: RunState, owner: Owner, restored = 0) {
		const { runId } = saved;
		const target = original(runId, owner);
		let advanced: RecoveryRecord | undefined;
		if (saved.pending.length) {
			check(target, missing);
			const offset = saved.results.length;
			const batch = await target.load(runId, offset);
			const known = verify(runId, offset, batch);
			check(known.offset <= offset, mismatch);
			if (batch) {
				check(
					compatible(
						batch,
						saved,
						(result, request) =>
							result?.runId === runId &&
							isDeepStrictEqual(result.call, request.call),
					),
					mismatch,
				);
				if (known.offset !== offset || known.revision < batch.revision)
					advanced = batch;
			}
		}
		check(
			saved.checkpoint === undefined || owner.engine,
			"Use the original engine to resume this checkpoint.",
		);
		if (!finished(saved))
			owner.engine?.validate?.(
				structuredClone({ ...saved, results: saved.results.slice(restored) }),
			);
		if (advanced) save(() => remember(advanced));
	}

	async function read(
		owner?: Owner,
		recovering = false,
	): Promise<RunState | undefined> {
		const prior = last();
		if (!prior) return;
		const { runId } = prior.state;
		const restore = "Restore the original host's saved run before continuing.";
		if (!prior.external) {
			check(!owner?.store || owner.store === store, restore);
			const state = load(runId);
			if (recovering && state && !finished(state) && owner)
				await validate(state, owner);
			return state;
		}
		check(owner?.store && owner.store !== store, restore);
		const state = await owner.store.load(runId);
		if (state === undefined && prior.state.revision === 0) {
			const target = original(runId, owner);
			check(
				handoff(runId).offset === -1 &&
					(await target?.load(runId, 0)) === undefined,
				mismatch,
			);
			return;
		}
		check(
			state &&
				state.runId === runId &&
				state.version === protocolVersion &&
				Number.isSafeInteger(state.revision) &&
				state.revision > 0 &&
				state.revision >= prior.state.revision &&
				(!finished(prior.state) || state.status === prior.state.status) &&
				(state.status !== "answered" || typeof state.candidate === "string") &&
				state.input === prior.state.input,
			restore,
		);
		if (
			!finished(state) &&
			(recovering || state.revision > prior.state.revision)
		) {
			if (
				!recovering &&
				((state.pending.length && !selected(owner)) ||
					(state.checkpoint !== undefined && !owner.engine))
			)
				return state;
			await validate(state, owner);
		}
		reflect(runId, state.revision, state.status, state.candidate);
		return state;
	}

	function current(owner?: Owner) {
		return read(owner);
	}

	function canReplacePrompt() {
		const prior = last();
		if (!prior || prior.external || !pendingSettings()?.connection)
			return false;
		const { runId, status, pending, results, checkpoint } = prior.state;
		const binding = handoff(runId);
		return (
			status === "running" &&
			prior.state.candidate === undefined &&
			!pending.length &&
			!results.length &&
			checkpoint === undefined &&
			binding.source === "session" &&
			binding.offset === -1 &&
			!record(runId, 0)
		);
	}

	async function replaceInput(owner?: Owner) {
		const previous = last();
		const message = "Resume or cancel the unfinished request first.";
		check(
			previous &&
				!previous.external &&
				owner?.store === store &&
				canReplacePrompt(),
			message,
		);
		const { state } = previous;
		check(
			await store.commit(
				{ ...state, status: "cancelled", revision: state.revision + 1 },
				state.revision,
			),
			message,
		);
	}

	async function start(
		input: string,
		owner?: Owner,
		settings?: RequestSettings,
		review?: Review,
		replacePrompt = false,
		queued?: string,
	) {
		activity++;
		const previous = last();
		if (replacePrompt) await replaceInput(owner);
		else if (previous && !finished(previous.state)) {
			const state = await current(owner);
			check(
				state && finished(state),
				"Resume or cancel the unfinished request first.",
			);
		}
		if (queued) {
			const first = queue.waiting()[0];
			check(first?.id === queued && first.input === input, unavailable);
		}
		const request = {
			kind: "start" as const,
			runId: queued ?? randomUUID(),
			input,
		};
		watch(
			request.runId,
			owner,
			false,
			owner && !owner.store ? input : undefined,
			review,
			structuredClone(settings),
		);
		try {
			if (owner?.store && owner.store !== store)
				save(() =>
					add(
						{ runId: request.runId, input, status: "running", revision: 0 },
						true,
					),
				);
			return request;
		} catch (error) {
			release(request.runId);
			throw error;
		}
	}

	async function resume(owner: Owner & { harness: Harness }, review?: Review) {
		activity++;
		const prior = last();
		const saved = await read(owner, true);
		if (!saved && prior?.external && prior.state.revision === 0) {
			const { runId, input } = prior.state;
			watch(runId, owner, false, undefined, review);
			return { kind: "start" as const, runId, input };
		}
		check(saved, "Choose a conversation with unfinished work.");
		check(saved.status !== "cancelled", "This request was cancelled.");
		check(
			saved.status !== "answered",
			"This request was answered. Start a follow-up.",
		);
		const { runId, version } = saved;

		watch(runId, owner, saved.pending.length > 0, undefined, review);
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

	const requests: ConversationQueue = {
		add: queue.add,
		waiting: queue.waiting,
		load: queue.load,
		current() {
			const state = last()?.state;
			if (state) return queue.forRun(state.runId);
		},
		async bind(host, runId, prior, settings) {
			activity++;
			const owner = { journal: host.journal, engine: host.engine };
			if (prior) {
				for (const attempt of [...prior.previous, prior.current]) {
					if (attempt.pending.length || attempt.runId === runId)
						await validate(
							attempt,
							owner,
							attempt === prior.current ? prior.restored : 0,
						);
				}
			}
			watch(
				runId,
				owner,
				!!prior?.current.pending.length && prior.current.runId === runId,
				undefined,
				undefined,
				settings,
			);
		},
		commit(state, previous, visible, recipient) {
			const committed = queue.commit(
				state,
				previous,
				(prior) => {
					if (prior && prior.current.runId !== visible.runId) {
						const current = last()?.state;
						check(current?.runId === prior.current.runId, mismatch);
						const superseded = {
							...current,
							status: "cancelled" as const,
							candidate: undefined,
							superseded: true,
						};
						replace(superseded);
					}
					if (
						prior?.current.runId === visible.runId &&
						prior.current.status === "answered" &&
						visible.status === "suspended"
					) {
						const turn = last()?.state;
						check(
							turn?.runId === visible.runId &&
								turn.revision === visible.revision - 1 &&
								turn.status !== "cancelled",
							mismatch,
						);
						db.prepare("DELETE FROM summaries WHERE session=? AND run=?").run(
							id,
							turn.runId,
						);
						db.prepare(
							"DELETE FROM summary_replies WHERE session=? AND run=?",
						).run(id, turn.runId);
						db.prepare("DELETE FROM model_turns WHERE session=? AND run=?").run(
							id,
							turn.runId,
						);
						replace(visible);
						saveSettings(visible);
						return;
					}
					const turn: RunState =
						visible.status === "answered"
							? { ...visible, status: "running" }
							: visible;
					check(write(turn, turn.revision - 1), mismatch);
					if (prior && prior.current.runId !== turn.runId)
						context.continueRun(prior.current.runId, turn.runId);
				},
				recipient,
			);
			if (committed && visible.status === "cancelled") release(visible.runId);
			return committed;
		},
		deliver({ runId, revision }) {
			save(() => {
				const turn = last()?.state;
				const current = queue.forRun(runId)?.current;
				check(
					turn?.runId === runId &&
						turn.revision === revision &&
						turn.status === "running" &&
						typeof turn.candidate === "string" &&
						current?.status === "answered" &&
						current.revision === revision,
					mismatch,
				);
				replace({ ...turn, status: "answered" });
			});
			release(runId);
		},
	};

	return {
		id,
		worker(options: WorkerOptions) {
			return bindWorker(
				{
					id,
					requests,
					journal,
					recordModel,
					forRun: queue.forRun,
					async history(messages, signal, current) {
						const source = historySource(messages);
						check(!source || histories.has(source), mismatch);
						const omit = new Set<string>();
						const history = [];
						const prior = db
							.prepare(
								"SELECT run FROM turns JOIN assignments USING(session,run) WHERE session=? AND json_extract(turns.state,'$.status')='answered' ORDER BY position",
							)
							.all(id);
						for (const row of prior) {
							const runId = String(row.run);
							const saved = queue.forRun(runId);
							if (!saved || !(await current(saved))) omit.add(runId);
							else history.push({ runId, revision: saved.revision });
							signal.throwIfAborted();
						}
						if (!omit.size)
							return { history, messages: messages ?? modelHistory() };
						const options = source && histories.get(source);
						return {
							history,
							messages: options
								? await replayHistory(options, signal, omit)
								: contextHistory(omit).messages,
						};
					},
					parent: queue.parent,
					visible: (runId) => entry(runId)?.state.status,
				},
				options,
			);
		},
		turnCount() {
			const row = db
				.prepare(
					"SELECT count(*) AS total FROM turns WHERE session=? AND json_extract(state,'$.superseded') IS NULL",
				)
				.get(id);
			return Number(row?.total);
		},
		requests,
		replaceInput,
		store: context.bind(store),
		journal,
		preferences: context.preferences,
		history,
		modelHistory,
		requestHistory,
		stageContext,
		transcript: () => transcript(db, id),
		recordActivity,
		recordModel,
		lastTurn,
		pendingSettings,
		canReplacePrompt,
		current,
		start,
		resume,
		observe,
		close,
	};
}
