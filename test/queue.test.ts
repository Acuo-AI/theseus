import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createQueue } from "../src/queue.ts";
import type { RunState } from "../src/index.js";

const first: RunState = {
	version: 1,
	runId: "first",
	revision: 1,
	status: "running",
	input: "Write a hiking guide.",
	instructions: "",
	tools: [],
	pending: [],
	results: [],
};

test("a conversation owns its queue and consumes a request with its first save", () => {
	const db = new DatabaseSync(":memory:");
	try {
		const open = (session: string) =>
			createQueue(db, session, (write) => {
				db.exec("BEGIN");
				try {
					const result = write();
					db.exec("COMMIT");
					return result;
				} catch (error) {
					db.exec("ROLLBACK");
					throw error;
				}
			});
		const queue = open("one");
		const next = queue.add(first.input);
		const other = queue.add(first.input);
		assert.notEqual(next.id, other.id);
		assert.deepEqual(open("two").waiting(), []);
		assert.deepEqual(open("one").waiting(), [next, other]);
		const state = {
			assignmentId: next.id,
			current: first,
			revision: 1,
			previous: [],
		};
		assert.throws(() =>
			queue.commit(state, 0, () => {
				throw new Error("Save failed");
			}),
		);
		assert.deepEqual(open("one").waiting(), [next, other]);
		assert.equal(queue.load(next.id), undefined);
		assert.equal(
			queue.commit(state, 0, () => {}),
			true,
		);
		assert.deepEqual(open("one").waiting(), [other]);
		assert.equal(
			queue.commit(state, 0, () => assert.fail()),
			false,
		);
		assert.deepEqual(open("one").load(next.id), state);
		assert.equal(open("two").load(next.id), undefined);
		const replacement = {
			...state,
			revision: 2,
			previous: [first],
			current: { ...first, runId: "second", input: "Experienced hikers." },
		};
		assert.equal(
			queue.commit(replacement, 1, (prior) => assert.deepEqual(prior, state)),
			true,
		);
		assert.equal(queue.forRun("first"), undefined);
		assert.deepEqual(open("one").forRun("second"), replacement);
		assert.equal(
			queue.commit({ ...state, revision: 2 }, 1, () => assert.fail()),
			false,
		);
		assert.deepEqual(queue.waiting(), [other]);
	} finally {
		db.close();
	}
});
