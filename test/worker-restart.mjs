import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createEngine } from "@acuo/theseus/engine";
import { openSession } from "@acuo/theseus/sessions";
import { adapter } from "./session-host.mjs";

const call = (name, args = {}) => ({ name, id: name, arguments: args });
const tool = (name) => ({
	name,
	description: name,
	schema: { type: "object" },
});
const calls = (...args) => ({ kind: "calls", calls: [call(...args)] });
const answer = (text) => ({ kind: "candidate", text });
const start = (runId, tools) => ({
	version: 1,
	kind: "start",
	instructions: "Keep the original order.",
	input: runId,
	runId,
	tools,
});
const correct = (event, nextRunId) => ({
	...event,
	kind: "correct",
	nextRunId,
	input: nextRunId,
});

async function until(events, kind) {
	let last;
	let resumes = 0;
	for await (const event of events) {
		if (event.kind === "resumed")
			assert.ok(++resumes <= 2, "Resume must make progress");
		if (event.kind === kind) return event;
		last = event;
	}
	if (kind) assert.fail(`Expected ${kind}, got ${last?.kind}`);
	return last;
}

async function exercise(
	directory,
	kind,
	external,
	engine,
	{ stage, corrections = 0, change, append },
) {
	let parent = openSession({ directory });
	const child = openSession({ directory });
	const other = openSession({ directory });
	const access = new AbortController();
	const batch = (runId, offset) =>
		adapter(join(directory, `${runId}-${offset}.json`));
	const journal = external
		? {
				load: (id, offset) => batch(id, offset).load(id, offset),
				commit: (next, previous) =>
					batch(next.runId, next.offset).commit(next, previous),
			}
		: undefined;
	const original = {
		runId: "source",
		call: call("record"),
		outcome: { kind: "effect", receipt: { name: "Iris", note: "private" } },
	};
	const source = child.worker({
		assignmentId: "order",
		parent: { sessionId: parent.id, runId: "initial", call: call("collect") },
		verifyResult: (item) => isDeepStrictEqual(item, original),
		applies: () => true,
		async *model(turn) {
			yield turn.runId === "changed"
				? answer("Updated.")
				: turn.results.length
					? answer("Iris")
					: calls("record");
		},
	});
	const service = [];
	let shared;
	let reply;
	let replacement;
	let withdrawn = false;
	let progressed = false;
	let turns = 0;
	const proof = (request) =>
		service.find(
			(item) =>
				item.runId === request.runId &&
				isDeepStrictEqual(item.call, request.call),
		);
	const handlers = ["collect", "check", "append", "publish", "confirm"].map(
		(name) => ({
			tool: tool(name),
			authorize: (_, signal) => (name === "publish" ? undefined : signal),
			async execute(request, context) {
				assert.ok(await context.current());
				const result =
					name === "collect"
						? shared
						: {
								...request,
								outcome:
									name === "append"
										? { kind: "effect", receipt: { line: 1 } }
										: { kind: "value", value: "checked" },
							};
				service.push(result);
				return result;
			},
		}),
	);
	function bind() {
		return parent.worker({
			assignmentId: "order",
			engine,
			applies: () => true,
			verifyResult(item) {
				if (item.call.name !== "collect")
					return isDeepStrictEqual(item, proof(item));
				if (replacement) return isDeepStrictEqual(item, replacement);
				return (
					!access.signal.aborted &&
					isDeepStrictEqual(item, shared) &&
					source.isCurrent(reply)
				);
			},
			recovery: {
				journal,
				handlers: () => handlers,
				async read(request) {
					if (request.call.name !== "collect") return proof(request);
					if (!replacement || !journal || stage !== "candidate")
						return replacement;
					const record = await journal.load(request.runId, 0);
					const { revision, entries } = record;
					assert.ok(
						await journal.commit(
							{
								...record,
								revision: revision + 1,
								entries: [{ ...entries[0], result: replacement }],
							},
							revision,
						),
					);
				},
			},
			async *model(turn, _, context) {
				turns++;
				const view = JSON.stringify([turn, context]);
				assert.doesNotMatch(view, /private|Moss/);
				assert.equal(turn.instructions, "Keep the original order.");
				const evidence = [...turn.evidence, ...turn.results];
				if (withdrawn) {
					assert.doesNotMatch(view, /Iris/);
					const receipt = service.find((item) => item.call.name === "append");
					const confirmed = service.find(
						(item) => item.call.name === "confirm",
					);
					assert.deepEqual(evidence, [
						...(replacement ? [replacement] : []),
						...(append ? [{ ...receipt, call: call("append") }] : []),
						...(confirmed ? [confirmed] : []),
					]);
					yield stage === "partial" && !confirmed
						? calls("confirm", receipt.outcome.receipt)
						: answer("Check the name again.");
					return;
				}
				if (!evidence.length) {
					yield calls("collect");
					return;
				}
				assert.deepEqual(evidence[0], shared);
				const outcome = evidence[0].outcome;
				const name = kind === "effect" ? outcome.receipt.name : outcome.value;
				if (corrections && turn.runId === "initial") yield answer("Ready.");
				else if (evidence.length === 1) yield calls("check", { name });
				else if (corrections === 2 && turn.runId === "inspect")
					yield answer("Checked.");
				else if (append && evidence.length === 2)
					yield stage === "partial"
						? {
								kind: "calls",
								calls: [call("append", { name }), call("publish", { name })],
							}
						: calls("append", { name });
				else {
					assert.deepEqual(evidence, service);
					if (stage === "progress" && !progressed) {
						progressed = true;
						yield { kind: "progress", text: "Checking the order." };
					}
					yield answer("Done.");
				}
			},
		});
	}
	let host = bind();
	function reopen() {
		const { id } = parent;
		parent.close();
		parent = openSession({ directory, id });
		host = bind();
	}
	async function submit(event, stop) {
		const report = await host.dispatcher.dispatch(event);
		assert.equal(report.status, "complete");
		return until(
			host.run({ ...event, kind: "results", results: report.results }),
			stop,
		);
	}
	try {
		const pending = await until(
			host.run(start("initial", host.dispatcher.discover())),
		);
		const record = await until(source.run(start("source", [tool("record")])));
		reply = await until(
			source.run({ ...record, kind: "results", results: [original] }),
		);
		shared = await source.handoff(
			parent,
			reply,
			kind === "effect" ? original : undefined,
			({ answer, result }) => ({
				access: access.signal,
				outcome:
					kind === "effect"
						? { kind, receipt: { name: result.outcome.receipt.name } }
						: { kind, value: answer },
			}),
		);
		assert.ok(shared);
		let step = await submit(pending);
		if (corrections) step = await until(host.run(correct(step, "inspect")));
		if (append) step = await submit(step);
		if (corrections === 2) step = await until(host.run(correct(step, "save")));
		if (stage === "journal" || stage === "partial") {
			assert.equal(
				(await host.dispatcher.dispatch(step)).status,
				stage === "partial" ? "needs_approval" : "complete",
			);
		} else {
			if (stage !== "calls") step = await submit(step, stage);
			assert.equal(step.kind, stage);
		}
		const latest =
			!corrections &&
			(await (journal ?? parent.journal).load("initial", service.length - 1));
		if (change === "correct")
			await until(source.run(correct(reply, "changed")));
		if (change === "revoke") access.abort();
		withdrawn = !!change;
		const separate = other.worker({
			assignmentId: "order",
			applies: () => true,
			verifyResult: () => false,
			async *model() {
				yield answer("Moss");
			},
		});
		const independent = await until(separate.run(start(step.runId, [])));
		const count = turns;
		reopen();
		let resumed = await until(host.resume());
		if (!withdrawn && (stage === "calls" || stage === "journal")) {
			assert.deepEqual(resumed.pending, step.calls);
			resumed = await submit(resumed);
		}
		if (withdrawn && kind === "effect") {
			const request = { runId: "initial", call: call("collect") };
			for (let pass = 0; pass < 3; pass++) {
				assert.equal(resumed.kind, "unresolved");
				assert.deepEqual(resumed.request, request);
				assert.deepEqual(resumed.evidence, []);
				assert.equal(turns, count);
				reopen();
				if (pass === 2)
					replacement = {
						...request,
						outcome: { kind: "effect", receipt: { recorded: true } },
					};
				resumed = await until(
					pass === 0
						? host.resume()
						: host.run({ ...resumed, kind: "retryReceipt" }),
				);
			}
			const receipt = await (journal ?? parent.journal).load("initial", 0);
			assert.equal(receipt.userRetries, 2);
			assert.deepEqual(receipt.entries[0].result, replacement);
			if (latest) {
				assert.deepEqual(
					await (journal ?? parent.journal).load("initial", latest.offset),
					latest,
				);
				if (!external)
					assert.equal(
						await parent.journal.commit(
							{ ...receipt, revision: receipt.revision + 1 },
							receipt.revision,
						),
						false,
					);
			}
		}
		assert.equal(turns, count + 1);
		if (stage === "partial") {
			assert.deepEqual(resumed.calls, [call("confirm", { line: 1 })]);
			reopen();
			resumed = await submit(await until(host.resume()));
		}
		assert.equal(resumed.text, withdrawn ? "Check the name again." : "Done.");
		assert.ok(await separate.isCurrent(independent));
		reopen();
		assert.equal((await until(host.resume())).text, resumed.text);
		assert.equal(turns, count + (stage === "partial" ? 2 : 1));
		assert.deepEqual(
			service.map((item) => item.call.name),
			[
				"collect",
				"check",
				...(append ? ["append"] : []),
				...(stage === "partial" ? ["confirm"] : []),
			],
		);
	} finally {
		parent.close();
		child.close();
		other.close();
	}
}

for (const kind of ["effect", "value"]) {
	for (const external of [false, true]) {
		for (const engine of [
			undefined,
			createEngine({ contextTokens: 8192, outputTokens: 512 }),
		]) {
			for (const scenario of [
				{ stage: "accepted", corrections: 1 },
				{ stage: "accepted", corrections: 2, append: true },
				{ stage: "progress", corrections: 1 },
				{ stage: "calls", corrections: 1 },
				{ stage: "journal", corrections: 2, append: true },
				{ stage: "candidate", change: "correct" },
				{ stage: "candidate", change: "revoke", append: true },
				{ stage: "accepted", change: "revoke" },
				{ stage: "accepted", corrections: 1, change: "correct" },
				{ stage: "accepted", corrections: 2, change: "revoke", append: true },
				{ stage: "journal", corrections: 1, change: "revoke", append: true },
				{ stage: "partial", corrections: 1, change: "correct", append: true },
			]) {
				const directory = mkdtempSync(join(tmpdir(), "worker restart "));
				try {
					await exercise(directory, kind, external, engine, scenario);
				} finally {
					rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
				}
			}
		}
	}
}
