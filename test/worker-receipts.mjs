import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createEngine } from "@acuo/theseus/engine";
import { selectTools } from "@acuo/theseus/selection";
import { openSession } from "@acuo/theseus/sessions";

const last = async (events) => (await Array.fromAsync(events)).at(-1);
const tool = (name) => ({
	name,
	description: name,
	schema: { type: "object" },
});
const call = (name, args = {}) => ({ name, id: name, arguments: args });
const request = (runId, tools) => ({
	version: 1,
	runId,
	input: runId,
	instructions: "",
	kind: "start",
	tools,
});
const correction = (event, nextRunId) => ({
	...event,
	kind: "correct",
	nextRunId,
	input: nextRunId,
});
const calls = (name, args) => ({ kind: "calls", calls: [call(name, args)] });
const answer = (text) => ({ kind: "candidate", text });

async function exercise(directory, kind, change, journalOnly, status) {
	let parent = openSession({ directory });
	const child = openSession({ directory });
	const access = new AbortController();
	const original = {
		runId: "source",
		call: call("record"),
		outcome: { kind: "effect", receipt: { name: "Iris", note: "private" } },
	};
	const source = child.worker({
		assignmentId: "source",
		parent: { sessionId: parent.id, runId: "parent", call: call("collect") },
		verifyResult: (item) => isDeepStrictEqual(item, original),
		applies: () => true,
		async *model(turn) {
			yield turn.runId === "other"
				? answer("Updated.")
				: turn.results.length
					? answer("Recorded.")
					: calls("record");
		},
	});
	const ledger = [];
	let shared;
	let reply;
	let withdrawn = false;
	const proof = (request) =>
		ledger.find(
			(entry) =>
				entry.runId === request.runId &&
				isDeepStrictEqual(entry.call, request.call),
		);
	async function withdraw() {
		if (change === "correct") {
			await last(source.run(correction(reply, "other")));
			assert.equal(await source.isCurrent(reply), false);
		} else access.abort();
		withdrawn = true;
	}
	const handlers = ["collect", "check", "lookup", "append", "confirm"].map(
		(name) => ({
			tool: tool(name),
			async authorize(_, signal) {
				if (name === "append" && change === "approval") await withdraw();
				return signal;
			},
			async execute(request, context) {
				if (name === "collect") return shared;
				assert.ok(await context.current());
				const result = {
					...request,
					outcome:
						name === "append"
							? { kind: "effect", receipt: { line: 1 } }
							: name === "check" && status !== "value"
								? { kind: status, reason: "Unavailable" }
								: { kind: "value", value: "checked" },
				};
				ledger.push(result);
				return result;
			},
		}),
	);
	function open() {
		return parent.worker({
			assignmentId: "parent",
			engine: journalOnly
				? createEngine({ contextTokens: 8192, outputTokens: 512 })
				: undefined,
			applies({ call }, input) {
				const last = input.split("\n").at(-1);
				if (last === "receipt") return call.name === "append";
				if (last === "review")
					return call.name === (status === "value" ? "check" : "lookup");
				if (last === "lookup") return call.name === "check";
				return true;
			},
			verifyResult(item) {
				if (item.call.name === "collect")
					return (
						!access.signal.aborted &&
						isDeepStrictEqual(shared, item) &&
						source.isCurrent(reply)
					);
				return isDeepStrictEqual(proof(item), item);
			},
			recovery: { handlers: () => handlers, read: proof },
			async *model(turn, _, context) {
				const view = JSON.stringify([turn, context]);
				assert.doesNotMatch(view, /private/);
				if (withdrawn) assert.doesNotMatch(view, /Iris/);
				const [prior] = turn.evidence;
				if (turn.runId === "receipt") {
					assert.deepEqual(prior.call.arguments, {});
					assert.deepEqual(prior.outcome, {
						kind: "effect",
						receipt: { line: 1 },
					});
					yield turn.results.length
						? answer("Line verified.")
						: calls("confirm", prior.outcome.receipt);
				} else if (turn.runId === "review") {
					if (withdrawn) {
						assert.equal(prior, undefined);
						yield answer("Check the name again.");
					} else {
						assert.equal(prior.call.arguments.name, "Iris");
						yield turn.results.length
							? answer("Saved.")
							: calls("append", prior.call.arguments);
					}
				} else if (turn.runId === "lookup") {
					assert.equal(prior.outcome.kind, status);
					yield turn.results.length
						? answer("Checked.")
						: calls("lookup", prior.call.arguments);
				} else {
					const result = prior ?? turn.results[0];
					if (!result) yield calls("collect");
					else if (turn.results.at(-1)?.call.name === "check")
						yield answer("Checked.");
					else {
						const { outcome } = result;
						const name =
							outcome.kind === "effect" ? outcome.receipt.name : outcome.value;
						assert.equal(name, "Iris");
						yield calls("check", { name });
					}
				}
			},
		});
	}
	let host = open();
	function reopen() {
		const { id } = parent;
		parent.close();
		parent = openSession({ directory, id });
		host = open();
	}
	async function advance(event, pending = false) {
		assert.equal(event.kind, "calls");
		const report = await host.dispatcher.dispatch(event);
		assert.equal(report.status, "complete");
		if (pending) return event;
		return last(
			host.run({ ...event, kind: "results", results: report.results }),
		);
	}
	try {
		const waiting = await last(
			host.run(request("parent", host.dispatcher.discover())),
		);
		const event = await last(source.run(request("source", [tool("record")])));
		reply = await last(
			source.run({ ...event, kind: "results", results: [original] }),
		);
		shared = await source.handoff(
			parent,
			reply,
			kind === "effect" ? original : undefined,
			({ result }) => ({
				access: access.signal,
				outcome:
					kind === "effect"
						? { kind, receipt: { name: result.outcome.receipt.name } }
						: { kind, value: "Iris" },
			}),
		);
		assert.ok(shared);
		let step = await advance(waiting, journalOnly);
		if (journalOnly) {
			reopen();
			step = await last(host.run(correction(step, "inspect")));
		}
		step = await advance(step, journalOnly);
		if (status !== "value") {
			reopen();
			step = await last(host.run(correction(step, "lookup")));
			step = await advance(step, journalOnly);
		}
		if (change === "revoke" || change === "correct") {
			await withdraw();
			assert.equal(await host.isCurrent(step), false);
		}
		reopen();
		const reviewed = await last(host.run(correction(step, "review")));
		if (withdrawn) {
			assert.equal(reviewed.text, "Check the name again.");
		} else if (change === "approval") {
			assert.equal(reviewed.kind, "calls");
			assert.equal((await host.dispatcher.dispatch(reviewed)).status, "stale");
			assert.equal(await host.isCurrent(reviewed), false);
		} else {
			const written = await advance(reviewed, journalOnly);
			await withdraw();
			assert.equal(await host.isCurrent(written), false);
			if (journalOnly)
				assert.equal(
					(await host.dispatcher.retryDelivery(written)).status,
					"stale",
				);
			else assert.equal(await host.retryDelivery(written.runId), undefined);
			reopen();
			const receipt = await last(host.run(correction(written, "receipt")));
			assert.deepEqual(receipt.calls, [call("confirm", { line: 1 })]);
			const confirmed = await advance(receipt);
			assert.equal(confirmed.text, "Line verified.");
			reopen();
			assert.equal((await last(host.resume())).text, confirmed.text);
		}
		assert.equal(
			ledger.filter((entry) => entry.call.name === "append").length,
			change === "receipt" ? 1 : 0,
		);
		assert.deepEqual(
			child.requests.load("source").previous[0]?.results[0] ??
				child.requests.load("source").current.results[0],
			original,
		);
	} finally {
		parent.close();
		child.close();
	}
}

