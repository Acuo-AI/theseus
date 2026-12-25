import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { createDshEngine } from "@acuo/theseus/dsh";
import { loadHost, runHost } from "@acuo/theseus/host";
import { createHost } from "./orders.mjs";

const read = {
	kind: "start",
	runId: "one",
	input: "When does order 218 ship?",
};
const hold = { ...read, input: "Hold order 218." };
const permit = () => true;
const open = (options) => loadHost("./orders.mjs", options);

async function exercise(factory, request, decision) {
	const approvals = [];
	const events = [];
	const host = await factory({
		approve(proposal, signal) {
			assert.equal(signal.aborted, false);
			approvals.push(proposal);
			if (decision === "revoke") host.orders.grant.abort();
			return decision !== "decline";
		},
	});
	if (decision === "denied") host.orders.grant.abort();
	if (decision === "reserve") {
		const { commit } = host.journal;
		host.journal.commit = (next, previous) => {
			if (next.entries[0].kind === "started") host.orders.grant.abort();
			return commit(next, previous);
		};
	}
	if (decision === "after write") {
		const { execute } = host.orders;
		host.orders.execute = (request, signal) => {
			const reply = execute(request, signal);
			host.orders.grant.abort();
			return reply;
		};
	}
	const result = await runHost(host, request, {
		onEvent(event) {
			events.push(event);
		},
	});
	const state = await host.store.load(request.runId);
	assert.equal(getEventListeners(host.orders.grant.signal, "abort").length, 0);
	assert.equal(state.input, request.input);
	assert.equal(state.status, "answered");
	assert.deepEqual(events.at(-1), result);
	assert.equal(state.candidate, result.text);
	assert.deepEqual(
		events.map((event) => event.kind),
		["started", "progress", "calls", "accepted", "candidate"],
	);
	assert.deepEqual(state.results, events[3].results);
	assert.equal(state.results.length, 1);
	assert.deepEqual(host.orders.read(state.results[0]), state.results[0]);
	if (decision === "reserve" || decision === "after write")
		assert.equal(host.orders.grant.signal.aborted, true);
	assert.deepEqual(
		events[2].calls,
		state.results.map((entry) => entry.call),
	);
	assert.deepEqual(state.results[0].call.arguments, { order: 218 });
	const { attempts, changes } = host.orders;
	return { approvals, state, events, attempts, changes };
}

for (const decision of [
	"read",
	"allow",
	"decline",
	"revoke",
	"reserve",
	"after write",
	"denied",
]) {
	const request = decision === "read" ? read : hold;
	const local = await exercise(createHost, request, decision);
	const loaded = await exercise(open, request, decision);
	assert.deepEqual(loaded, local);
	const { approvals, state, attempts, changes } = local;
	const [{ outcome, call }] = state.results;
	const allowed = decision === "allow" || decision === "after write";
	assert.equal(attempts, Number(allowed));
	assert.equal(changes, Number(allowed));
	if (decision === "read") {
		assert.equal(call.name, "shippingDate");
		assert.deepEqual(outcome, { kind: "value", value: "May 12" });
		assert.equal(state.candidate, "Order 218 ships on May 12.");
		assert.deepEqual(approvals, []);
	} else {
		assert.equal(call.name, "hold");
		assert.deepEqual(
			approvals,
			decision === "denied" ? [] : [{ runId: "one", call }],
		);
		assert.equal(outcome.kind, allowed ? "effect" : "denied");
		assert.equal(
			state.candidate,
			allowed ? "Order 218 is on hold." : "I couldn't put order 218 on hold.",
		);
	}
}

for (const when of ["before approval", "during approval", "after approval"]) {
	let denied = when === "before approval";
	let approvals = 0;
	const host = createHost({
		holdAccess: (request) =>
			denied && request?.call.arguments.order === 218 ? "denied" : "ask",
		approve() {
			approvals++;
			if (when === "during approval") denied = true;
			return true;
		},
	});
	const { commit } = host.journal;
	host.journal.commit = (next, previous) => {
		if (when === "after approval" && next.entries[0].kind === "started")
			denied = true;
		return commit(next, previous);
	};
	const result = await runHost(host, hold);
	assert.equal(result.kind, "candidate");
	assert.equal(approvals, Number(when !== "before approval"));
	assert.equal(host.orders.attempts, 0);
	assert.equal(host.orders.changes, 0);
	assert.equal(host.store.load(hold.runId).results[0].outcome.kind, "denied");
}

