import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createEngine } from "@acuo/theseus/engine";
import { openSession } from "@acuo/theseus/sessions";
import { adapter } from "./session-host.mjs";

const tool = (name) => ({
	name,
	description: name,
	schema: { type: "object" },
});
const call = (name, args = {}, id = name) => ({ name, arguments: args, id });
const calls = (...calls) => ({ kind: "calls", calls });
const answer = (text) => ({ kind: "candidate", text });
const start = (runId, tools) => ({
	version: 1,
	kind: "start",
	runId,
	input: runId,
	tools,
	instructions: "",
});
const correct = (event, nextRunId) => ({
	...event,
	kind: "correct",
	nextRunId,
	input: nextRunId,
});
const first = call("append", { name: "Fern" });
const repeated = { ...first, id: "another" };
const independent = call("append", { name: "Pine" }, "second");

async function last(events, interrupt) {
	let latest;
	let resumes = 0;
	for await (const event of events) {
		if (event.kind === "resumed") assert.ok(++resumes <= 2);
		if (event.kind === interrupt) return event;
		latest = event;
	}
	if (interrupt) assert.fail(`Expected ${interrupt}`);
	return latest;
}

async function exercise(
	directory,
	external,
	engine,
	{ stage, kind = "value", change, next, placement },
) {
	let parent = openSession({ directory });
	const child = openSession({ directory });
	const batch = (id, offset) =>
		adapter(join(directory, `${id}-${offset}.json`));
	const journal = external
		? {
				load: (id, offset) => batch(id, offset).load(id, offset),
				commit: (result, revision) =>
					batch(result.runId, result.offset).commit(result, revision),
			}
		: undefined;
	const original = {
		runId: "source",
		call: call("record"),
		outcome: { kind: "effect", receipt: { name: "Iris", note: "private" } },
	};
	const source = child.worker({
		assignmentId: "find",
		parent: { sessionId: parent.id, runId: "order", call: call("collect") },
		applies: () => true,
		verifyResult: (item) => isDeepStrictEqual(item, original),
		async *model(turn) {
			if (turn.runId === "changed") yield answer("Updated.");
			else yield turn.results.length ? answer("Iris") : calls(original.call);
		},
	});
	let grant = new AbortController();
	let reply;
	let shared;
	let replacement;
	let withdrawn = false;
	let available = stage !== "late";
	let proposal = calls(change ? call("collect") : first);
	const turns = [];
	const ledger = [];
	const writes = [];
	const reads = [];
	const proof = (request) =>
		ledger.find(
			(item) =>
				item.runId === request.runId &&
				isDeepStrictEqual(item.call, request.call),
		);
	const handlers = ["collect", "check", "append"].map((name) => ({
		tool: tool(name),
		authorize: (_, signal) => signal,
		async execute(request, context) {
			assert.ok(await context.current());
			const result =
				name === "collect"
					? shared
					: {
							...request,
							outcome:
								name === "append"
									? {
											kind: "effect",
											receipt: {
												line: writes.push(request.call.arguments.name),
											},
										}
									: { kind: "value", value: "checked" },
						};
			ledger.push(result);
			if (
				request.call.id === first.id &&
				stage !== "stored" &&
				stage !== "accepted"
			)
				return;
			return result;
		},
	}));
	function bind(assignmentId = "order") {
		return parent.worker({
			assignmentId,
			engine,
			checklist: placement && {
				placement,
				steps: () => [
					{
						id: "receipt",
						description: "Get the receipt",
						operation:
							stage === "submit"
								? { name: "collect", arguments: {} }
								: { name: "append", arguments: { name: "Fern" } },
					},
				],
			},
			applies: (request) =>
				next !== "independent" || request.call.name !== "append",
			verifyResult(item) {
				if (item.call.name !== "collect")
					return isDeepStrictEqual(item, proof(item));
				if (replacement) return isDeepStrictEqual(item, replacement);
				return (
					!grant.signal.aborted &&
					isDeepStrictEqual(item, shared) &&
					source.isCurrent(reply)
				);
			},
			recovery: {
				journal,
				handlers: () => handlers,
				read(request) {
					reads.push(request);
					if (request.call.name === "collect") return replacement;
					if (available) return proof(request);
				},
			},
			async *model(turn, _, context) {
				const view = JSON.stringify([turn, context]);
				assert.doesNotMatch(view, /private/);
				if (withdrawn) assert.doesNotMatch(view, /Iris/);
				if (placement)
					assert.equal(
						turn.checklist[0].status,
						turns.length ? "completed" : "open",
					);
				turns.push([...turn.evidence, ...turn.results]);
				yield structuredClone(proposal);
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
	function submit(event, report, stop) {
		assert.equal(report.status, "complete");
		return last(
			host.run({ ...event, kind: "results", results: report.results }),
			stop,
		);
	}
	function handoff() {
		return source.handoff(
			parent,
			reply,
			kind === "effect" ? original : undefined,
			({ answer, result }) => ({
				access: grant.signal,
				outcome:
					kind === "effect"
						? { kind, receipt: { name: result.outcome.receipt.name } }
						: { kind, value: answer },
			}),
		);
	}
	async function changeAccess() {
		if (change === "correct") await last(source.run(correct(reply, "changed")));
		else grant.abort();
		withdrawn = true;
	}
	async function resumeHandoff(pending, report) {
		await changeAccess();
		assert.equal(await host.isCurrent(pending), false);
		assert.equal((await host.dispatcher.dispatch(pending)).status, "stale");
		assert.equal(
			(await host.dispatcher.retryDelivery(pending)).status,
			"stale",
		);
		if (change === "renew") {
			grant = new AbortController();
			assert.deepEqual(await handoff(), shared);
			withdrawn = false;
			assert.ok(await host.isCurrent(pending));
		}
		proposal = answer("Checked.");
		reopen();
		let event =
			stage === "submit"
				? await submit(pending, report)
				: await last(host.resume());
		if (change === "renew") {
			assert.deepEqual(event.pending, pending.calls);
			event = await submit(event, await host.dispatcher.dispatch(event));
			assert.deepEqual(turns.at(-1), [shared]);
		} else if (kind === "effect") {
			assert.equal(event.kind, "unresolved");
			assert.ok(await host.isCurrent(event));
			assert.deepEqual(event.request, {
				runId: "order",
				call: call("collect"),
			});
			assert.deepEqual(event.evidence, []);
			replacement = {
				...event.request,
				outcome: { kind: "effect", receipt: { recorded: true } },
			};
			reopen();
			event = await last(
				stage === "submit"
					? host.run({ ...event, kind: "retryReceipt" })
					: host.resume(),
			);
			assert.deepEqual(reads, [{ runId: "order", call: call("collect") }]);
			assert.deepEqual(turns.at(-1), [replacement]);
		} else assert.deepEqual(turns.at(-1), []);
		assert.equal(event.text, "Checked.");
		reopen();
		assert.equal((await last(host.resume())).kind, "saved");
		assert.equal(turns.length, 2);
		assert.deepEqual(ledger, [shared]);
	}
	try {
		let event = await last(
			host.run(start("order", host.dispatcher.discover())),
		);
		if (change) {
			const request = await last(source.run(start("source", [tool("record")])));
			reply = await last(
				source.run({ ...request, kind: "results", results: [original] }),
			);
			shared = await handoff();
			assert.ok(shared);
			const report = await host.dispatcher.dispatch(event);
			if (stage === "handoff" || stage === "submit") {
				await resumeHandoff(event, report);
				return;
			}
			proposal = calls(call("check", { name: "Iris" }));
			event = await submit(event, report);
			proposal = answer("Ready.");
			event = await submit(event, await host.dispatcher.dispatch(event));
			await changeAccess();
			assert.equal(await host.isCurrent(event), false);
			proposal = calls(first);
			reopen();
			event = await last(
				stage === "corrected"
					? host.run(correct(event, "amend"))
					: host.resume(),
			);
		}
		assert.deepEqual(event.calls, [first]);
		const initial = await host.dispatcher.dispatch(event);
		assert.equal(
			initial.status,
			stage === "stored" || stage === "accepted" ? "complete" : "missing",
		);
		assert.deepEqual(writes, ["Fern"]);
		proposal =
			next === "mixed" ? calls(repeated, independent) : calls(repeated);
		if (stage === "accepted") {
			await submit(event, initial, "accepted");
			reopen();
			event = await last(host.resume());
		} else {
			if (stage !== "live") {
				reopen();
				event = await last(host.resume());
				assert.deepEqual(event.pending, [first]);
				const recovered = await host.dispatcher.dispatch(event);
				assert.equal(recovered.status, available ? "complete" : "missing");
			}
			available = true;
			const delivered = await host.dispatcher.retryDelivery(event);
			assert.deepEqual(delivered.results, [ledger.at(-1)]);
			assert.deepEqual(
				(await host.dispatcher.retryDelivery(event)).results,
				delivered.results,
			);
			event = await submit(event, delivered);
		}
		assert.deepEqual(turns.at(-1), [ledger.at(-1)]);
		if (next) {
			assert.deepEqual(event.calls, [
				next === "mixed" ? independent : repeated,
			]);
			proposal = answer("Both recorded.");
			event = await submit(event, await host.dispatcher.dispatch(event));
			assert.equal(event.text, "Both recorded.");
		} else assert.match(event.text, /already confirmed/);
		reopen();
		assert.equal((await last(host.resume())).text, event.text);
		assert.deepEqual(
			writes,
			next ? ["Fern", next === "mixed" ? "Pine" : "Fern"] : ["Fern"],
		);
		if (stage === "corrected") {
			host = bind("new-order");
			proposal = calls(repeated);
			event = await last(
				host.run(start("new-order", host.dispatcher.discover())),
			);
			assert.deepEqual(event.calls, [repeated]);
			proposal = answer("Added again.");
			event = await submit(event, await host.dispatcher.dispatch(event));
			assert.equal(event.text, "Added again.");
			assert.deepEqual(writes, ["Fern", "Fern"]);
		}
	} finally {
		parent.close();
		child.close();
	}
}

const scenarios = [
	{ stage: "lost" },
	{ stage: "lost", change: "revoke" },
	{ stage: "lost", change: "correct" },
	{ stage: "live", change: "revoke" },
	{ stage: "late", change: "correct" },
	{ stage: "stored", change: "revoke" },
	{ stage: "accepted", change: "correct" },
	{ stage: "corrected", change: "revoke" },
	{ stage: "late", change: "revoke", next: "mixed" },
	{ stage: "lost", change: "correct", next: "independent" },
];
for (const kind of ["effect", "value"]) {
	for (const change of ["revoke", "correct", "renew"])
		scenarios.push({ kind, change, stage: "handoff" });
	scenarios.push({ kind, change: "revoke", stage: "submit" });
}
for (const placement of ["temporary", "recorded"]) {
	scenarios.push(
		{ placement, stage: "submit", change: "revoke", kind: "effect" },
		{ placement, stage: "accepted" },
		{ placement, stage: "late", next: "mixed" },
	);
}
for (const external of [false, true]) {
	for (const engine of [
		undefined,
		createEngine({ contextTokens: 8192, outputTokens: 512 }),
	]) {
		for (const scenario of scenarios) {
			const directory = mkdtempSync(join(tmpdir(), "worker recovery "));
			try {
				await exercise(directory, external, engine, scenario);
			} finally {
				rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
			}
		}
	}
}