async function selected(directory) {
	const session = openSession({ directory });
	const access = new AbortController();
	const result = {
		runId: "earlier",
		call: call("lookup"),
		outcome: { kind: "value", value: "Iris" },
	};
	const lookup = tool("lookup");
	const adapters = selectTools(
		{
			store: session.store,
			verifyResult: (item) => isDeepStrictEqual(item, result),
			async *model(turn) {
				yield turn.results.length
					? calls("append", { name: turn.results[0].outcome.value })
					: calls("lookup");
			},
		},
		() => ({
			kind: "reads",
			reads: [lookup],
			previous: [{ tool: lookup, result }],
			current: () => access.signal,
			answer: assert.fail,
		}),
	);
	const worker = session.worker({
		...adapters,
		assignmentId: "selected",
		applies: () => true,
	});
	try {
		const event = await last(
			worker.run(request("selected", [lookup, tool("append")])),
		);
		assert.deepEqual(event.calls, [call("append", { name: "Iris" })]);
		assert.equal(await worker.isCurrent(event), true);
		access.abort();
		assert.equal(await worker.isCurrent(event), false);
	} finally {
		session.close();
	}
}

const directory = mkdtempSync(join(tmpdir(), "selected result "));
try {
	await selected(directory);
} finally {
	rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
}

for (const kind of ["effect", "value"]) {
	for (const journalOnly of [false, true]) {
		for (const change of ["revoke", "correct", "approval", "receipt"]) {
			for (const status of ["value", "failed", "denied"]) {
				const directory = mkdtempSync(join(tmpdir(), "worker receipt "));
				try {
					await exercise(directory, kind, change, journalOnly, status);
				} finally {
					rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
				}
			}
		}
	}
}