async function restart(factory, orders, model) {
	const { runId, revision } = orders.store.load(hold.runId);
	const pause = await runHost(await factory({ approve: permit, orders }), {
		kind: "suspend",
		runId,
		revision,
	});
	assert.equal(pause.kind, "suspended");
	return runHost(await factory({ approve: permit, orders, model }), {
		kind: "resume",
		runId,
		revision: pause.revision,
	});
}

for (const factory of [createHost, open]) {
	for (const reason of ["needs_approval", "missing", "unexpected"]) {
		const host = await factory({
			approve: () => (reason === "needs_approval" ? undefined : true),
		});
		const { orders } = host;
		const execute = orders.execute;
		if (reason !== "needs_approval") {
			orders.execute = (...args) => {
				const reply = execute(...args);
				if (reason === "unexpected") {
					reply.outcome.receipt.order = 901;
					return reply;
				}
			};
		}
		const pending = await runHost(host, hold);
		assert.equal(pending.kind, "pending");
		assert.equal(pending.report.status, reason);
		const saved = orders.store.load(hold.runId);
		assert.equal(saved.status, "waiting");
		assert.deepEqual(saved.pending, pending.event.calls);
		assert.deepEqual(saved.results, []);
		assert.equal(orders.attempts, Number(reason !== "needs_approval"));
		orders.execute = execute;
		assert.equal(
			(await restart(factory, orders)).text,
			"Order 218 is on hold.",
		);
		assert.equal(orders.attempts, 1);
		assert.equal(orders.changes, 1);
	}
}

for (const factory of [createHost, open]) {
	const host = await factory({
		approve: () => undefined,
		async *model() {
			yield {
				kind: "calls",
				calls: [
					{ id: "first", name: "shippingDate", arguments: { order: 218 } },
					{ id: "second", name: "hold", arguments: { order: 218 } },
				],
			};
		},
	});
	const invoked = [];
	const execute = host.orders.execute;
	host.orders.execute = (request, signal) => {
		invoked.push(request.call.id);
		return execute(request, signal);
	};
	const pending = await runHost(host, hold);
	assert.equal(pending.report.status, "needs_approval");
	assert.deepEqual(invoked, ["first"]);
	const first = host.orders.read({
		runId: hold.runId,
		call: pending.event.calls[0],
	});
	assert.deepEqual(pending.report.results, [first]);
	assert.deepEqual(host.store.load(hold.runId).results, []);
	const answer = await restart(
		factory,
		host.orders,
		async function* ({ results }) {
			yield {
				kind: "candidate",
				text: results.map((r) => r.call.id).join(", "),
			};
		},
	);
	assert.equal(answer.text, "first, second");
	assert.deepEqual(invoked, ["first", "second"]);
	const saved = host.store.load(hold.runId);
	assert.equal(saved.status, "answered");
	assert.deepEqual(saved.results[0], first);
	assert.equal(saved.results[1].outcome.kind, "effect");
	assert.equal(host.orders.changes, 1);
}

for (const issue of ["incomplete", "arguments", "run", "receipt"]) {
	const host = createHost({ approve: permit });
	const { dispatch } = host.dispatcher;
	host.dispatcher.dispatch = async (...args) => {
		const report = await dispatch(...args);
		const [result] = report.results;
		if (issue === "incomplete") report.results = [];
		if (issue === "arguments") result.call.arguments.order = 912;
		if (issue === "run") result.runId = "other";
		if (issue === "receipt") result.outcome.receipt.order = 912;
		return report;
	};
	const work = runHost(host, hold);
	if (issue === "receipt") await assert.rejects(work, /verify/);
	else assert.equal((await work).report.status, "unexpected");
	const saved = host.store.load(hold.runId);
	assert.equal(saved.status, "waiting");
	assert.equal(saved.results.length, 0);
	assert.equal(host.orders.changes, 1);
}

async function stopDuring(factory, step) {
	const active = Promise.withResolvers();
	const stop = new AbortController();
	let closed = 0;
	let stopped = false;
	async function wait(signal) {
		active.resolve();
		await new Promise((resolve) =>
			signal.addEventListener("abort", resolve, { once: true }),
		);
		stopped = true;
	}
	const host = await factory({
		approve:
			step === "authorize"
				? async (_, signal) => {
						await wait(signal);
						return true;
					}
				: permit,
		model:
			step === "model"
				? async function* (_, signal) {
						await wait(signal);
						yield { kind: "candidate", text: "Late" };
					}
				: undefined,
	});
	if (step === "execute" || step === "after write") {
		const execute = host.orders.execute;
		host.orders.execute = async (request, signal) => {
			const result =
				step === "after write" ? execute(request, signal) : undefined;
			await wait(signal);
			return result;
		};
	}
	const { close } = host;
	host.close = () => {
		closed++;
		return close?.();
	};
	const events = [];
	const work = runHost(host, hold, {
		signal: stop.signal,
		onEvent(event) {
			events.push(event.kind);
		},
	});
	await active.promise;
	stop.abort();
	assert.equal((await work).kind, "cancelled");
	assert.equal(events.at(-1), "cancelled");
	assert.ok(!events.includes("candidate"));
	assert.ok(stopped);
	assert.equal(closed, 1);
	assert.equal(getEventListeners(host.orders.grant.signal, "abort").length, 0);
	assert.equal(host.store.load(hold.runId).status, "cancelled");
	assert.equal(host.orders.changes, Number(step === "after write"));
	if (step === "after write")
		assert.equal(host.journal.load(hold.runId, 0).entries[0].kind, "stored");
}

