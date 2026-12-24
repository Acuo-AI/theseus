import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AssignmentState } from "./assignments.js";
import type { Host } from "./host.js";
import type { RunState } from "./index.js";

export interface ConversationQueue
	extends Pick<Queue, "add" | "waiting" | "load"> {
	current(): AssignmentState | undefined;
	bind(host: Host, runId: string, prior?: AssignmentState): Promise<void>;
	commit(next: AssignmentState, previous: number, visible: RunState): boolean;
}

export type QueuedRequest = { id: string; input: string };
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
	`);

	function add(input: string): QueuedRequest {
		const id = randomUUID();
		save(() =>
			db
				.prepare("INSERT INTO waiting(session,id,input) VALUES (?,?,?)")
				.run(session, id, input),
		);
		return { id, input };
	}

	function waiting(): QueuedRequest[] {
		return db
			.prepare("SELECT id,input FROM waiting WHERE session=? ORDER BY position")
			.all(session)
			.map(({ id, input }) => ({ id: String(id), input: String(input) }));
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

	function commit(
		next: AssignmentState,
		previous: number,
		project: (prior: AssignmentState | undefined) => void,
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
			if (!prior) take(next.assignmentId);
			return true;
		});
	}

	return { add, waiting, take, load, forRun, commit };
}
