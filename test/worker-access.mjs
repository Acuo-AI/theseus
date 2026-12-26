import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createEngine } from "@acuo/theseus/engine";
import { openSession } from "@acuo/theseus/sessions";
import { adapter } from "./session-host.mjs";

const collect = { id: "collect", name: "collect", arguments: {} };
const receiptStages = ["stored", "answered", "late", "review"];
const tool = (name) => ({
	name,
	description: name,
	schema: { type: "object" },
});
async function last(events) {
	let latest;
	let answers = 0;
	let resumes = 0;
	for await (const event of events) {
		if (event.kind === "candidate") assert.equal(++answers, 1);
		if (event.kind === "resumed") assert.ok(++resumes <= 2);
		latest = event;
	}
	return latest;
}
const start = (worker, runId, tools = worker.dispatcher.discover()) =>
	last(
		worker.run({
			version: 1,
			kind: "start",
			runId,
			input: runId,
			instructions: "",
			tools,
		}),
	);

async function exercise(
	directory,
	stage,
	correct,
	history,
	{ args, repeat = true, external = false } = {},
) {
	let parent = openSession({ directory });
	const child = openSession({ directory });
	const append = {
		id: "append",
		name: "append",
		arguments: args ?? { name: "Iris" },
	};
	const batch = (id, offset) =>
		adapter(join(directory, `${id}-${offset}.json`));
	const journal = external
		? {
				load: (id, offset) => batch(id, offset).load(id, offset),
				commit: (item, revision) =>
					batch(item.runId, item.offset).commit(item, revision),
			}
		: undefined;
	const access = new AbortController();
	const paused = Promise.withResolvers();
	const proceed = Promise.withResolvers();
	const writes = [];
	const checks = [];
	const approvals = [];
	let shared;
	let recovering = false;
	let recoveryTurns = 0;
	let available = stage !== "late";
	const source = child.worker({
		assignmentId: "route",
		parent: { sessionId: parent.id, runId: "read", call: collect },
		verifyResult: () => false,
		applies: () => true,
		async *model(turn) {
			yield {
				kind: "candidate",
				text: turn.runId === "child" ? "Iris" : "Fern",
			};
		},
	});
	const answer = await start(source, "child", []);
	async function withdraw() {
		if (correct) {
			const next = await last(
				source.run({
					...answer,
					kind: "correct",
					nextRunId: "replace",
					input: "Use Fern instead.",
				}),
			);
			assert.equal(next.text, "Fern");
			assert.equal(await source.isCurrent(answer), false);
		} else access.abort();
	}
	async function pause() {
		paused.resolve();
		await proceed.promise;
	}
	const handlers = [
		{
			tool: tool("collect"),
			authorize: () => access.signal,
			async execute() {
				shared = await source.handoff(
					parent,
					answer,
					undefined,
					({ answer }) => ({
						access: access.signal,
						outcome: { kind: "value", value: answer },
					}),
				);
				return shared;
			},
		},
		{
			tool: tool("append"),
			async authorize(_, signal) {
				approvals.push("append");
				if (stage === "approval") await pause();
				return signal;
			},
			async execute(request, context) {
				if (stage === "execute") await pause();
				checks.push(await context.current());
				if (!checks.at(-1)) return;
				const result = {
					...request,
					outcome: { kind: "effect", receipt: { line: 1 } },
				};
				writes.push(result);
				if (available) return result;
			},
		},
	];
	function open(assignmentId) {
		function verifyResult(result) {
			if (result.call.name === "append")
				return available && isDeepStrictEqual(result, writes[0]);
			return (
				!access.signal.aborted &&
				isDeepStrictEqual(result, shared) &&
				source.isCurrent(answer)
			);
		}
		return parent.worker({
			assignmentId,
			applies: () => true,
			verifyResult,
			engine: correct
				? createEngine({
						contextTokens: 8192,
						outputTokens: 512,
						async context({ tools }, signal) {
							const history = await parent.requestHistory(
								{ tools, verifyResult },
								signal,
							);
							return { history };
						},
					})
				: undefined,
			recovery: {
				journal,
				handlers: () => handlers,
				read: (request) =>
					available && request.call.name === "append" ? writes[0] : undefined,
			},
			async *model(turn, _, context) {
				if (recovering) {
					assert.equal(++recoveryTurns, 1);
					assert.doesNotMatch(JSON.stringify([turn, context]), /Iris/);
					if (writes.length) {
						assert.deepEqual(
							[...turn.evidence, ...turn.results],
							[{ ...writes[0], call: { ...append, arguments: {} } }],
						);
						yield repeat
							? { kind: "calls", calls: [append] }
							: { kind: "candidate", text: "Line verified." };
					} else if (stage === "before")
						yield { kind: "calls", calls: [collect] };
					else yield { kind: "candidate", text: "Please check the name." };
					return;
				}
				if (turn.runId === "read" && !turn.results.length) {
					yield { kind: "calls", calls: [collect] };
				} else if (history && turn.runId === "read") {
					yield { kind: "candidate", text: turn.results[0].outcome.value };
				} else if (turn.results.at(-1)?.outcome.kind === "effect") {
					yield { kind: "candidate", text: "Iris saved." };
				} else {
					const name = history
						? turn.history.at(-1).content
						: turn.results[0].outcome.value;
					assert.equal(name, "Iris");
					yield {
						kind: "calls",
						calls: [{ ...append, arguments: args ?? { name } }],
					};
				}
			},
		});
	}
	function reopen() {
		const { id } = parent;
		parent.close();
		parent = openSession({ directory, id });
		return open(history ? "write" : "read");
	}
	try {
		let worker = open("read");
		const first = await start(worker, "read");
		const read = await worker.dispatcher.dispatch(first);
		assert.equal(read.status, "complete");
		let event = await last(
			worker.run({ ...first, kind: "results", results: read.results }),
		);
		if (history) {
			assert.equal(event.text, "Iris");
			if (stage === "history") {
				const recap = parent.stageContext();
				assert.ok(recap.commit(recap.messages));
				await withdraw();
				assert.equal(await worker.retryDelivery("read"), undefined);
				recovering = true;
				worker = reopen();
				const reply = await start(worker, "write");
				assert.equal(reply.text, "Please check the name.");
				assert.equal(parent.history()[1].content, "Iris");
				assert.equal(parent.requests.load("read").current.candidate, "Iris");
				return;
			}
			worker = reopen();
			event = await start(worker, "write");
		}
		assert.deepEqual(event.calls, [append]);
		assert.equal(await worker.isCurrent(event), true);
		worker = reopen();
		if (stage === "before" || stage === "correction") await withdraw();
		const pending = worker.dispatcher.dispatch(event);
		if (stage === "approval" || stage === "execute") {
			await paused.promise;
			await withdraw();
			proceed.resolve();
		}
		const report = await pending;
		const written = receiptStages.includes(stage);
		if (written) {
			assert.equal(report.status, stage === "late" ? "missing" : "complete");
			if (stage === "answered")
				event = await last(
					worker.run({ ...event, kind: "results", results: report.results }),
				);
			await withdraw();
		} else {
			assert.notEqual(report.status, "complete");
			if (stage === "before" || stage === "correction")
				assert.deepEqual(approvals, []);
			assert.deepEqual(checks, stage === "execute" ? [false] : []);
		}
		assert.equal(await worker.isCurrent(event), false);
		if (event.kind === "calls")
			assert.equal((await worker.dispatcher.dispatch(event)).status, "stale");
		else assert.equal(await worker.retryDelivery(event.runId), undefined);
		recovering = true;
		worker = reopen();
		if (stage === "execute") {
			const stop = await last(worker.run({ ...event, kind: "cancel" }));
			assert.equal(stop.kind, "cancelled");
		} else if (stage === "correction") {
			const response = await last(
				worker.run({
					...event,
					kind: "correct",
					nextRunId: "amended",
					input: "Check again.",
				}),
			);
			assert.equal(response.text, "Please check the name.");
			assert.equal(await worker.isCurrent(event), false);
		} else {
			let renewed;
			if (stage === "review")
				renewed = await last(
					worker.run({
						...event,
						kind: "correct",
						nextRunId: "review",
						input: "Verify the line.",
					}),
				);
			else if (stage === "answered")
				renewed = await last(worker.run({ ...event, kind: "resume" }));
			else renewed = await last(worker.resume());
			if (stage === "late") {
				assert.equal(renewed.kind, "unresolved");
				assert.equal(recoveryTurns, 0);
				assert.deepEqual(renewed.request, { runId: event.runId, call: append });
				available = true;
				worker = reopen();
				renewed = await last(worker.run({ ...renewed, kind: "retryReceipt" }));
			}
			if (stage === "before") {
				assert.equal(renewed.kind, "calls");
				assert.doesNotMatch(JSON.stringify(renewed.calls), /Iris/);
				const stop = await last(worker.run({ ...renewed, kind: "cancel" }));
				assert.equal(stop.kind, "cancelled");
			} else if (written) {
				assert.equal(renewed.kind, "candidate");
				if (repeat) assert.match(renewed.text, /already confirmed/);
				else assert.equal(renewed.text, "Line verified.");
				assert.equal(await worker.isCurrent(renewed), true);
				worker = reopen();
				const saved = await last(worker.resume());
				assert.equal(saved.kind, "saved");
				assert.equal(saved.text, renewed.text);
				assert.ok(await worker.isCurrent(saved));
				assert.deepEqual(await worker.retryDelivery(saved.runId), saved);
				available = false;
				assert.equal(await worker.isCurrent(saved), false);
				assert.equal(await worker.retryDelivery(saved.runId), undefined);
				available = true;
				assert.deepEqual(await worker.retryDelivery(saved.runId), saved);
				const original = await (journal ?? parent.journal).load(
					event.runId,
					history ? 0 : 1,
				);
				assert.deepEqual(original.entries[0].result, writes[0]);
				assert.deepEqual(approvals, ["append"]);
				assert.deepEqual(checks, [true]);
				assert.equal(recoveryTurns, 1);
			} else assert.equal(renewed.text, "Please check the name.");
		}
		assert.equal(writes.length, written ? 1 : 0);
	} finally {
		parent.close();
		child.close();
	}
}

const receipts = [];
for (const args of [{}, { tag: "fixed" }, undefined]) {
	for (const repeat of [false, true]) {
		for (const external of [false, true])
			receipts.push({ args, repeat, external });
	}
}

for (const stage of [
	"before",
	"approval",
	"correction",
	"execute",
	...receiptStages,
	"history",
]) {
	for (const correct of [false, true]) {
		for (const history of stage === "history" ? [true] : [false, true]) {
			const variants = receiptStages.includes(stage) ? receipts : [undefined];
			for (const options of variants) {
				const directory = mkdtempSync(join(tmpdir(), "worker grants "));
				try {
					await exercise(directory, stage, correct, history, options);
				} finally {
					rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
				}
			}
		}
	}
}