async function stopAtProgress(factory, timing) {
	const stop = new AbortController();
	const events = [];
	let delayed = false;
	let modelSignal;
	let abortedAtExit;
	const host = await factory({
		approve: permit,
		async *model(_, signal) {
			modelSignal = signal;
			try {
				if (timing === "before progress") stop.abort();
				yield { kind: "progress", text: "Looking up the order." };
				yield { kind: "candidate", text: "Late" };
			} finally {
				abortedAtExit = signal.aborted;
			}
		},
	});
	const { load } = host.store;
	host.store.load = async (runId) => {
		if (stop.signal.aborted && !delayed) {
			delayed = true;
			await setImmediate();
		}
		return load(runId);
	};
	const result = await runHost(host, read, {
		signal: stop.signal,
		onEvent(event) {
			events.push(event.kind);
			if (event.kind === "progress") stop.abort();
		},
	});
	assert.ok(delayed);
	assert.equal(result.kind, "cancelled");
	assert.equal((await host.store.load(read.runId)).status, "cancelled");
	assert.equal(abortedAtExit, true, timing);
	assert.equal(modelSignal.aborted, true, timing);
	assert.deepEqual(
		events,
		timing === "before progress"
			? ["started", "cancelled"]
			: ["started", "progress", "cancelled"],
	);
	assert.equal(getEventListeners(stop.signal, "abort").length, 0);
}

async function cancelBeforeAcknowledgement(factory, timing) {
	const stop = new AbortController();
	const cancelled = Promise.withResolvers();
	const events = [];
	let modelSignal;
	let abortedAtExit;
	let acknowledged = false;
	let staleWrite = false;
	const host = await factory({
		approve: permit,
		async *model(_, signal) {
			modelSignal = signal;
			try {
				if (timing !== "saving answer") stop.abort();
				if (timing === "progress") yield { kind: "progress", text: "Late" };
				yield { kind: "candidate", text: "Late" };
			} finally {
				abortedAtExit = signal.aborted;
			}
		},
	});
	const { commit } = host.store;
	host.store.commit = async (next, previous) => {
		if (timing === "saving answer" && next.status === "answered") {
			stop.abort();
			await cancelled.promise;
		}
		const saved = commit(next, previous);
		if (next.status === "answered" && !saved) staleWrite = true;
		if (next.status === "cancelled" && saved) {
			cancelled.resolve();
			await setImmediate();
			acknowledged = true;
		}
		return saved;
	};
	const result = await runHost(host, read, {
		signal: stop.signal,
		onEvent(event) {
			events.push(event.kind);
		},
	});
	assert.equal(result.kind, "cancelled");
	assert.equal(host.store.load(read.runId).status, "cancelled");
	assert.deepEqual(events, ["started", "cancelled"]);
	assert.equal(acknowledged, true);
	assert.equal(staleWrite, timing === "saving answer");
	assert.equal(abortedAtExit, true, timing);
	assert.equal(modelSignal.aborted, true, timing);
}

