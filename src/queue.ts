import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AssignmentState } from "./assignments.js";
import type { RequestSettings } from "./sessions.js";
import type { Host } from "./host.js";
import type { RunState } from "./index.js";
import type { ParentRequest } from "./workers.js";

export interface ConversationQueue
	extends Pick<Queue, "add" | "waiting" | "load"> {
	current(): AssignmentState | undefined;
	bind(
		host: Pick<Host, "engine" | "journal">,
		runId: string,
		prior?: AssignmentState,
		settings?: RequestSettings,
	): Promise<void>;
	commit(
		next: AssignmentState,
		previous: number,
		visible: RunState,
		recipient?: ParentRequest,
	): boolean;
	deliver(position: Pick<RunState, "runId" | "revision">): void;
}

export type QueuedRequest = { id: string; input: string; context?: string };
export type Queue = ReturnType<typeof createQueue>;

export function createQueue(
	db: DatabaseSync,
	session: string,
	save: <T>(write: () => T) => T,
) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS waiting (
			position INTEGER PRIMARY KEY,
			session TEXT NOT NULL,
			id TEXT NOT NULL,
			input TEXT NOT NULL,
			context TEXT,
			UNIQUE (session,id)
		);
		CREATE TABLE IF NOT EXISTS assignments (
			session TEXT NOT NULL,
			id TEXT NOT NULL,
			run TEXT NOT NULL,
			state TEXT NOT NULL CHECK(json_valid(state)),
			PRIMARY KEY (session,id),
			UNIQUE (session,run)
		);
		CREATE TABLE IF NOT EXISTS delegations (
			session TEXT NOT NULL,
			id TEXT NOT NULL,
			parent TEXT NOT NULL CHECK(json_valid(parent)),
			PRIMARY KEY (session,id),
			FOREIGN KEY (session,id) REFERENCES assignments(session,id)
		);
	`);

	if (
		!db
			.prepare(
				"SELECT 1 FROM pragma_table_info('waiting') WHERE name='context'",
			)
			.get()
	)
		db.exec("ALTER TABLE waiting ADD COLUMN context TEXT");
	function add(
		input: string,
		context?: string,
		prepare?: (runId: string) => void,
	): QueuedRequest {
		const id = randomUUID();
		prepare?.(id);
		save(() =>
			db
				.prepare(
					"INSERT INTO waiting(session,id,input,context) VALUES (?,?,?,?)",
				)
				.run(session, id, input, context ?? null),
		);
		return context === undefined ? { id, input } : { id, input, context };
	}

	function waiting(): QueuedRequest[] {
		return db
			.prepare(
				"SELECT id,input,context FROM waiting WHERE session=? ORDER BY position",
			)
			.all(session)
			.map(({ id, input, context }) => ({
				id: String(id),
				input: String(input),
				...(typeof context === "string" ? { context } : {}),
			}));
	}

	function take(id: string) {
		db.prepare("DELETE FROM waiting WHERE session=? AND id=?").run(session, id);
	}

	function read(key: "id" | "run", value: string): AssignmentState | undefined {
		const row = db
			.prepare(
				key === "id"
					? "SELECT state FROM assignments WHERE session=? AND id=?"
					: "SELECT state FROM assignments WHERE session=? AND run=?",
			)
			.get(session, value);
		if (row) return JSON.parse(String(row.state));
	}

	const load = (id: string) => read("id", id);
	const forRun = (run: string) => read("run", run);

	function parent(id: string): ParentRequest | undefined {
		const row = db
			.prepare("SELECT parent FROM delegations WHERE session=? AND id=?")
			.get(session, id);
		if (row) return JSON.parse(String(row.parent));
	}

	function commit(
		next: AssignmentState,
		previous: number,
		project: (prior: AssignmentState | undefined) => void,
		recipient?: ParentRequest,
	) {
		return save(() => {
			const prior = load(next.assignmentId);
			if ((prior?.revision ?? 0) !== previous || next.revision !== previous + 1)
				return false;
			project(prior);
			db.prepare(`
				INSERT INTO assignments(session,id,run,state) VALUES (?,?,?,?)
				ON CONFLICT(session,id) DO UPDATE SET run=excluded.run,state=excluded.state
			`).run(
				session,
				next.assignmentId,
				next.current.runId,
				JSON.stringify(next),
			);
			if (!prior) {
				if (recipient)
					db.prepare(
						"INSERT INTO delegations(session,id,parent) VALUES (?,?,?)",
					).run(session, next.assignmentId, JSON.stringify(recipient));
				take(next.assignmentId);
			}
			return true;
		});
	}

	return { add, waiting, take, load, forRun, parent, commit };
}