async function finishBeforeStop(factory, delay, output) {
	const stop = new AbortController();
	const events = [];
	const activity = [];
	const host = await factory({
		approve: permit,
		async *model() {
			stop.abort();
			if (output === "candidate") yield { kind: "candidate", text: "Saved" };
			else
				yield {
					kind: "calls",
					calls: [{ id: "one", name: "hold", arguments: { order: 218 } }],
				};
		},
	});
	const { load, commit } = host.store;
	const { close } = host;
	let delayed = false;
	host.store.load = async (runId) => {
		if (delay === "read" && stop.signal.aborted && !delayed) {
			delayed = true;
			await setImmediate();
		}
		activity.push("read");
		return load(runId);
	};
	host.store.commit = async (next, previous) => {
		if (delay === "write" && next.status === "cancelled" && !delayed) {
			delayed = true;
			await setImmediate();
		}
		activity.push("write");
		return commit(next, previous);
	};
	host.close = () => {
		activity.push("close");
		return close();
	};
	const result = await runHost(host, hold, {
		signal: stop.signal,
		onEvent(event) {
			events.push(event.kind);
		},
	});
	await setImmediate();
	assert.ok(delayed);
	assert.equal(activity.at(-1), "close", delay);
	assert.equal(host.orders.attempts, 0);
	const saved = load(hold.runId);
	if (output === "candidate") {
		assert.equal(result.kind, "candidate");
		assert.equal(result.text, "Saved");
		assert.equal(saved.candidate, "Saved");
		assert.deepEqual(events, ["started", "candidate"]);
	} else {
		assert.equal(result.kind, "cancelled");
		assert.equal(saved.status, "cancelled");
		assert.deepEqual(events, ["started", "calls", "cancelled"]);
	}
}

for (const factory of [createHost, open]) {
	for (const step of ["model", "authorize", "execute", "after write"])
		await stopDuring(factory, step);
	for (const timing of ["before progress", "during progress"])
		await stopAtProgress(factory, timing);
	for (const timing of ["progress", "candidate", "saving answer"])
		await cancelBeforeAcknowledgement(factory, timing);
	for (const delay of ["read", "write"])
		for (const output of ["candidate", "calls"])
			await finishBeforeStop(factory, delay, output);
}

for (const engine of [
	undefined,
	createDshEngine({ contextTokens: 8192, outputTokens: 1024 }),
]) {
	const host = createHost({
		approve: permit,
		engine,
		async *model(turn) {
			assert.equal(turn.instructions, "Keep the date.");
			yield { kind: "candidate", text: "A different model." };
		},
	});
	const reply = await runHost(host, {
		...read,
		instructions: "Keep the date.",
	});
	assert.equal(reply.text, "A different model.");
}

for (const fails of [true, false]) {
	let closed = 0;
	const host = createHost({ approve: permit });
	const { close } = host;
	host.close = async () => {
		closed++;
		await close?.();
	};
	const work = runHost(host, read, {
		onEvent(event) {
			if (fails) throw new Error("Observer interrupted");
			if (event.kind === "calls") event.calls[0].arguments.order = 1;
		},
	});
	if (fails) await assert.rejects(work, /Observer interrupted/);
	else assert.equal((await work).text, "Order 218 ships on May 12.");
	assert.equal(closed, 1);
}

{
	const broken = createHost({ approve: permit });
	broken.harness.run = () => undefined;
	await assert.rejects(runHost(broken, read), /harness.run/);
	const missing = createHost({ approve: permit });
	missing.dispatcher.dispatch = () => undefined;
	await assert.rejects(runHost(missing, read), /dispatcher.dispatch/);
	assert.equal(missing.store.load(read.runId).status, "waiting");
}

const directory = mkdtempSync("orders test ");
try {
	const options = { cwd: directory, approve: permit };
	const marker = join(directory, "loaded");
	writeFileSync(
		join(directory, "orders.mjs"),
		'import { writeFileSync } from "node:fs"; writeFileSync("loaded", "yes")',
	);
	execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			'import "@acuo/theseus"; import "@acuo/theseus/host";',
		],
		{ cwd: directory },
	);
	assert.equal(existsSync(marker), false);
	copyFileSync("orders.mjs", join(directory, "file # %.mjs"));
	const loaded = await loadHost("./file # %.mjs", options);
	assert.equal(
		(await runHost(loaded, read)).text,
		"Order 218 ships on May 12.",
	);
	await assert.rejects(loadHost("./missing.mjs", options), /path/i);
	writeFileSync(join(directory, "empty.mjs"), "export const other = 1;");
	await assert.rejects(loadHost("./empty.mjs", options), /createHost/);
	writeFileSync(
		join(directory, "invalid.mjs"),
		'import { writeFileSync } from "node:fs"; export async function createHost() { return { close() { writeFileSync(new URL("closed", import.meta.url), "yes"); } }; }',
	);
	await assert.rejects(
		loadHost("./invalid.mjs", options),
		/harness.*dispatcher/,
	);
	assert.ok(existsSync(join(directory, "closed")));
	writeFileSync(
		join(directory, "throws.mjs"),
		'export function createHost() { throw new Error("private"); }',
	);
	await assert.rejects(
		loadHost("./throws.mjs", options),
		(error) =>
			!String(error).includes("private") && /createHost/.test(error.message),
	);
} finally {
	rmSync(directory, { recursive: true, force: true });
}
