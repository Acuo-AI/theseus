import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { protocolVersion as version } from "@acuo/theseus";
import { createAssignment } from "@acuo/theseus/assignments";
import { createEngine } from "@acuo/theseus/engine";
import { selectTools } from "@acuo/theseus/selection";
import { load, save } from "./recovery-host.mjs";

const guide = {
	version,
	runId: "beginners",
	kind: "start",
	input: "Write a 200-word hiking guide for beginners.",
	instructions: "Use verified trail facts.",
	tools: [{ name: "trail", description: "Check the trail", schema: {} }],
};
const correction = "Write it for experienced hikers instead.";
const extra = "Also write a guide for experienced hikers.";
const fact = {
	runId: guide.runId,
	call: { id: "map", name: "trail", arguments: {} },
	outcome: { kind: "value", value: "The ridge trail is 7 km." },
};
const draft = "The beginners' guide";
const answer = "The experienced hikers' guide";
const makeEngine = () =>
	createEngine({ contextTokens: 8192, outputTokens: 1024 });
const position = ({ runId, revision }) => ({ version, runId, revision });
const send = async (owner, command) =>
	(await Array.fromAsync(owner.run(command))).at(-1);
const replace = (state, input = correction) => ({
	...position(state),
	kind: "correct",
	input,
	nextRunId: "replacement",
});

function records(key) {
	const data = new Map();
	return {
		load: (...args) => structuredClone(data.get(JSON.stringify(args))),
		commit(next, previous) {
			const id = JSON.stringify(key(next));
			if ((data.get(id)?.revision ?? 0) !== previous) return false;
			data.set(id, structuredClone(next));
			return true;
		},
	};
}
const assignments = () => records((s) => [s.assignmentId]);

async function competingCommits() {
	const store = assignments();
	const commit = store.commit;
	const ready = Promise.withResolvers();
	const release = Promise.withResolvers();
	const answers = [];
	store.commit = async (next, previous) => {
		if (next.current.candidate === draft) {
			ready.resolve();
			await release.promise;
		}
		const won = commit(next, previous);
		if (won && next.current.candidate) answers.push(next.current.candidate);
		return won;
	};
	const options = {
		assignmentId: "hike",
		store,
		verifyResult: () => false,
		applies: () => false,
		async *model(turn) {
			yield {
				kind: "candidate",
				text: turn.runId === guide.runId ? draft : answer,
			};
		},
	};
	const first = send(createAssignment(options), guide);
	await ready.promise;
	const owner = createAssignment(options);
	const command = replace(store.load("hike").current);
	const corrected = await send(owner, command);
	assert.equal(corrected.text, answer);
	release.resolve();
	assert.equal((await first).kind, "superseded");
	assert.equal((await send(owner, command)).kind, "superseded");
	assert.deepEqual(answers, [answer]);
	assert.equal(await owner.isCurrent(corrected), true);
	await assert.rejects(
		send(owner, { ...replace(corrected), nextRunId: guide.runId }),
	);
	await assert.rejects(
		send(owner, { ...replace(corrected), assignmentId: "other" }),
	);
}

async function evidenceFilter(source) {
	const store = assignments();
	const journal = records((s) => [s.runId, s.offset]);
	const irrelevant = { ...fact, call: { ...fact.call, id: "gear" } };
	const expired = { ...fact, call: { ...fact.call, id: "forecast" } };
	const results = [irrelevant, expired, fact];
	const verified = [];
	const handler = {
		tool: guide.tools[0],
		authorize: (_, signal) => signal,
		execute: ({ call }) => results.find((r) => r.call.id === call.id),
	};
	const options = {
		store,
		assignmentId: "hike",
		recovery: { journal, handlers: () => [handler], read: () => undefined },
		verifyResult(result) {
			if (!store.load("hike").previous.length) return true;
			verified.push(result.call.id);
			return result.call.id === "map";
		},
		applies: ({ call }) => call.id !== "gear",
		async *model(turn) {
			if (turn.runId === guide.runId) {
				yield { kind: "calls", calls: results.map((r) => r.call) };
				return;
			}
			assert.deepEqual(turn.evidence, [fact]);
			yield { kind: "candidate", text: answer };
		},
	};
	const owner = createAssignment(options);
	const initial = await send(owner, guide);
	if (source === "journal") {
		const report = await owner.dispatcher.dispatch(initial);
		assert.equal(report.status, "complete");
		const saved = journal.load(guide.runId, 0);
		assert.equal((await send(owner, replace(initial))).text, answer);
		assert.deepEqual(verified, Array(3).fill(["forecast", "map"]).flat());
		assert.deepEqual(journal.load(guide.runId, 0), saved);
		return;
	}
	const original = owner.run({
		...position(initial),
		kind: "results",
		results,
	});
	const accepted = (await original.next()).value;
	assert.equal(accepted.kind, "accepted");
	const corrected = await send(owner, replace(accepted));
	assert.equal(corrected.text, answer);
	assert.equal((await original.next()).value.kind, "superseded");
	assert.deepEqual(store.load("hike").previous[0].results, results);
	assert.deepEqual(verified, Array(3).fill(["forecast", "map"]).flat());
}

async function race(first, engine) {
	const store = assignments();
	const current = () => store.load("hike").current;
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	const replacement = Promise.withResolvers();
	const finish = Promise.withResolvers();
	const requests = [];
	const options = {
		assignmentId: "hike",
		store,
		engine,
		verifyResult: (result) => isDeepStrictEqual(result, fact),
		applies: ({ call }) => call.id === "map",
		async *model(turn, _, context) {
			requests.push(turn.runId);
			if (turn.runId === guide.runId) {
				if (!turn.results.length) {
					yield { kind: "calls", calls: [fact.call] };
					return;
				}
				entered.resolve();
				await release.promise;
				yield { kind: "candidate", text: draft };
				return;
			}
			assert.equal(turn.runId, "replacement");
			assert.ok(turn.input.endsWith(correction));
			assert.match(turn.input, /200-word hiking guide/);
			assert.equal(turn.instructions, guide.instructions);
			assert.deepEqual(turn.results, []);
			assert.deepEqual(turn.evidence, [fact]);
			if (context) {
				const messages = JSON.stringify(context.messages);
				assert.ok(messages.includes(correction));
				assert.ok(messages.includes(fact.outcome.value));
				assert.ok(!messages.includes(draft));
			}
			replacement.resolve();
			await finish.promise;
			yield { kind: "candidate", text: answer };
		},
	};
	const original = createAssignment(options);
	const worker = createAssignment(options);
	const calls = await send(original, guide);
	assert.equal(calls.kind, "calls");
	const results = { ...position(calls), kind: "results", results: [fact] };
	await assert.rejects(
		send(original, { ...results, results: [{ ...fact, runId: "elsewhere" }] }),
	);
	const late = send(original, results);
	await entered.promise;
	const before = current();
	assert.ok(!engine || before.checkpoint);
	const second = send(worker, replace(before));
	await replacement.promise;
	assert.equal(current().runId, "replacement");
	assert.equal(current().checkpoint, undefined);
	assert.deepEqual(store.load("hike").previous, [before]);
	assert.equal(await worker.isCurrent(calls), false);
	const completeOld = async () => {
		release.resolve();
		assert.equal((await late).kind, "superseded");
		assert.equal((await send(worker, results)).kind, "superseded");
		assert.equal((await worker.retryDelivery(guide.runId)).kind, "superseded");
	};
	const completeNew = async () => {
		finish.resolve();
		const result = await second;
		assert.equal(result.kind, "candidate");
		assert.equal(result.text, answer);
		assert.equal(await worker.isCurrent(result), true);
		assert.equal(
			await worker.isCurrent({ ...result, assignmentId: "other" }),
			false,
		);
		assert.equal(await worker.isCurrent({ ...result, text: draft }), false);
	};
	if (first === "original") {
		await completeOld();
		assert.equal(current().candidate, undefined);
		await completeNew();
	} else {
		await completeNew();
		const saved = current();
		await completeOld();
		assert.deepEqual(current(), saved);
	}
	await assert.rejects(
		send(worker, { ...position(current()), kind: "cancel", revision: 1 }),
	);
	await assert.rejects(
		send(worker, { ...position(current()), kind: "results", results: [fact] }),
	);
	const retry = await worker.retryDelivery("replacement");
	assert.equal(retry.kind, "saved");
	assert.equal(retry.text, answer);
	assert.equal(current().candidate, answer);
	assert.deepEqual(requests, [guide.runId, guide.runId, "replacement"]);
	console.log(
		first,
		"first,",
		engine ? "Theseus" : "direct",
		"one current answer",
	);
}

async function independent(cancel) {
	const store = assignments();
	const paused = Promise.withResolvers();
	const resume = Promise.withResolvers();
	const options = {
		store,
		verifyResult: (result) => isDeepStrictEqual(result, fact),
		applies: () => true,
		async *model(turn) {
			if (turn.runId === guide.runId) {
				if (!turn.results.length) {
					yield { kind: "calls", calls: [fact.call] };
					return;
				}
				paused.resolve();
				await resume.promise;
				yield { kind: "candidate", text: draft };
				return;
			}
			assert.equal(turn.input, extra);
			assert.deepEqual(turn.evidence, []);
			yield { kind: "candidate", text: answer };
		},
	};
	const one = createAssignment({ ...options, assignmentId: "one" });
	const two = createAssignment({ ...options, assignmentId: "two" });
	const calls = await send(one, guide);
	const pending = send(one, {
		...position(calls),
		kind: "results",
		results: [fact],
	});
	await paused.promise;
	const before = store.load("one");
	const other = await send(two, { ...guide, runId: "separate", input: extra });
	assert.equal(other.text, answer);
	assert.deepEqual(store.load("one"), before);
	assert.equal(await one.isCurrent(other), false);
	await assert.rejects(one.retryDelivery(other.runId));
	const saved = store.load("two");
	if (cancel) await send(one, { ...position(before.current), kind: "cancel" });
	resume.resolve();
	await pending;
	assert.deepEqual(store.load("one").current.results, [fact]);
	assert.equal(store.load("one").current.candidate, cancel ? undefined : draft);
	assert.equal((await two.retryDelivery(other.runId)).text, answer);
	assert.deepEqual(store.load("two"), saved);
}

const notebook = {
	version,
	runId: "notes",
	kind: "start",
	input: "Append Iris and Moss and confirm both.",
	instructions: "",
	tools: [
		{
			name: "append",
			description: "Append a line",
			schema: { type: "object" },
		},
	],
};
const lines = ["Iris", "Moss"].map((text, index) => ({
	id: String(index + 1),
	name: "append",
	arguments: { text },
}));
const lineNumbers = "Give me the line number for each instead.";

async function notebookRace(stage) {
	const store = assignments();
	const journal = records((s) => [s.runId, s.offset]);
	const current = () => store.load("book").current;
	const service = [];
	const receipts = [];
	const attempts = [];
	const grants = [];
	const start = Promise.withResolvers();
	const proceed = Promise.withResolvers();
	const pendingGrant = stage === "grant";
	const changedCall = { ...lines[0], arguments: { text: "Fern" } };
	const handler = {
		tool: notebook.tools[0],
		async authorize(request) {
			grants.push(request);
			if (pendingGrant && request.runId === "notes") {
				start.resolve();
				await proceed.promise;
			}
			return new AbortController().signal;
		},
		async execute(request) {
			attempts.push(request.call);
			const line = service.push(request.call.arguments.text);
			const result = {
				...request,
				outcome: { kind: "effect", receipt: { line } },
			};
			if (line === 2) {
				start.resolve();
				await proceed.promise;
				if (stage === "missing" || stage === "read") return;
			}
			receipts.push(result);
			return result;
		},
	};
	let models = 0;
	const options = {
		assignmentId: "book",
		store,
		engine: makeEngine(),
		verifyResult: (r) => receipts.some((item) => isDeepStrictEqual(item, r)),
		applies: () => true,
		recovery: {
			journal,
			handlers: () => [handler],
			async read(request) {
				if (stage === "overlap") {
					proceed.resolve();
					await running;
				}
				return receipts.find(
					(r) =>
						r.runId === request.runId &&
						isDeepStrictEqual(r.call, request.call),
				);
			},
		},
		async *model(turn) {
			models++;
			if (turn.runId === "notes") {
				yield { kind: "calls", calls: lines };
				return;
			}
			if (pendingGrant) {
				assert.deepEqual(turn.evidence, []);
				yield { kind: "calls", calls: [changedCall] };
				return;
			}
			assert.ok(turn.input.endsWith(lineNumbers));
			assert.deepEqual(turn.evidence, receipts);
			assert.equal(turn.evidence.length, 2);
			yield {
				kind: "candidate",
				text: turn.evidence
					.map(
						(r) => `${r.call.arguments.text} on line ${r.outcome.receipt.line}`,
					)
					.join(", "),
			};
		},
	};
	const original = createAssignment(options);
	const calls = await send(original, notebook);
	const running = original.dispatcher.dispatch(calls);
	await start.promise;
	if (stage === "expired") {
		proceed.resolve();
		assert.equal((await running).status, "complete");
		const owner = createAssignment({
			...options,
			verifyResult: (r) => r.call.id === lines[0].id && options.verifyResult(r),
		});
		const paused = await send(owner, replace(current(), lineNumbers));
		assert.equal(paused.kind, "unresolved");
		assert.deepEqual(paused.request, { runId: "notes", call: lines[1] });
		assert.deepEqual(paused.evidence, [receipts[0]]);
		assert.equal(models, 1);
		assert.deepEqual(attempts, lines);
		assert.deepEqual(
			journal.load("notes", 0).entries.map((e) => e.result),
			receipts,
		);
		return;
	}
	const next = createAssignment(options);
	const correction = replace(
		current(),
		pendingGrant ? "Append Fern instead." : lineNumbers,
	);
	const result = await send(next, correction);
	if (stage === "overlap") {
		assert.equal(result.kind, "candidate");
		assert.equal(result.text, "Iris on line 1, Moss on line 2");
		assert.equal((await running).status, "stale");
		assert.deepEqual(attempts, lines);
		assert.deepEqual(service, ["Iris", "Moss"]);
		assert.equal(journal.load("notes", 0).userRetries, 0);
		return;
	}
	if (pendingGrant) {
		assert.equal(result.kind, "calls");
		assert.equal((await next.dispatcher.dispatch(result)).status, "complete");
		proceed.resolve();
		assert.equal((await running).status, "stale");
		assert.deepEqual(
			grants.map((r) => r.runId),
			["notes", "replacement"],
		);
		assert.deepEqual(attempts, [changedCall]);
		assert.deepEqual(service, ["Fern"]);
		return;
	}
	assert.equal(result.kind, "unresolved");
	assert.deepEqual(result.request, { runId: "notes", call: lines[1] });
	assert.deepEqual(result.evidence, [receipts[0]]);
	assert.equal(current().status, "suspended");
	assert.equal(current().candidate, undefined);
	assert.equal(models, 1);
	if (stage === "retry") {
		const stillWaiting = await send(next, {
			...position(result),
			kind: "retryReceipt",
			request: result.request,
		});
		assert.deepEqual(stillWaiting.request, result.request);
		assert.equal(journal.load("notes", 0).userRetries, 1);
	}
	proceed.resolve();
	assert.equal((await running).status, "stale");
	assert.equal((await original.dispatcher.dispatch(calls)).status, "stale");
	if (stage === "read") {
		const misdirected = createAssignment({
			...options,
			recovery: { ...options.recovery, read: () => receipts[0] },
		});
		await assert.rejects(
			send(misdirected, { ...position(current()), kind: "resume" }),
			/verify/,
		);
		assert.equal(models, 1);
		assert.equal(current().candidate, undefined);
		await send(next, { ...position(current()), kind: "suspend" });
		receipts.push({
			runId: "notes",
			call: lines[1],
			outcome: {
				kind: "effect",
				receipt: { line: service.indexOf("Moss") + 1 },
			},
		});
	}
	const resumed = createAssignment(options);
	const final = await send(resumed, { ...position(current()), kind: "resume" });
	if (stage === "missing") {
		assert.equal(final.kind, "unresolved");
		assert.deepEqual(final.evidence, [receipts[0]]);
		assert.deepEqual(final.request, { runId: "notes", call: lines[1] });
		assert.equal(models, 1);
		assert.equal(current().candidate, undefined);
	} else {
		assert.equal(final.kind, "candidate");
		assert.equal(final.text, "Iris on line 1, Moss on line 2");
		assert.equal((await resumed.retryDelivery("replacement")).text, final.text);
		assert.equal(models, 2);
		assert.deepEqual(
			journal.load("notes", 0).entries.map((e) => e.result),
			receipts,
		);
	}
	assert.deepEqual(attempts, lines);
	assert.deepEqual(service, ["Iris", "Moss"]);
	assert.deepEqual(
		grants.map((r) => r.runId),
		["notes", "notes"],
	);
	console.log(
		stage,
		"Moss receipt,",
		attempts.length,
		"attempts,",
		service.length,
		"lines",
	);
}

async function waitingRetry() {
	const store = assignments();
	const journal = records((s) => [s.runId, s.offset]);
	const attempts = [];
	const receipts = [];
	const lookups = [];
	let available = false;
	const handler = {
		tool: notebook.tools[0],
		authorize: (_, signal) => signal,
		execute(request) {
			const line = attempts.push(request.call);
			const result = {
				...request,
				outcome: { kind: "effect", receipt: { line } },
			};
			receipts.push(result);
			if (line === 1) return result;
		},
	};
	const options = {
		assignmentId: "book",
		store,
		engine: makeEngine(),
		applies: () => true,
		verifyResult: (r) => receipts.some((item) => isDeepStrictEqual(item, r)),
		recovery: {
			journal,
			handlers: () => [handler],
			read: () => undefined,
			lookup({ call }) {
				lookups.push(call);
				if (available) return receipts[1];
			},
		},
		async *model(turn) {
			if (turn.runId === "notes") yield { kind: "calls", calls: lines };
			else {
				assert.deepEqual(turn.evidence, receipts);
				yield { kind: "candidate", text: "Iris on line 1, Moss on line 2" };
			}
		},
	};
	const original = createAssignment(options);
	const calls = await send(original, notebook);
	assert.equal((await original.dispatcher.dispatch(calls)).status, "missing");
	const waiting = await original.dispatcher.dispatch(calls);
	assert.deepEqual(waiting.unresolved, { runId: "notes", call: lines[1] });
	assert.equal(journal.load("notes", 0).entries[1].kind, "waiting");
	const corrected = await send(original, replace(calls, lineNumbers));
	assert.equal(corrected.kind, "unresolved");
	available = true;
	const restarted = createAssignment(options);
	const resumed = await send(restarted, {
		...position(corrected),
		kind: "resume",
	});
	assert.equal(resumed.kind, "unresolved");
	assert.deepEqual(resumed.evidence, [receipts[0]]);
	assert.deepEqual(resumed.request, waiting.unresolved);
	assert.equal(await restarted.isCurrent(resumed), true);
	assert.equal(
		await restarted.isCurrent({
			...resumed,
			request: { runId: "notes", call: lines[0] },
		}),
		false,
	);
	assert.equal(
		(await original.dispatcher.retryDelivery(calls)).status,
		"stale",
	);
	assert.deepEqual(lookups, [lines[1]]);
	const retry = {
		...position(resumed),
		kind: "retryReceipt",
		request: resumed.request,
	};
	await assert.rejects(
		send(restarted, { ...retry, request: { runId: "notes", call: lines[0] } }),
	);
	assert.equal(journal.load("notes", 0).userRetries, 0);
	const result = await send(createAssignment(options), retry);
	assert.equal(result.text, "Iris on line 1, Moss on line 2");
	await assert.rejects(send(restarted, retry));
	assert.deepEqual(lookups, [lines[1], lines[1]]);
	assert.deepEqual(attempts, lines);
	const record = journal.load("notes", 0);
	assert.equal(record.userRetries, 1);
	assert.deepEqual(
		record.entries.map((e) => e.result),
		receipts,
	);
	assert.deepEqual(record.failures, [{ index: 1, reason: "missing" }]);
}

async function localSupersession(stage) {
	const store = assignments();
	const journal = records((s) => [s.runId, s.offset]);
	const grants = [];
	const reservation = stage === "reservation" || stage === "release";
	const writes = [];
	const receipts = [];
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	const replacement = { ...lines[0], arguments: { text: "Fern" } };
	const pause = async (signal) => {
		entered.resolve(signal);
		await release.promise;
	};
	if (reservation) {
		const commit = journal.commit;
		journal.commit = async (next, previous) => {
			const saved = commit(next, previous);
			if (
				saved &&
				next.runId === "notes" &&
				previous === 1 &&
				next.entries[0].kind === "started"
			)
				await pause(grants[0].signal);
			return saved;
		};
	}
	const handler = {
		tool: notebook.tools[0],
		async authorize({ runId }, signal) {
			grants.push({ runId, signal });
			if (runId === "notes" && stage === "permission") await pause(signal);
			signal.throwIfAborted();
			return new AbortController().signal;
		},
		async execute(request, { signal }) {
			if (request.runId === "notes" && stage === "before") await pause(signal);
			signal.throwIfAborted();
			const line = writes.push(request.call.arguments.text);
			const receipt = {
				...request,
				outcome: { kind: "effect", receipt: { line } },
			};
			receipts.push(receipt);
			if (request.runId === "notes" && stage === "after") await pause(signal);
			return receipt;
		},
	};
	const options = {
		assignmentId: "book",
		store,
		applies: () => reservation,
		verifyResult: (r) => receipts.some((item) => isDeepStrictEqual(item, r)),
		recovery: { journal, handlers: () => [handler], read: () => undefined },
		async *model(turn) {
			if (turn.results.length) yield { kind: "candidate", text: "Fern added." };
			else
				yield {
					kind: "calls",
					calls: turn.runId === "notes" ? lines : [replacement],
				};
		},
	};
	const original = createAssignment(options);
	const calls = await send(original, notebook);
	const owner = stage === "permission" ? createAssignment(options) : original;
	const running = owner.dispatcher.dispatch(calls);
	const signal = await entered.promise;
	let corrected = await send(owner, replace(calls, "Append Fern instead."));
	if (reservation) {
		assert.equal(corrected.kind, "unresolved");
		assert.deepEqual(corrected.request, { runId: "notes", call: lines[0] });
		const retry = {
			...position(corrected),
			kind: "retryReceipt",
			request: corrected.request,
		};
		if (stage === "release") {
			corrected = await send(owner, retry);
			assert.equal(corrected.kind, "unresolved");
		}
		release.resolve();
		assert.equal((await running).status, "cancelled");
		assert.equal(journal.load("notes", 0).entries[0].kind, "ready");
		assert.deepEqual(writes, []);
		corrected = await send(
			owner,
			stage === "release" ? { ...position(corrected), kind: "resume" } : retry,
		);
		assert.equal(journal.load("notes", 0).userRetries, 1);
	}
	assert.equal(corrected.kind, "calls");
	const report = await owner.dispatcher.dispatch(corrected);
	assert.equal(report.status, "complete");
	assert.equal(
		(
			await send(owner, {
				...position(corrected),
				kind: "results",
				results: report.results,
			})
		).text,
		"Fern added.",
	);
	release.resolve();
	const stopped = await running;
	assert.deepEqual(
		grants.map((grant) => grant.runId),
		["notes", "replacement"],
	);
	assert.deepEqual(writes, stage === "after" ? ["Iris", "Fern"] : ["Fern"]);
	assert.equal(signal.aborted, true);
	assert.equal(stopped.status, "cancelled");
	if (stage === "after")
		assert.deepEqual(journal.load("notes", 0).entries[0].result, receipts[0]);
}

async function correctedNotebook(
	stage,
	split = false,
	negative,
	extraTools = [],
) {
	const store = assignments();
	const journal = records((s) => [s.runId, s.offset]);
	const ledger = [];
	const evidence = [];
	const reads = [];
	const lookups = [];
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	const host = negative ? { [negative]: true } : {};
	const handler = {
		tool: notebook.tools[0],
		authorize: (_, signal) => signal,
		async execute(request) {
			const line = ledger.length + 1;
			const result = {
				...request,
				outcome: { kind: "effect", receipt: { line } },
			};
			ledger.push(result);
			if (line === 2 && stage === "delay") {
				entered.resolve();
				await release.promise;
				if (host.lost) return;
				if (host.rejected) throw new Error("Reply unavailable");
				if (host.malformed) return { ...result, runId: "other" };
			}
			if (line === 2 && (host.failed || host.denied))
				return {
					...request,
					outcome: {
						kind: host.failed ? "failed" : "denied",
						reason: "Reply unavailable",
					},
				};
			if (line === 2 && stage === "lost") return;
			return result;
		},
	};
	const options = {
		assignmentId: "book",
		store,
		engine: makeEngine(),
		applies: () => true,
		verifyResult(result) {
			if (host.failIris && result.call.id === lines[0].id) {
				host.failIris = false;
				throw new Error("Unavailable verifier");
			}
			return (
				ledger.some((item) => isDeepStrictEqual(item, result)) ||
				(host.failed && result.outcome.kind === "failed") ||
				(host.denied && result.outcome.kind === "denied") ||
				isDeepStrictEqual(host.alternate, result)
			);
		},
		recovery: {
			journal,
			handlers: () => [handler],
			read({ call }) {
				reads.push(call.id);
				return host.saved;
			},
			lookup({ call }) {
				lookups.push(call.id);
				return host.proof;
			},
		},
		async *model(turn) {
			if (turn.runId === "notes") {
				yield {
					kind: "calls",
					calls: split ? [lines[turn.results.length]] : lines,
				};
				return;
			}
			evidence.push(turn.evidence);
			yield {
				kind: "candidate",
				text: turn.evidence
					.map((r) => `${r.call.arguments.text} ${r.outcome.receipt.line}`)
					.join(", "),
			};
		},
	};
	const owner = createAssignment(options);
	let calls = await send(owner, {
		...notebook,
		tools: [...notebook.tools, ...extraTools],
	});
	if (split) {
		const { results } = await owner.dispatcher.dispatch(calls);
		calls = await send(owner, { ...position(calls), kind: "results", results });
	}
	const running = owner.dispatcher.dispatch(calls);
	if (stage === "delay") await entered.promise;
	else {
		const { results, status } = await running;
		assert.equal(status, stage === "lost" ? "missing" : "complete");
		if (stage === "accepted") {
			const stream = owner.run({
				...position(calls),
				kind: "results",
				results,
			});
			assert.equal((await stream.next()).value.kind, "accepted");
			await stream.return();
		}
	}
	const current = () => store.load("book").current;
	const advance = (command) =>
		send(createAssignment(options), { ...position(current()), ...command });
	const correct = () => advance(replace(current(), lineNumbers));
	const resume = () => advance({ kind: "resume" });
	const suspend = () => advance({ kind: "suspend" });
	const request = { runId: "notes", call: lines[1] };
	const retry = () => advance({ kind: "retryReceipt", request });
	const batch = () => journal.load("notes", split ? 1 : 0);
	function waiting(event) {
		assert.equal(event.kind, "unresolved");
		assert.deepEqual(event.request, request);
		assert.deepEqual(event.evidence, [ledger[0]]);
		assert.equal(current().candidate, undefined);
		assert.equal(current().status, "suspended");
		assert.deepEqual(evidence, []);
	}
	async function finished(event) {
		assert.equal(event.kind, "candidate");
		assert.equal(event.text, "Iris 1, Moss 2");
		assert.deepEqual(
			ledger.map((e) => e.call),
			lines,
		);
		assert.deepEqual(evidence, [ledger]);
		assert.deepEqual(batch().entries.at(-1).result, ledger[1]);
		assert.equal((await owner.retryDelivery(event.runId)).text, event.text);
		assert.equal(store.load("book").unresolved, undefined);
		assert.equal(store.load("book").deferred, undefined);
	}
	return {
		options,
		store,
		journal,
		current,
		ledger,
		evidence,
		reads,
		lookups,
		host,
		batch,
		release,
		running,
		correct,
		suspend,
		resume,
		retry,
		waiting,
		finished,
	};
}

async function unverifiedReply(outcome) {
	const f = await correctedNotebook("lost");
	f.host.saved = { ...f.ledger[1], outcome };
	f.waiting(await f.correct());
	f.host.saved = f.ledger[1];
	await f.finished(await f.resume());
	assert.deepEqual(f.lookups, []);
}

async function receiptContention(conflicts, failIris) {
	const f = await correctedNotebook("delay");
	if (failIris) {
		f.host.failIris = true;
		await assert.rejects(f.correct(), /verify/);
		await f.suspend();
		f.waiting(await f.resume());
	} else f.waiting(await f.correct());
	const commit = f.journal.commit;
	let attempts = 0;
	f.journal.commit = async (next, previous) => {
		if (next.entries[1].kind === "stored" && attempts++ < conflicts) {
			f.waiting(await f.retry());
		}
		return commit(next, previous);
	};
	f.release.resolve();
	assert.equal((await f.running).status, "stale");
	assert.equal(f.batch().entries[1].kind, "stored");
	assert.equal(f.batch().userRetries, conflicts);
	assert.deepEqual(
		f.batch().failures,
		failIris ? [{ index: 0, reason: "error" }] : [],
	);
	assert.equal(f.lookups.length, 1 + conflicts);
	await f.finished(await f.resume());
}

async function interruptedLookup() {
	const f = await correctedNotebook("lost");
	f.waiting(await f.correct());
	const stream = createAssignment(f.options).run({
		...position(f.current()),
		kind: "resume",
	});
	assert.equal((await stream.next()).value.kind, "resumed");
	await stream.return();
	await f.suspend();
	f.waiting(await f.resume());
	assert.deepEqual(f.lookups, ["2"]);
	assert.equal(f.batch().userRetries, 0);
	f.host.saved = f.ledger[1];
	await f.finished(await f.resume());
	assert.deepEqual(f.lookups, ["2"]);
}

function renewed(result) {
	return {
		...result,
		outcome: {
			kind: "effect",
			receipt: { ...result.outcome.receipt, proof: "renewed" },
		},
	};
}

async function competingReceipts(stage) {
	const f = await correctedNotebook("delay");
	const prior = f.ledger[1];
	const fresh = renewed(prior);
	f.host.lost = stage === "missing";
	if (stage === "lookup-first") {
		f.ledger[1] = fresh;
		f.host.alternate = prior;
	}
	f.options.recovery.lookup = async ({ call }) => {
		f.lookups.push(call.id);
		if (stage !== "lookup-first") {
			f.release.resolve();
			assert.equal((await f.running).status, "stale");
		}
		if (stage === "missing") return prior;
		if (stage === "both") f.host.alternate = fresh;
		else f.ledger[1] = fresh;
		return fresh;
	};
	const corrected = await f.correct();
	if (stage === "lookup-first") {
		f.release.resolve();
		assert.equal((await f.running).status, "stale");
	}
	await f.finished(corrected);
	assert.deepEqual(f.lookups, ["2"]);
	assert.deepEqual(f.reads, ["2"]);
	assert.equal(f.batch().userRetries, 0);
	assert.deepEqual(
		f.batch().failures,
		stage === "missing" ? [{ index: 1, reason: "missing" }] : [],
	);
}

async function displacedWait(retry, split) {
	const f = await correctedNotebook("lost", split);
	const moss = await f.correct();
	f.waiting(moss);
	const iris = f.ledger[0];
	f.ledger[0] = renewed(iris);
	const paused = await f.resume();
	assert.equal(paused.kind, "unresolved");
	assert.deepEqual(paused.request, { runId: "notes", call: lines[0] });
	assert.deepEqual(paused.evidence, []);
	await assert.rejects(f.retry(), /outstanding/);
	const stream = createAssignment(f.options).run({
		...position(paused),
		kind: "resume",
	});
	assert.equal((await stream.next()).value.kind, "resumed");
	await stream.return();
	await f.suspend();
	assert.deepEqual(f.store.load("book").deferred, [moss.request]);
	if (retry) {
		f.options.recovery.read = ({ call }) =>
			call.id === "1" ? f.ledger[0] : f.host.saved;
		f.waiting(
			await send(createAssignment(f.options), {
				...position(f.current()),
				kind: "retryReceipt",
				request: paused.request,
			}),
		);
	} else {
		f.ledger[0] = iris;
		f.waiting(await f.resume());
	}
	assert.deepEqual(f.lookups, ["2"]);
	assert.equal(f.journal.load("notes", 0).userRetries, retry ? 1 : 0);
	if (split) assert.equal(f.batch().userRetries, 0);
	f.host.saved = f.ledger[1];
	await f.finished(await f.resume());
	assert.deepEqual(f.lookups, ["2"]);
}

async function renewedReceipt(stage, source, split = false) {
	const f = await correctedNotebook(stage, split);
	const original = structuredClone(f.current());
	const prior = f.ledger[1];
	const fresh = renewed(prior);
	f.ledger[1] = fresh;
	f.waiting(await f.correct());
	assert.deepEqual(f.reads, []);
	if (source === "read") f.host.saved = fresh;
	else {
		if (source === "expired") f.host.saved = prior;
		f.host.proof = fresh;
	}
	await f.finished(await f.retry());
	assert.deepEqual(f.reads, ["2"]);
	assert.deepEqual(f.lookups, source === "read" ? [] : ["2"]);
	assert.equal(f.batch().userRetries, 1);
	assert.deepEqual(f.store.load("book").previous, [original]);
}

async function correctionSave(
	outcome,
	delayed = false,
	phase = "before",
	same = false,
) {
	const store = assignments();
	const journal = records((s) => [s.runId, s.offset]);
	const commit = store.commit;
	const ready = Promise.withResolvers();
	const persist = Promise.withResolvers();
	const visible = Promise.withResolvers();
	const acknowledge = Promise.withResolvers();
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	const writes = [];
	const grants = [];
	const receipts = [];
	const failed = outcome === "reject" || outcome === "throw";
	const fern = { ...lines[0], arguments: { text: "Fern" } };
	store.commit = (next, previous) => {
		if (next.current.runId !== "replacement" || next.current.revision !== 1)
			return commit(next, previous);
		ready.resolve();
		const write = () => {
			if (outcome === "reject") return false;
			if (outcome === "throw") throw new Error("Save failed");
			assert.equal(commit(next, previous), true);
			visible.resolve();
			return acknowledge.promise.then(() => {
				if (outcome === "lost") throw new Error("Lost acknowledgement");
				return outcome !== "false";
			});
		};
		return delayed ? persist.promise.then(write) : write();
	};
	const pause = async (signal) => {
		assert.ok(signal instanceof AbortSignal);
		entered.resolve(AbortSignal.any([signal]));
		await release.promise;
		signal.throwIfAborted();
	};
	const handler = {
		tool: notebook.tools[0],
		async authorize({ runId }, signal) {
			grants.push(runId);
			if (grants.length === 1 && phase === "grant") await pause(signal);
			return signal;
		},
		async execute(request, { signal }) {
			if (grants.length === 1 && phase === "before") await pause(signal);
			signal.throwIfAborted();
			const line = writes.push(request.call.arguments.text);
			const receipt = {
				...request,
				outcome: { kind: "effect", receipt: { line } },
			};
			receipts.push(receipt);
			if (grants.length === 1 && phase === "after") await pause(signal);
			return receipt;
		},
	};
	const owner = createAssignment({
		assignmentId: "book",
		store,
		engine: makeEngine(),
		applies: () => same,
		verifyResult: (result) =>
			receipts.some((r) => isDeepStrictEqual(r, result)) ||
			(result.outcome.kind === "value" &&
				result.outcome.value.occurred === false &&
				journal.load("notes", 0).entries[0].kind === "confirmed"),
		recovery: {
			journal,
			handlers: () => [handler],
			read: ({ runId, call }) =>
				receipts.find(
					(r) => r.runId === runId && isDeepStrictEqual(r.call, call),
				),
		},
		async *model(turn) {
			const proof = [...turn.evidence, ...turn.results].find(
				(r) => r.outcome.kind === "effect",
			);
			if (proof) yield { kind: "candidate", text: proof.call.arguments.text };
			else if (turn.results.length)
				yield { kind: "calls", calls: [{ ...lines[0], id: "new" }] };
			else
				yield {
					kind: "calls",
					calls: [turn.runId === "notes" || same ? lines[0] : fern],
				};
		},
	});
	const calls = await send(owner, notebook);
	const before = store.load("book");
	const running = owner.dispatcher.dispatch(calls);
	const signal = await entered.promise;
	const changing = send(
		owner,
		replace(calls, same ? "Append just Iris." : "Append Fern instead."),
	);
	await ready.promise;
	persist.resolve();
	let proposed;
	let report;
	if (failed) {
		await assert.rejects(changing);
		assert.deepEqual(store.load("book"), before);
		assert.equal(signal.aborted, delayed);
		release.resolve();
		report = await running;
		proposed = calls;
		if (delayed) {
			assert.equal(report.status, "cancelled");
			report = await owner.dispatcher.dispatch(calls);
			if (phase === "before") {
				assert.equal(report.status, "missing");
				assert.deepEqual(writes, []);
				assert.equal(
					await owner.dispatcher.confirm(calls, {
						...report.unresolved,
						occurred: false,
					}),
					true,
				);
				const checked = await owner.dispatcher.dispatch(calls);
				proposed = await send(owner, {
					...position(calls),
					kind: "results",
					results: checked.results,
				});
				report = await owner.dispatcher.dispatch(proposed);
			}
		}
	} else {
		await visible.promise;
		assert.equal(store.load("book").current.runId, "replacement");
		if (outcome === "saved") {
			release.resolve();
			await running;
		}
		acknowledge.resolve();
		if (outcome === "false") {
			await assert.rejects(changing, /Stale/);
			const suspended = await send(owner, {
				...position(store.load("book").current),
				kind: "suspend",
			});
			proposed = await send(owner, { ...position(suspended), kind: "resume" });
		} else proposed = await changing;
		assert.equal(signal.aborted, true);
		release.resolve();
		assert.equal((await running).status, "cancelled");
		if (same && phase === "after") {
			assert.equal(proposed.text, "Iris");
			assert.deepEqual(writes, ["Iris"]);
			assert.deepEqual(grants, ["notes"]);
			return;
		}
		assert.deepEqual(writes, []);
		report = await owner.dispatcher.dispatch(proposed);
	}
	assert.equal(report.status, "complete");
	const answer = await send(owner, {
		...position(proposed),
		kind: "results",
		results: report.results,
	});
	assert.equal(answer.text, failed || same ? "Iris" : "Fern");
	assert.deepEqual(
		grants,
		failed
			? delayed && phase !== "after"
				? ["notes", "notes"]
				: ["notes"]
			: ["notes", "replacement"],
	);
	assert.deepEqual(writes, [answer.text]);
}

async function targetedRetry(split, stage) {
	const f = await correctedNotebook(stage, split);
	const iris = f.ledger[0];
	const moss = f.ledger[1];
	if (stage !== "lost") f.ledger[1] = renewed(f.ledger[1]);
	f.waiting(await f.correct());
	const original = f.store.load("book").previous;
	const before = f.lookups.length;
	f.ledger[0] = renewed(iris);
	f.host.proof = f.ledger[1];
	const paused = await f.retry();
	assert.equal(paused.kind, "unresolved");
	assert.deepEqual(paused.request, { runId: "notes", call: lines[0] });
	assert.deepEqual(paused.evidence, [f.ledger[1]]);
	assert.deepEqual(f.lookups.slice(before), ["2"]);
	assert.equal(f.batch().userRetries, 1);
	assert.deepEqual(f.batch().entries.at(-1).result, f.ledger[1]);
	assert.deepEqual(f.store.load("book").previous, original);
	if (split) assert.equal(f.journal.load("notes", 0).userRetries, 0);
	f.host.proof = undefined;
	f.host.alternate = moss;
	await f.resume();
	f.ledger[0] = iris;
	await f.finished(await f.resume());
	assert.equal(f.batch().userRetries, 1);
	assert.deepEqual(f.lookups.slice(before), ["2"]);
}

async function journalAcknowledgement(split, stage, outcome) {
	const checking = stage === "count";
	const f = await correctedNotebook(checking ? "delay" : stage, split);
	if (!checking && stage !== "lost") f.ledger[1] = renewed(f.ledger[1]);
	f.waiting(await f.correct());
	const before = f.lookups.length;
	const commit = f.journal.commit;
	let triggered = false;
	f.journal.commit = async (next, previous) => {
		const applies = checking
			? next.userRetries === 1
			: isDeepStrictEqual(next.entries.at(-1).result, f.ledger[1]);
		if (triggered || !applies) return commit(next, previous);
		triggered = true;
		if (outcome === "reject") return false;
		if (outcome === "fail") throw new Error("Save failed");
		assert.equal(commit(next, previous), true);
		if (checking) {
			f.host.lost = true;
			f.release.resolve();
			assert.equal((await f.running).status, "stale");
		}
		if (outcome === "lost") throw new Error("Lost acknowledgement");
		return false;
	};
	f.host.proof = f.ledger[1];
	let retried = await f.retry();
	assert.equal(triggered, true);
	if (outcome === "reject" || outcome === "fail") {
		f.waiting(retried);
		assert.notDeepEqual(f.batch().entries.at(-1).result, f.ledger[1]);
		f.host.saved = f.ledger[1];
		retried = await f.resume();
	}
	await f.finished(retried);
	assert.equal(f.batch().userRetries, 1);
	assert.deepEqual(f.lookups.slice(before), ["2"]);
	if (checking)
		assert.deepEqual(f.batch().failures, [
			{ index: split ? 0 : 1, reason: "missing" },
		]);
}

async function interruptedRetry(split) {
	const f = await correctedNotebook("lost", split);
	const event = await f.correct();
	f.waiting(event);
	f.host.proof = f.ledger[1];
	const retry = createAssignment(f.options).run({
		...position(event),
		kind: "retryReceipt",
		request: event.request,
	});
	assert.equal((await retry.next()).value.kind, "resumed");
	await retry.return();
	await f.suspend();
	f.host.proof = undefined;
	await f.finished(await f.resume());
	assert.equal(f.batch().userRetries, 1);
	assert.deepEqual(f.lookups, ["2", "2"]);
}

async function proofDuringCheck(split, source) {
	const f = await correctedNotebook("delay", split);
	f.options.recovery[source] = async ({ call }) => {
		(source === "read" ? f.reads : f.lookups).push(call.id);
		f.release.resolve();
		assert.equal((await f.running).status, "stale");
		assert.deepEqual(f.batch().entries.at(-1).result, f.ledger[1]);
	};
	await f.finished(await f.correct());
	assert.deepEqual(f.reads, ["2"]);
	assert.deepEqual(f.lookups, source === "read" ? [] : ["2"]);
	assert.equal(f.batch().userRetries, 0);
}

async function lateFailure(split, kind, proved, conflicts = 0) {
	const f = await correctedNotebook("delay", split);
	f.host[kind] = true;
	f.waiting(await f.correct());
	if (proved) f.host.proof = f.ledger[1];
	const retried = await f.retry();
	if (!proved) f.waiting(retried);
	const commit = f.journal.commit;
	let saves = 0;
	f.journal.commit = async (next, previous) => {
		if (next.entries.at(-1).kind === "uncertain" && saves++ < conflicts)
			f.waiting(await f.retry());
		return commit(next, previous);
	};
	f.release.resolve();
	assert.equal(
		(await f.running).status,
		kind === "rejected" ? "error" : "stale",
	);
	const reason = {
		lost: "missing",
		rejected: "error",
		malformed: "unexpected",
		failed: "failed",
	}[kind];
	const expected = [{ index: split ? 0 : 1, reason }];
	assert.equal(f.batch().entries.at(-1).kind, proved ? "stored" : "uncertain");
	assert.deepEqual(f.batch().failures, expected);
	f.host.saved = f.ledger[1];
	await f.finished(proved ? retried : await f.resume());
	assert.deepEqual(f.lookups, Array(2 + conflicts).fill("2"));
	assert.equal(f.batch().userRetries, 1 + conflicts);
	assert.deepEqual(f.batch().failures, expected);
}

async function failedReceiptSave(split, throws) {
	const f = await correctedNotebook("delay", split);
	f.waiting(await f.correct());
	const commit = f.journal.commit;
	let failed = false;
	f.journal.commit = (next, previous) => {
		if (!failed && next.entries.at(-1).kind === "stored") {
			failed = true;
			if (throws) throw new Error("Could not save receipt");
			return false;
		}
		return commit(next, previous);
	};
	f.release.resolve();
	assert.equal((await f.running).status, throws ? "error" : "stale");
	assert.equal(f.batch().entries.at(-1).kind, "uncertain");
	f.host.saved = f.ledger[1];
	await f.finished(await f.resume());
	assert.deepEqual(f.lookups, ["2"]);
	assert.deepEqual(f.batch().failures, [
		{ index: split ? 0 : 1, reason: "error" },
	]);
	assert.equal(f.batch().userRetries, 0);
}

async function pausedRetry(f, held) {
	const owner = createAssignment(f.options);
	const stream = owner.run({
		...position(held),
		kind: "retryReceipt",
		request: held.request,
	});
	const first = await stream.next();
	assert.equal(first.value.kind, "resumed");
	assert.equal(f.batch().userRetries, 1);
	return async () => (await Array.fromAsync(stream)).at(-1);
}

async function negativeReceipt(split, kind, order) {
	const archived = order === "stored" || order === "accepted";
	const f = await correctedNotebook(
		archived ? order : "delay",
		split,
		archived ? kind : undefined,
	);
	const reply = {
		...f.ledger[1],
		outcome: { kind, reason: "Reply unavailable" },
	};
	f.host[kind] = false;
	const held = await f.correct();
	f.waiting(held);
	const release = async () => {
		f.release.resolve();
		assert.equal((await f.running).status, "stale");
	};
	if (order === "before") {
		f.host[kind] = true;
		await release();
		f.host[kind] = false;
		f.host.saved = f.ledger[1];
	}
	if (order === "repeat") {
		f.host[kind] = true;
		await release();
		f.host.saved = reply;
		f.host.proof = f.ledger[1];
	}
	if (archived) f.host.proof = f.ledger[1];
	if (
		order === "during" ||
		order === "competing" ||
		order === "negative-last"
	) {
		f.options.recovery.lookup = async ({ call }) => {
			f.lookups.push(call.id);
			f.host[kind] = order !== "negative-last";
			await release();
			f.host[kind] = order !== "during";
			if (order !== "negative-last") f.host.saved = f.ledger[1];
			return order === "negative-last" ? reply : f.ledger[1];
		};
	}
	if (order === "reverse") {
		f.host[kind] = true;
		f.host.saved = reply;
	}
	const finish = await pausedRetry(f, held);
	if (order === "reverse") {
		assert.deepEqual(f.batch().entries.at(-1).result, reply);
		f.host[kind] = false;
		f.host.saved = undefined;
		await release();
	}
	if (order === "paused") {
		f.host[kind] = true;
		await release();
		f.host.saved = f.ledger[1];
	}
	await f.finished(await finish());
	assert.equal(f.batch().userRetries, 1);
	assert.deepEqual(
		f.batch().failures,
		kind === "failed" ? [{ index: split ? 0 : 1, reason: "failed" }] : [],
	);
	assert.deepEqual(
		f.lookups,
		archived || order === "before" ? ["2"] : ["2", "2"],
	);
}

async function retryBoundary(split, change) {
	const delayed = ["arrival", "missing", "cancel", "rejected"].includes(change);
	const f = await correctedNotebook(delayed ? "delay" : "lost", split);
	const held = await f.correct();
	f.waiting(held);
	if (!delayed) f.host.proof = f.ledger[1];
	const finish = await pausedRetry(f, held);
	if (change === "cancel")
		await send(createAssignment(f.options), {
			...position(f.current()),
			kind: "cancel",
		});
	if (delayed) {
		f.host.lost = change === "missing";
		f.host.rejected = change === "rejected";
		f.release.resolve();
		assert.equal(
			(await f.running).status,
			change === "rejected" ? "error" : "stale",
		);
	} else {
		f.ledger[1] = renewed(f.ledger[1]);
		f.host.proof = undefined;
		if (change === "fresh") f.host.saved = f.ledger[1];
	}
	let event = await finish();
	if (change === "cancel") {
		assert.equal(event, undefined);
		assert.equal(f.current().status, "cancelled");
		assert.deepEqual(f.evidence, []);
		assert.deepEqual(f.batch().entries.at(-1).result, f.ledger[1]);
	} else {
		if (["missing", "expired", "rejected"].includes(change)) {
			f.waiting(event);
			f.host.saved = f.ledger[1];
			event = await f.resume();
		}
		await f.finished(event);
	}
	assert.deepEqual(f.lookups, ["2", "2"]);
	assert.equal(f.batch().userRetries, 1);
}

async function pendingProposal(split, stage, fresh) {
	const f = await correctedNotebook("lost", split);
	const held = await f.correct();
	f.waiting(held);
	const first = structuredClone(f.ledger);
	const invalidate = () => {
		f.ledger[1] = renewed(f.ledger[1]);
		f.host.proof = undefined;
		if (fresh) f.host.saved = f.ledger[1];
	};
	const drafts = [];
	f.options.model = async function* (turn) {
		drafts.push(turn.evidence);
		if (drafts.length === 1) {
			if (stage === "progress")
				yield { kind: "progress", text: "Checking the second line." };
			else invalidate();
			if (stage === "calls") {
				yield { kind: "calls", calls: [lines[1]] };
				return;
			}
		}
		yield {
			kind: "candidate",
			text: turn.evidence[1].outcome.receipt.proof
				? "Current receipt"
				: "Expired receipt",
		};
	};
	f.host.proof = f.ledger[1];
	const stream = createAssignment(f.options).run({
		...position(held),
		kind: "retryReceipt",
		request: held.request,
	});
	assert.equal((await stream.next()).value.kind, "resumed");
	if (stage === "progress") {
		assert.equal((await stream.next()).value.kind, "progress");
		invalidate();
	}
	const replies = await Array.fromAsync(stream);
	assert.equal(
		replies.some(
			(event) => event.kind === "calls" || event.text === "Expired receipt",
		),
		false,
	);
	let event = replies.at(-1);
	if (!fresh) {
		f.waiting(event);
		f.host.saved = f.ledger[1];
		event = await f.resume();
	}
	assert.equal(event.text, "Current receipt");
	assert.equal(f.current().candidate, "Current receipt");
	assert.deepEqual(drafts, [first, f.ledger]);
	assert.deepEqual(f.lookups, ["2", "2"]);
	assert.equal(f.batch().userRetries, 1);
	assert.deepEqual(
		f.ledger.map((item) => item.call),
		lines,
	);
}

async function deliveredWhileSuspended(split) {
	const f = await correctedNotebook("delay", split);
	const event = await f.correct();
	f.waiting(event);
	const owner = createAssignment(f.options);
	assert.equal(await owner.isCurrent(event), true);
	f.release.resolve();
	assert.equal((await f.running).status, "stale");
	assert.equal(await owner.isCurrent(event), false);
	await f.finished(await f.resume());
	assert.deepEqual(f.lookups, ["2"]);
	assert.equal(f.batch().userRetries, 0);
}

async function savingWait(split, change) {
	const f = await correctedNotebook("delay", split);
	const commit = f.store.commit;
	const iris = f.ledger[0];
	let once = true;
	f.store.commit = async (next, previous) => {
		const ok = commit(next, previous);
		if (once && ok && next.current.status === "suspended") {
			once = false;
			if (change === "arrives") {
				f.release.resolve();
				assert.equal((await f.running).status, "stale");
			} else f.ledger[0] = renewed(iris);
		}
		return ok;
	};
	let event = await f.correct();
	if (change === "expires") {
		assert.equal(event.kind, "unresolved");
		assert.deepEqual(event.request, { runId: "notes", call: lines[0] });
		assert.deepEqual(event.evidence, []);
		f.ledger[0] = iris;
		f.release.resolve();
		assert.equal((await f.running).status, "stale");
		event = await f.resume();
	}
	await f.finished(event);
	assert.deepEqual(f.lookups, ["2"]);
	assert.equal(f.batch().userRetries, 0);
}

async function rejectedCheck(split, kind, late) {
	const f = await correctedNotebook("delay", split);
	f.waiting(await f.correct());
	f.options.recovery.lookup = async ({ call }) => {
		f.lookups.push(call.id);
		f.host.lost = !late;
		f.release.resolve();
		assert.equal((await f.running).status, "stale");
		if (kind === "reject") throw new Error("Check unavailable");
		return f.ledger[0];
	};
	let event = await f.retry();
	if (!late) {
		f.waiting(event);
		f.host.saved = f.ledger[1];
		event = await f.resume();
	}
	await f.finished(event);
	assert.deepEqual(f.lookups, ["2", "2"]);
	assert.equal(f.batch().userRetries, 1);
}

async function lateProposal(split, stage, direct = false) {
	const f = await correctedNotebook("delay", split);
	if (direct) delete f.options.engine;
	f.host.failed = true;
	f.host.saved = {
		...f.ledger[1],
		outcome: { kind: "failed", reason: "Reply unavailable" },
	};
	let released = false;
	const finishOriginal = async () => {
		if (released) return;
		released = true;
		f.host.failed = false;
		f.host.saved = undefined;
		f.release.resolve();
		assert.equal((await f.running).status, "stale");
		assert.deepEqual(f.batch().entries.at(-1).result, f.ledger[1]);
	};
	const commit = f.store.commit;
	f.store.commit = async (next, previous) => {
		if (
			(stage === "saveCalls" && next.current.status === "waiting") ||
			(stage === "saveAnswer" && next.current.status === "answered")
		)
			await finishOriginal();
		const saved = commit(next, previous);
		if (stage === "acknowledge" && next.current.status === "answered")
			await finishOriginal();
		return saved;
	};
	const handler = f.options.recovery.handlers()[0];
	const permissions = [];
	handler.authorize = async (request, signal) => {
		permissions.push(request);
		if (stage === "permission") await finishOriginal();
		if (stage === "local") f.host.saved = f.ledger[1];
		return signal;
	};
	if (stage === "claim") {
		const commitBatch = f.journal.commit;
		f.journal.commit = async (next, previous) => {
			const saved = commitBatch(next, previous);
			if (next.runId === "replacement" && next.entries[0].kind === "started")
				await finishOriginal();
			return saved;
		};
	}
	const answer = ["answer", "saveAnswer", "acknowledge"].includes(stage);
	f.options.model = async function* (turn) {
		assert.equal(turn.runId, "replacement");
		f.evidence.push(turn.evidence);
		if (turn.evidence[1].outcome.kind === "effect")
			yield { kind: "candidate", text: "Iris 1, Moss 2" };
		else if (answer)
			yield { kind: "candidate", text: "Only Iris was appended" };
		else yield { kind: "calls", calls: [lines[1]] };
	};
	let event = await f.correct();
	const owner = createAssignment(f.options);
	if (!["saveCalls", "saveAnswer", "acknowledge"].includes(stage)) {
		assert.equal(event.kind, answer ? "candidate" : "calls");
		assert.equal(await owner.isCurrent(event), true);
		const old = answer ? await owner.retryDelivery(event.runId) : event;
		if (stage === "restart") await f.suspend();
		if (stage === "starting") {
			const started = Promise.withResolvers(),
				ack = Promise.withResolvers();
			const commit = f.journal.commit;
			f.journal.commit = async (next, previous) => {
				if (
					next.runId === "notes" &&
					next.entries.at(-1).result?.outcome.kind === "effect" &&
					f.batch().revision === previous
				) {
					f.host.failed = true;
					started.resolve();
					await ack.promise;
					f.host.failed = false;
				}
				return commit(next, previous);
			};
			const settling = finishOriginal();
			await started.promise;
			assert.equal(
				(await owner.dispatcher.dispatch(event)).status,
				"cancelled",
			);
			ack.resolve();
			await settling;
		}
		if (!["permission", "claim", "local"].includes(stage))
			await finishOriginal();
		if (!answer) {
			for (const method of ["dispatch", "retryDelivery", "reconcile"]) {
				const report = await owner.dispatcher[method](event);
				assert.ok(["cancelled", "stale"].includes(report.status));
			}
			assert.equal(
				await owner.dispatcher.confirm(event, {
					runId: event.runId,
					call: lines[1],
					occurred: true,
				}),
				false,
			);
		}
		assert.equal(await owner.isCurrent(event), false);
		if (stage === "local") await finishOriginal();
		assert.equal(await owner.isCurrent(old), false);
		assert.equal(await owner.retryDelivery(event.runId), undefined);
		if (stage === "wait") await f.suspend();
		event = await f.resume();
	}
	assert.equal(event.kind, "candidate");
	assert.equal(event.text, "Iris 1, Moss 2");
	assert.equal(await owner.isCurrent(event), true);
	assert.equal((await owner.retryDelivery(event.runId)).text, event.text);
	assert.equal(f.current().candidate, event.text);
	assert.deepEqual(
		f.ledger.map((r) => r.call),
		lines,
	);
	assert.equal(f.evidence.length, 2);
	assert.deepEqual(f.evidence.at(-1), f.ledger);
	assert.deepEqual(f.lookups, []);
	assert.equal(f.batch().userRetries, 0);
	assert.equal(
		permissions.length,
		["permission", "claim", "local"].includes(stage) ? 1 : 0,
	);
}

async function proofDuringInspection(split) {
	const f = await correctedNotebook("delay", split);
	const held = await f.correct();
	f.waiting(held);
	const verify = f.options.verifyResult;
	f.options.verifyResult = async (result) => {
		if (result.call.id === "1") {
			f.release.resolve();
			await f.running;
			assert.deepEqual(f.batch().entries.at(-1).result, f.ledger[1]);
		}
		return verify(result);
	};
	const owner = createAssignment(f.options);
	assert.equal(await owner.isCurrent(held), false);
	assert.equal(await owner.isCurrent(held), false);
	await f.finished(await f.resume());
	assert.deepEqual(f.lookups, ["2"]);
	assert.equal(f.batch().userRetries, 0);
}

async function retryNegativeRead(split, kind) {
	const f = await correctedNotebook("lost", split);
	f.waiting(await f.correct());
	f.host[kind] = true;
	f.host.saved = {
		...f.ledger[1],
		outcome: { kind, reason: "Reply unavailable" },
	};
	f.host.proof = f.ledger[1];
	await f.finished(await f.retry());
	assert.deepEqual(f.lookups, ["2", "2"]);
	assert.equal(f.batch().userRetries, 1);
}

async function replacementOperations(split, stage, direct = false) {
	const f = await correctedNotebook("delay", split);
	if (direct) delete f.options.engine;
	const fern = { ...lines[0], id: "3", arguments: { text: "Fern" } };
	const poppy = { ...fern, id: "4", arguments: { text: "Poppy" } };
	const moss = lines[1];
	const second = stage === "second" || stage === "suspended";
	const ready = stage === "ready" || second;
	const accepted = stage === "accepted";
	const delayed = ["before", "held", "lostAck", "failedAck"].includes(stage);
	const live = stage === "live" || delayed;
	const lost = stage === "lost";
	const publishing = Promise.withResolvers();
	const release = Promise.withResolvers();
	if (delayed) {
		const commit = f.journal.commit;
		f.journal.commit = async (next, previous) => {
			if (
				next.runId !== "notes" ||
				next.entries.at(-1).result?.outcome.kind !== "effect" ||
				f.batch().revision !== previous
			)
				return commit(next, previous);
			if (stage !== "before") assert.equal(commit(next, previous), true);
			publishing.resolve();
			await release.promise;
			if (stage === "lostAck") throw new Error("No acknowledgement");
			if (stage === "failedAck") return false;
			return stage === "before" ? commit(next, previous) : true;
		};
	}
	let cancelled;
	const finish = async () => {
		f.host.failed = false;
		f.host.saved = undefined;
		f.release.resolve();
		assert.equal((await f.running).status, "stale");
	};
	f.host.failed = true;
	f.host.saved = {
		...f.ledger[1],
		outcome: { kind: "failed", reason: "Reply unavailable" },
	};
	const handler = f.options.recovery.handlers()[0];
	const execute = handler.execute;
	const grants = [];
	handler.authorize = async (request, signal) => {
		grants.push(request.call);
		if (request.call.id === moss.id && !live) await finish();
		return signal;
	};
	handler.execute = async (request, { signal }) => {
		if (request.call.id === moss.id) {
			const settled = finish();
			if (delayed) {
				await publishing.promise;
				cancelled = AbortSignal.any([signal]).aborted;
				try {
					signal.throwIfAborted();
					return await execute(request);
				} finally {
					release.resolve();
					await settled;
				}
			}
			await settled;
			signal.throwIfAborted();
		}
		const result = await execute(request);
		if (lost && request.call.id === fern.id) {
			await finish();
			return;
		}
		return result;
	};
	f.options.model = async function* (turn) {
		if (turn.evidence[1].outcome.kind !== "effect") {
			yield {
				kind: "calls",
				calls: accepted
					? [turn.results.length ? moss : fern]
					: ready || live
						? [moss]
						: [fern, moss],
			};
			return;
		}
		assert.deepEqual(turn.evidence, f.ledger.slice(0, 2));
		const todo = [fern, poppy].find(
			(call) =>
				!turn.results.some((result) => isDeepStrictEqual(call, result.call)),
		);
		if (todo) yield { kind: "calls", calls: [todo] };
		else yield { kind: "candidate", text: "Iris 1, Moss 2, Fern 3, Poppy 4" };
	};
	let original = await f.correct();
	if (accepted) {
		const owner = createAssignment(f.options);
		const { status, results } = await owner.dispatcher.dispatch(original);
		assert.equal(status, "complete");
		original = await send(owner, {
			...position(original),
			kind: "results",
			results,
		});
		assert.deepEqual(original.calls, [moss]);
	}
	const stale = await createAssignment(f.options).dispatcher.dispatch(original);
	assert.ok(["stale", "cancelled"].includes(stale.status));
	if (delayed) assert.equal(cancelled, true);
	assert.deepEqual(
		f.ledger.map((r) => r.call),
		ready || live ? lines : [...lines, fern],
	);
	assert.equal(await createAssignment(f.options).isCurrent(original), false);
	await f.suspend();
	let event = await f.resume();
	if (second) {
		assert.deepEqual(event.calls, [fern]);
		const owner = createAssignment(f.options);
		const pending = stage === "suspended" ? await f.suspend() : event;
		f.options.model = async function* (turn) {
			assert.deepEqual(turn.evidence, f.ledger);
			yield { kind: "candidate", text: "Iris 1, Moss 2" };
		};
		const revised = await send(createAssignment(f.options), {
			...replace(pending, "Give only the two line numbers. Do not add Fern."),
			nextRunId: "count",
		});
		assert.equal(revised.text, "Iris 1, Moss 2");
		assert.equal((await owner.retryDelivery("count")).text, revised.text);
		assert.equal(await owner.isCurrent(event), false);
		assert.equal((await owner.dispatcher.dispatch(event)).status, "stale");
		assert.deepEqual(grants, [moss]);
		assert.deepEqual(
			f.ledger.map((r) => r.call),
			lines,
		);
		return;
	}
	if (lost || live) {
		assert.equal(event.kind, "unresolved");
		assert.equal(event.request.runId, "replacement");
		assert.deepEqual(event.request.call, live ? moss : fern);
		const proof = live
			? {
					...event.request,
					outcome: { kind: "denied", reason: "Stopped before append" },
				}
			: f.ledger.at(-1);
		f.host.alternate = proof;
		f.host.proof = proof;
		event = await send(createAssignment(f.options), {
			...position(event),
			kind: "retryReceipt",
			request: event.request,
		});
		assert.equal(f.journal.load("replacement", 0).userRetries, 1);
	}
	const calls = [];
	while (event.kind === "calls") {
		calls.push(...event.calls);
		const owner = createAssignment(f.options);
		const report = await owner.dispatcher.dispatch(event);
		assert.equal(report.status, "complete");
		event = await send(owner, {
			...position(event),
			kind: "results",
			results: report.results,
		});
	}
	assert.deepEqual(calls, ready || live ? [fern, poppy] : [poppy]);
	assert.deepEqual(
		f.ledger.map((item) => item.call),
		[...lines, fern, poppy],
	);
	assert.equal(event.text, "Iris 1, Moss 2, Fern 3, Poppy 4");
	assert.equal(
		(await createAssignment(f.options).retryDelivery(event.runId)).text,
		event.text,
	);
	assert.equal(grants.filter((call) => call.id === fern.id).length, 1);
	assert.equal(grants.filter((call) => call.id === poppy.id).length, 1);
	if (!live) {
		f.options.model = async function* (turn) {
			assert.deepEqual(turn.evidence, f.ledger);
			yield { kind: "candidate", text: "Four lines." };
		};
		const revised = await send(createAssignment(f.options), {
			...replace(event, "Count the lines."),
			nextRunId: "count",
		});
		assert.equal(revised.text, "Four lines.");
		assert.equal(f.ledger.length, 4);
	}
}

async function lateConfirmation(split, accepted, occurred, stage) {
	const late = stage === "worker";
	const f = await correctedNotebook(late ? "delay" : "lost", split);
	const verify = f.options.verifyResult;
	const decision = { kind: "value", value: { confirmedBy: "user", occurred } };
	f.options.verifyResult = (result) =>
		verify(result) ||
		(isDeepStrictEqual(result.outcome, decision) &&
			f.batch().entries.at(-1).kind === "confirmed");
	const owner = createAssignment(f.options);
	if (late) await f.suspend();
	const event = late
		? await f.resume()
		: { ...position(f.current()), kind: "calls", calls: f.current().pending };
	const held = await owner.dispatcher.dispatch(event);
	assert.equal(held.status, "missing");
	assert.equal(
		await owner.dispatcher.confirm(event, { ...held.unresolved, occurred }),
		true,
	);
	if (accepted) {
		const report = await owner.dispatcher.dispatch(event);
		assert.equal(report.userConfirmations, 1);
		assert.deepEqual(report.results.at(-1).outcome, decision);
		const stream = owner.run({
			...position(f.current()),
			kind: "results",
			results: report.results,
		});
		assert.equal((await stream.next()).value.kind, "accepted");
		await stream.return();
	}
	const before = structuredClone(f.current());
	const lookups = f.lookups.length;
	if (stage === "correct" || stage === "expired") f.host.saved = f.ledger[1];
	if (stage === "delivery") f.host.saved = f.ledger[0];
	let attempts = 0;
	if (stage === "rejected" || stage === "acknowledgement") {
		f.host.saved = f.ledger[1];
		const commit = f.journal.commit;
		f.journal.commit = (next, previous) => {
			if (next.entries.at(-1).result && ++attempts === 1) {
				if (stage === "rejected") return false;
				assert.equal(commit(next, previous), true);
				throw new Error("No acknowledgement");
			}
			return commit(next, previous);
		};
	}
	if (late) {
		f.release.resolve();
		assert.equal((await f.running).status, "stale");
	}
	f.options.model = async function* (turn) {
		const proof = turn.evidence.at(-1).outcome;
		if (proof.kind === "value") {
			assert.deepEqual(proof, decision);
			if (stage === "proposal") f.host.saved = f.ledger[1];
		}
		yield {
			kind: "candidate",
			text:
				proof.kind === "effect" ? "Iris 1, Moss 2" : "No verified line number",
		};
	};
	let result = await f.correct();
	if (stage === "rejected") {
		assert.equal(attempts, 1);
		assert.equal(result.kind, "unresolved");
		assert.equal(await owner.isCurrent(result), true);
		result = await f.resume();
		assert.equal(attempts, 2);
	}
	if (stage === "acknowledgement") assert.equal(attempts, 1);
	if (stage === "expired") {
		f.ledger[1] = renewed(f.ledger[1]);
		assert.equal(await owner.isCurrent(result), false);
		const paused = await f.resume();
		assert.equal(paused.kind, "unresolved");
		assert.deepEqual(paused.request, held.unresolved);
		f.host.proof = f.ledger[1];
		result = await f.retry();
	}
	if (stage === "delivery") {
		assert.equal(result.text, "No verified line number");
		assert.equal(await owner.isCurrent(result), true);
		f.host.saved = f.ledger[1];
		assert.equal(await owner.isCurrent(result), false);
		assert.equal(await owner.retryDelivery(result.runId), undefined);
		result = await f.resume();
	}
	assert.equal(result.text, "Iris 1, Moss 2");
	assert.deepEqual(f.store.load("book").previous, [before]);
	f.host.saved = undefined;
	assert.equal((await owner.retryDelivery(result.runId)).text, result.text);
	const again = await send(createAssignment(f.options), {
		...replace(result, "Check the service receipt for Moss."),
		nextRunId: "again",
	});
	assert.equal(again.text, result.text);
	const entry = f.batch().entries.at(-1);
	assert.equal(entry.kind, "confirmed");
	assert.equal(entry.occurred, occurred);
	assert.deepEqual(entry.result, f.ledger[1]);
	const retries = Number(stage === "expired");
	assert.equal(f.lookups.length, lookups + retries);
	assert.equal(f.batch().userRetries, retries);
	assert.deepEqual(
		f.ledger.map((r) => r.call),
		lines,
	);
}

async function expiredGuide(journaled, direct, stage) {
	const store = assignments();
	const journal = records((s) => [s.runId, s.offset]);
	const slope = {
		...fact,
		call: { ...fact.call, id: "slope" },
		outcome: { kind: "value", value: "Steep grade" },
	};
	const facts = stage === "candidate" ? [fact] : [fact, slope];
	let valid = true;
	const turns = [];
	const handler = {
		tool: guide.tools[0],
		authorize: (_, signal) => signal,
		execute: ({ call }) => facts.find((r) => r.call.id === call.id),
	};
	const options = {
		assignmentId: "hike",
		store,
		applies: () => true,
		verifyResult: (r) =>
			isDeepStrictEqual(r, slope) || (valid && isDeepStrictEqual(r, fact)),
		recovery: { journal, handlers: () => [handler], read: () => undefined },
		async *model(turn) {
			if (turn.runId === guide.runId) {
				yield { kind: "calls", calls: facts.map((r) => r.call) };
				return;
			}
			turns.push(turn.evidence);
			const used = turn.evidence.some((r) => isDeepStrictEqual(r, fact));
			if (used && stage === "progress")
				yield { kind: "progress", text: "Checking trail length." };
			if (used && (stage === "candidate" || stage === "calls")) valid = false;
			if (used && stage === "calls")
				yield { kind: "calls", calls: [fact.call] };
			else yield { kind: "candidate", text: used ? "7 km" : "Length unknown" };
		},
	};
	if (!direct) options.engine = makeEngine();
	const owner = createAssignment(options);
	let original = await send(owner, guide);
	if (journaled) await owner.dispatcher.dispatch(original);
	else {
		const stream = owner.run({
			...position(original),
			kind: "results",
			results: facts,
		});
		original = (await stream.next()).value;
		await stream.return();
	}
	const commit = store.commit;
	store.commit = (state, previous) => {
		if (stage === "save" && state.current.status === "answered") valid = false;
		return commit(state, previous);
	};
	let result;
	for await (const event of owner.run(replace(original))) {
		if (event.kind === "progress") valid = false;
		assert.notEqual(event.kind, "calls");
		result = event;
	}
	const fresh = createAssignment(options);
	if (stage === "delivery") {
		assert.equal(result.text, "7 km");
		valid = false;
		assert.equal(await fresh.isCurrent(result), false);
		assert.equal(await fresh.retryDelivery(result.runId), undefined);
		result = await send(fresh, { ...position(result), kind: "resume" });
	}
	assert.deepEqual(turns, [facts, facts.slice(1)]);
	assert.equal(result.text, "Length unknown");
	assert.equal(await fresh.isCurrent(result), true);
	assert.equal((await fresh.retryDelivery(result.runId)).text, result.text);
}

async function stopSelection(stage, cancel, engine) {
	const store = assignments();
	const ready = Promise.withResolvers();
	const release = Promise.withResolvers();
	const hold = async (signal) => {
		ready.resolve(signal);
		await release.promise;
		signal.throwIfAborted();
	};
	const options = {
		assignmentId: "guide",
		store,
		engine,
		applies: () => true,
		verifyResult: (r) => isDeepStrictEqual(r, fact),
		async *model(turn) {
			if (turn.runId !== guide.runId) {
				assert.deepEqual(turn.evidence, [fact]);
				yield { kind: "candidate", text: answer };
			} else if (!turn.results.length)
				yield { kind: "calls", calls: [fact.call] };
			else yield { kind: "candidate", text: draft };
		},
		answers: {
			subjects: (turn) =>
				turn.runId === guide.runId
					? [
							{
								kind: "fact",
								label: "Distance",
								sources: [{ callId: fact.call.id }],
							},
						]
					: [],
			claims: () => [],
			correct: (_, signal) => hold(signal),
		},
	};
	const owner = createAssignment(
		selectTools(options, ({ runId }) =>
			runId === guide.runId
				? {
						kind: "reads",
						reads: guide.tools,
						async current(_, signal) {
							if (stage === "current") await hold(signal);
							return new AbortController().signal;
						},
						async answer(_, signal) {
							if (stage === "answer") await hold(signal);
							return draft;
						},
					}
				: undefined,
		),
	);
	const calls = await send(owner, guide);
	const pending = send(owner, {
		...position(calls),
		kind: "results",
		results: [fact],
	});
	const signal = await ready.promise;
	const { current } = store.load("guide");
	const next = await send(
		owner,
		cancel ? { ...position(current), kind: "cancel" } : replace(current),
	);
	const stopped = signal.aborted;
	release.resolve();
	const original = await pending;
	assert.equal(stopped, true);
	assert.equal(next.kind, cancel ? "cancelled" : "candidate");
	assert.equal(await owner.isCurrent(original), false);
	if (!cancel) assert.equal(next.text, answer);
}

async function mixedRecovery(split, direct, stage, accepted = false) {
	const read = { id: "check", name: "read", arguments: { line: 3 } };
	const tool = {
		name: read.name,
		description: "Check a line",
		schema: { type: "object" },
	};
	const value = {
		runId: "replacement",
		call: read,
		outcome: { kind: "value", value: "empty" },
	};
	const fern = { ...lines[0], id: "3", arguments: { text: "Fern" } };
	const written = stage === "written" || stage === "receipt";
	const append = written || stage === "before" || stage === "authorization";
	const f = await correctedNotebook("delay", split, undefined, [tool]);
	if (direct) delete f.options.engine;
	f.host.failed = true;
	f.host.saved = {
		...f.ledger[1],
		outcome: { kind: "failed", reason: "No receipt" },
	};
	f.host.alternate = value;
	const expire = () => {
		f.host.alternate = undefined;
	};
	const handler = f.options.recovery.handlers()[0];
	let reads = 0;
	const reader = {
		tool,
		authorize: (_, signal) => signal,
		execute() {
			reads++;
			return value;
		},
	};
	f.options.recovery.handlers = () => [handler, reader];
	handler.authorize = async ({ call }, signal) => {
		if (call.id === lines[1].id) {
			f.host.failed = false;
			f.host.saved = undefined;
			if (stage === "before" || written) expire();
			f.release.resolve();
			await f.running;
		} else if (stage === "authorization") expire();
		return signal;
	};
	const commit = f.store.commit;
	f.store.commit = (next, prior) => {
		if (stage === "saving" && next.current.status === "answered") expire();
		return commit(next, prior);
	};
	const figures = (results) =>
		results
			.filter((r) => r.outcome.kind === "effect")
			.map((r) => `${r.call.arguments.text} ${r.outcome.receipt.line}`)
			.join(", ");
	const baseline = "Iris 1, Moss 2";
	const full = `${baseline}, Fern 3`;
	const observed = `${baseline}, 3 empty`;
	f.options.model = async function* (turn, _, context) {
		if (turn.evidence[1].outcome.kind !== "effect") {
			const pending = written ? [fern, lines[1]] : [lines[1]];
			yield {
				kind: "calls",
				calls: accepted
					? turn.results.length
						? pending
						: [read]
					: [read, ...pending],
			};
			return;
		}
		const hasRead = turn.results.some((result) =>
			isDeepStrictEqual(result, value),
		);
		if (turn.runId === "replacement") {
			assert.deepEqual(turn.evidence, f.ledger.slice(0, 2));
			assert.deepEqual(
				turn.results.filter((r) => r.outcome.kind === "effect"),
				f.ledger.slice(2),
			);
			assert.equal(hasRead, !!f.host.alternate);
			if (context)
				assert.equal(
					JSON.stringify(context.messages).includes("empty"),
					hasRead,
				);
			if (
				append &&
				!turn.results.some((result) => result.call.id === fern.id)
			) {
				yield { kind: "calls", calls: [fern] };
				return;
			}
			if (stage === "candidate" && hasRead) expire();
			if (stage === "progress" && hasRead) {
				expire();
				yield { kind: "progress", text: "Checking the third line." };
			}
		}
		yield {
			kind: "candidate",
			text:
				figures([...turn.evidence, ...turn.results]) +
				(hasRead ? ", 3 empty" : ""),
		};
	};
	f.options.answers = {
		subjects: (turn) =>
			turn.runId !== "replacement"
				? []
				: append
					? [{ kind: "action", label: "Append Fern", callId: fern.id }]
					: [{ kind: "fact", label: "Line 3", sources: [{ callId: read.id }] }],
		claims: (text) =>
			append
				? [{ kind: "completed", label: "Append Fern" }]
				: text === observed
					? [{ kind: "value", label: "Line 3", value: "empty" }]
					: [{ kind: "missing", label: "Line 3" }],
	};
	let original = await f.correct();
	const owner = createAssignment(f.options);
	if (accepted) {
		assert.deepEqual(original.calls, [read]);
		const report = await owner.dispatcher.dispatch(original);
		assert.equal(report.status, "complete");
		original = await send(owner, {
			...position(original),
			kind: "results",
			results: report.results,
		});
		assert.deepEqual(original.calls, written ? [fern, lines[1]] : [lines[1]]);
	}
	assert.equal((await owner.dispatcher.dispatch(original)).status, "cancelled");
	await f.suspend();
	let event = await f.resume();
	assert.deepEqual(
		f.current().results,
		written ? [value, f.ledger[2]] : [value],
	);
	if (stage === "authorization") {
		assert.equal((await owner.dispatcher.dispatch(event)).status, "stale");
		assert.equal(await owner.isCurrent(event), false);
		event = await f.resume();
	}
	if (append && !written) {
		assert.deepEqual(event.calls, [fern]);
		await f.suspend();
		event = await f.resume();
		assert.equal(await owner.isCurrent(event), true);
		const report = await owner.dispatcher.dispatch(event);
		assert.equal(report.status, "complete");
		assert.deepEqual(
			f.journal.load("replacement", 1).entries[0].result,
			f.ledger[2],
		);
		event = await send(owner, {
			...position(event),
			kind: "results",
			results: report.results,
		});
	}
	if (stage === "delivery") {
		assert.equal(event.text, observed);
		expire();
		assert.equal(await owner.isCurrent(event), false);
		assert.equal(await owner.retryDelivery(event.runId), undefined);
		event = await f.resume();
	}
	if (stage === "receipt") {
		f.ledger[2] = renewed(f.ledger[2]);
		assert.equal(await owner.isCurrent(event), false);
		assert.equal(await owner.retryDelivery(event.runId), undefined);
		const waiting = await f.resume();
		assert.equal(waiting.kind, "unresolved");
		assert.deepEqual(waiting.request.call, fern);
		f.host.proof = f.ledger[2];
		event = await send(owner, {
			...position(waiting),
			kind: "retryReceipt",
			request: waiting.request,
		});
		assert.equal(
			f.journal.load("replacement", Number(accepted)).userRetries,
			1,
		);
		assert.deepEqual(f.lookups, [fern.id]);
	}
	const expected = append ? full : stage === "fresh" ? observed : baseline;
	assert.equal(event.text, expected);
	assert.equal((await owner.retryDelivery(event.runId)).text, expected);
	assert.equal(await owner.isCurrent(event), true);
	const again = await send(createAssignment(f.options), {
		...replace(event, "List only the lines we have."),
		nextRunId: "again",
	});
	assert.equal(again.text, append ? full : baseline);
	assert.deepEqual(
		f.ledger.map((result) => result.call),
		append ? [...lines, fern] : lines,
	);
	assert.equal(reads, 1);
}

async function pendingReading(split, direct, stage) {
	const f = await correctedNotebook("stored", split, undefined, guide.tools);
	if (direct) delete f.options.engine;
	const read = { ...fact, runId: "replacement" };
	const fresh = {
		...read,
		call: { ...read.call, id: "updated" },
		outcome: { kind: "value", value: "The ridge trail is 8 km." },
	};
	const fern = { ...lines[0], id: "fern", arguments: { text: "Fern" } };
	const grants = [];
	const outstanding = stage === "missing" || stage === "receipt";
	const handler = f.options.recovery.handlers()[0];
	if (stage === "missing") {
		const write = handler.execute;
		handler.execute = async (request) => {
			await write(request);
		};
	}
	handler.authorize = ({ call }, signal) => {
		grants.push(call);
		if (stage !== "partial" || grants.length > 2) return signal;
	};
	const reader = {
		tool: guide.tools[0],
		authorize({ call }, signal) {
			grants.push(call);
			return signal;
		},
		execute({ call }) {
			f.host.alternate = call.id === read.call.id ? read : fresh;
			return f.host.alternate;
		},
	};
	f.options.recovery.handlers = () => [handler, reader];
	f.options.applies = () => stage !== "isolated" && stage !== "receipt";
	const calls = stage === "last" ? [fern, read.call] : [read.call, fern];
	const answer = f.options.applies() ? "Iris 1, Moss 2, Fern 3." : "Fern 3.";
	let first = true;
	f.options.model = async function* (turn, _, context) {
		if (first) {
			first = false;
			yield { kind: "calls", calls };
			return;
		}
		assert.deepEqual(
			turn.results.filter((r) => r.outcome.kind === "effect"),
			f.ledger.slice(2),
		);
		assert.ok(!turn.results.some((r) => r.call.id === read.call.id));
		if (context) assert.ok(!JSON.stringify(context.messages).includes("7 km"));
		if (f.ledger.length === 2) yield { kind: "calls", calls: [fern] };
		else if (stage === "refresh" && turn.results.length === 1)
			yield { kind: "calls", calls: [fresh.call] };
		else {
			if (stage === "refresh") assert.deepEqual(turn.results.at(-1), fresh);
			yield {
				kind: "candidate",
				text: stage === "refresh" ? answer + " 8 km." : answer,
			};
		}
	};
	const owner = createAssignment(f.options);
	let pending = await send(
		owner,
		replace(f.current(), "Append Fern and report the trail length if known."),
	);
	const report = await owner.dispatcher.dispatch(pending);
	assert.equal(
		report.status,
		stage === "partial"
			? "needs_approval"
			: stage === "missing"
				? "missing"
				: "complete",
	);
	const original = f.journal.load("replacement", 0);
	if (stage === "handoff") {
		await f.suspend();
		pending = await f.resume();
		assert.deepEqual(pending.pending, calls);
	}
	if (stage === "receipt") f.ledger[2] = renewed(f.ledger[2]);
	else f.host.alternate = undefined;
	if (stage === "submit") {
		await assert.rejects(
			send(owner, {
				...position(pending),
				kind: "results",
				results: report.results,
			}),
			/could not verify/,
		);
	}
	assert.equal(await owner.isCurrent(pending), false);
	for (const method of ["dispatch", "retryDelivery"])
		assert.equal((await owner.dispatcher[method](pending)).status, "stale");
	if (stage !== "handoff") await f.suspend();
	let event = await f.resume();
	if (outstanding) {
		assert.equal(event.kind, "unresolved");
		assert.deepEqual(event.request, { runId: "replacement", call: fern });
		f.host.alternate = undefined;
		event = await f.resume();
		assert.equal(event.kind, "unresolved");
		assert.deepEqual(
			event.evidence,
			stage === "missing" ? f.ledger.slice(0, 2) : [],
		);
		f.host.proof = f.ledger[2];
		event = await send(createAssignment(f.options), {
			...position(event),
			kind: "retryReceipt",
			request: event.request,
		});
	}
	if (stage === "refresh" || stage === "partial") {
		assert.deepEqual(event.calls, [stage === "refresh" ? fresh.call : fern]);
		await f.suspend();
		event = await f.resume();
		const back = createAssignment(f.options);
		const next = await back.dispatcher.dispatch(event);
		assert.equal(next.status, "complete");
		event = await send(back, {
			...position(event),
			kind: "results",
			results: next.results,
		});
	}
	assert.equal(event.text, stage === "refresh" ? answer + " 8 km." : answer);
	assert.equal((await owner.retryDelivery(event.runId)).text, event.text);
	const batch = f.journal.load("replacement", 0);
	if (outstanding) {
		assert.deepEqual(f.current().results, [read, f.ledger[2]]);
		assert.equal(batch.userRetries, 1);
		assert.deepEqual(batch.entries[1].result, f.ledger[2]);
	} else {
		assert.deepEqual(
			f.current().results.slice(0, report.results.length),
			report.results,
		);
		assert.deepEqual(batch, original);
	}
	assert.deepEqual(
		f.ledger.map((r) => r.call),
		[...lines, fern],
	);
	assert.deepEqual(
		grants,
		stage === "refresh"
			? [...calls, fresh.call]
			: stage === "partial"
				? [...calls, fern]
				: calls,
	);
	assert.deepEqual(
		f.lookups,
		stage === "missing" ? [fern.id, fern.id] : outstanding ? [fern.id] : [],
	);
}

async function acceptedReading(direct, stage) {
	const f = await correctedNotebook("stored", false, undefined, guide.tools);
	if (direct) delete f.options.engine;
	const read = { ...fact, runId: "replacement" };
	f.host.alternate = read;
	const reader = {
		tool: guide.tools[0],
		authorize: (_, signal) => signal,
		execute: () => read,
	};
	f.options.recovery.handlers = () => [reader];
	f.options.model = async function* (turn, _, context) {
		if (!turn.results.length && f.host.alternate) {
			yield { kind: "calls", calls: [read.call] };
			return;
		}
		const known = turn.results.length > 0;
		if (context)
			assert.equal(JSON.stringify(context.messages).includes("7 km"), known);
		if (stage === "candidate") f.host.alternate = undefined;
		yield { kind: "candidate", text: known ? "7 km" : "Length unknown" };
	};
	const owner = createAssignment(f.options);
	const event = await f.correct();
	const report = await owner.dispatcher.dispatch(event);
	const command = {
		...position(event),
		kind: "results",
		results: report.results,
	};
	let result;
	if (stage === "suspended") {
		const stream = owner.run(command);
		assert.equal((await stream.next()).value.kind, "accepted");
		await stream.return();
		await f.suspend();
		f.host.alternate = undefined;
		result = await f.resume();
	} else result = await send(owner, command);
	if (stage === "delivery") {
		assert.equal(result.text, "7 km");
		f.host.alternate = undefined;
		assert.equal(await owner.isCurrent(result), false);
		assert.equal(await owner.retryDelivery(result.runId), undefined);
		result = await f.resume();
	}
	assert.equal(result.text, "Length unknown");
	assert.equal((await owner.retryDelivery(result.runId)).text, result.text);
	assert.deepEqual(f.current().results, [read]);
	assert.equal(f.ledger.length, 2);
}

async function pendingStop(kind, outcome, engine) {
	const store = assignments();
	const journal = records((record) => [record.runId, record.offset]);
	const commit = store.commit;
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	const saving = Promise.withResolvers();
	const ack = Promise.withResolvers();
	const rejected = outcome === "rejected" || outcome === "failed";
	const after = outcome === "failed";
	store.commit = (next, prior) => {
		if (!["suspended", "cancelled"].includes(next.current.status))
			return commit(next, prior);
		if (!rejected) assert.equal(commit(next, prior), true);
		saving.resolve();
		return ack.promise.then(() => {
			if (outcome === "lost" || after) throw new Error("No acknowledgement");
			return !rejected;
		});
	};
	const fern = { ...lines[0], arguments: { text: "Fern" } };
	const ledger = [];
	let grants = 0;
	const pause = async (signal) => {
		entered.resolve(AbortSignal.any([signal]));
		await release.promise;
	};
	const handler = {
		tool: notebook.tools[0],
		async authorize(_, signal) {
			grants++;
			if (outcome === "rejected" && grants === 1) await pause(signal);
			return signal;
		},
		async execute(request, { signal }) {
			if (!after) await pause(signal);
			signal.throwIfAborted();
			const receipt = {
				...request,
				outcome: { kind: "effect", receipt: { line: ledger.length + 1 } },
			};
			ledger.push(receipt);
			if (after) await pause(signal);
			return receipt;
		},
	};
	const owner = createAssignment({
		assignmentId: "book",
		store,
		engine,
		recovery: { journal, handlers: () => [handler], read: () => ledger[0] },
		applies: () => false,
		verifyResult: (result) => isDeepStrictEqual(result, ledger[0]),
		async *model(turn) {
			if (turn.results.length) yield { kind: "candidate", text: "Fern 1" };
			else
				yield { kind: "calls", calls: turn.runId === "notes" ? lines : [fern] };
		},
	});
	const calls = await send(owner, notebook);
	const event = await send(owner, replace(calls, "Only append Fern."));
	const original = store.load("book");
	const running = owner.dispatcher.dispatch(event);
	const signal = await entered.promise;
	const stop = send(owner, { ...position(event), kind });
	await saving.promise;
	assert.equal(signal.aborted, true);
	release.resolve();
	assert.equal((await running).status, "cancelled");
	assert.equal(ledger.length, after ? 1 : 0);
	ack.resolve();
	if (rejected) {
		await assert.rejects(stop);
		assert.deepEqual(store.load("book"), original);
		const report = await owner.dispatcher.dispatch(event);
		assert.equal(report.status, "complete");
		assert.equal(grants, after ? 1 : 2);
		assert.deepEqual(
			ledger.map((item) => item.call),
			[fern],
		);
		assert.equal(
			(
				await send(owner, {
					...position(event),
					kind: "results",
					results: report.results,
				})
			).text,
			"Fern 1",
		);
	} else {
		assert.equal(
			(await stop).kind,
			kind === "cancel" ? "cancelled" : "suspended",
		);
		assert.equal(await owner.isCurrent(event), false);
		assert.equal(grants, 1);
	}
}

if (!process.argv[2]) {
	for (const split of [false, true])
		for (const direct of [false, true])
			for (const stage of [
				"submit",
				"restart",
				"handoff",
				"isolated",
				"receipt",
				"missing",
				"refresh",
				"last",
				"partial",
			])
				await pendingReading(split, direct, stage);

	for (const stage of ["candidate", "suspended", "delivery"]) {
		await acceptedReading(true, stage);
		await acceptedReading(false, stage);
	}
	for (const kind of ["suspend", "cancel"])
		for (const outcome of ["saved", "lost", "rejected", "failed"]) {
			await pendingStop(kind, outcome);
			await pendingStop(kind, outcome, makeEngine());
		}
	for (const split of [false, true])
		for (const stage of [
			"before",
			"written",
			"authorization",
			"fresh",
			"candidate",
			"progress",
			"saving",
			"delivery",
			"receipt",
		]) {
			for (const accepted of [false, true]) {
				await mixedRecovery(split, false, stage, accepted);
				await mixedRecovery(split, true, stage, accepted);
			}
		}
	for (const stage of ["current", "answer", "correction"])
		for (const cancel of [false, true]) {
			await stopSelection(stage, cancel);
			await stopSelection(stage, cancel, makeEngine());
		}
	for (const split of [false, true]) {
		for (const direct of [false, true])
			for (const stage of [
				"candidate",
				"save",
				"progress",
				"calls",
				"delivery",
			])
				await expiredGuide(split, direct, stage);
		for (const accepted of [false, true])
			for (const occurred of [false, true])
				for (const stage of [
					"correct",
					"proposal",
					"worker",
					"delivery",
					"rejected",
					"acknowledgement",
					"expired",
				])
					await lateConfirmation(split, accepted, occurred, stage);
	}
	for (const split of [false, true])
		for (const stage of [
			"ready",
			"partial",
			"lost",
			"live",
			"accepted",
			"before",
			"held",
			"lostAck",
			"failedAck",
			"second",
			"suspended",
		]) {
			await replacementOperations(split, stage);
			await replacementOperations(split, stage, true);
		}
	for (const split of [false, true]) {
		await proofDuringInspection(split);
		for (const kind of ["failed", "denied"])
			await retryNegativeRead(split, kind);
		for (const stage of [
			"wait",
			"permission",
			"local",
			"starting",
			"claim",
			"restart",
			"saveCalls",
			"saveAnswer",
			"acknowledge",
			"answer",
		]) {
			await lateProposal(split, stage);
			await lateProposal(split, stage, true);
		}
	}
	for (const split of [false, true]) {
		await deliveredWhileSuspended(split);
		await savingWait(split, "arrives");
		await savingWait(split, "expires");
		for (const kind of ["reject", "mismatch"]) {
			await rejectedCheck(split, kind, false);
			await rejectedCheck(split, kind, true);
		}
		for (const stage of ["progress", "candidate", "calls"]) {
			await pendingProposal(split, stage, false);
			await pendingProposal(split, stage, true);
		}
		for (const kind of ["failed", "denied"])
			for (const order of [
				"paused",
				"repeat",
				"before",
				"during",
				"competing",
				"negative-last",
				"reverse",
				"stored",
				"accepted",
			])
				await negativeReceipt(split, kind, order);
		for (const change of [
			"arrival",
			"expired",
			"fresh",
			"missing",
			"cancel",
			"rejected",
		])
			await retryBoundary(split, change);
	}
	for (const outcome of ["saved", "lost", "false", "reject", "throw"]) {
		await correctionSave(outcome);
		await correctionSave(outcome, true);
		await correctionSave(outcome, true, "grant", true);
		await correctionSave(outcome, true, "after", true);
	}
	for (const split of [false, true]) {
		await interruptedRetry(split);
		await lateFailure(split, "lost", false, 5);
		await lateFailure(split, "failed", true);
		await failedReceiptSave(split, false);
		await failedReceiptSave(split, true);
		for (const outcome of ["false", "lost"])
			await journalAcknowledgement(split, "count", outcome);
		for (const stage of ["lost", "stored", "accepted"])
			for (const outcome of ["false", "lost", "reject", "fail"])
				await journalAcknowledgement(split, stage, outcome);
		for (const stage of ["lost", "stored", "accepted"])
			await targetedRetry(split, stage);
		for (const source of ["read", "lookup"])
			await proofDuringCheck(split, source);
		for (const kind of ["lost", "rejected", "malformed"]) {
			await lateFailure(split, kind, false);
			await lateFailure(split, kind, true);
		}
	}
	for (const outcome of [
		{ kind: "value", value: "Moss" },
		{ kind: "denied", reason: "Declined" },
		{ kind: "failed", reason: "Unavailable" },
	])
		await unverifiedReply(outcome);
	await receiptContention(5, false);
	await receiptContention(0, true);
	await receiptContention(3, true);
	await interruptedLookup();
	for (const stage of ["missing", "expired", "both", "lookup-first"])
		await competingReceipts(stage);
	for (const split of [false, true]) {
		await displacedWait(false, split);
		await displacedWait(true, split);
	}
	for (const stage of ["stored", "accepted"]) {
		await renewedReceipt(stage, "read");
		await renewedReceipt(stage, "lookup");
		await renewedReceipt(stage, "expired", true);
	}
	await competingCommits();
	await evidenceFilter("accepted");
	await evidenceFilter("journal");
	await waitingRetry();
	for (const stage of [
		"permission",
		"reservation",
		"release",
		"before",
		"after",
	])
		await localSupersession(stage);
	for (const first of ["original", "replacement"]) {
		await race(first);
		await race(first, makeEngine());
	}
	await independent(false);
	await independent(true);
	for (const stage of [
		"grant",
		"late",
		"read",
		"missing",
		"overlap",
		"retry",
		"expired",
	])
		await notebookRace(stage);
}

const interrupted = 27;
async function restart(stage) {
	const store = {
		load: () => load("assignment.json"),
		commit(next, previous) {
			if ((store.load()?.revision ?? 0) !== previous) return false;
			save("assignment.json", next);
			if (next.current.status === "answered") process.exit(interrupted);
			return true;
		},
	};
	const entered = Promise.withResolvers();
	const hold = Promise.withResolvers();
	const owner = createAssignment({
		assignmentId: "hike",
		store,
		engine: makeEngine(),
		applies: () => true,
		verifyResult: (r) => isDeepStrictEqual(r, fact),
		async *model(turn) {
			save("requests.json", [...(load("requests.json") ?? []), turn.runId]);
			if (turn.runId === guide.runId) {
				if (!turn.results.length) {
					yield { kind: "calls", calls: [fact.call] };
					return;
				}
				entered.resolve();
				await hold.promise;
				yield { kind: "candidate", text: draft };
				return;
			}
			assert.equal(stage, "answer");
			assert.ok(turn.input.endsWith(correction));
			assert.deepEqual(turn.evidence, [fact]);
			yield { kind: "candidate", text: answer };
		},
	});
	if (stage === "correction") {
		const initial = await send(owner, guide);
		void send(owner, {
			...position(initial),
			kind: "results",
			results: [fact],
		});
		await entered.promise;
		const stream = owner.run(replace(store.load().current));
		const first = await stream.next();
		assert.equal(first.value.kind, "started");
		process.exit(interrupted);
	}
	const saved = store.load();
	assert.deepEqual(saved.previous[0].results, [fact]);
	assert.ok(saved.previous[0].checkpoint);
	assert.ok(saved.current.input.endsWith(correction));
	if (stage === "answer") {
		const suspended = await send(owner, {
			...position(saved.current),
			kind: "suspend",
		});
		const paused = store.load();
		save("assignment.json", {
			...paused,
			current: { ...paused.current, checkpoint: saved.previous[0].checkpoint },
		});
		const resume = { ...position(suspended), kind: "resume" };
		await assert.rejects(send(owner, resume), /checkpoint/);
		save("assignment.json", paused);
		await send(owner, resume);
		assert.fail("Expected interruption before delivery");
	}
	const savedAnswer = await owner.retryDelivery("replacement");
	assert.equal(savedAnswer.kind, "saved");
	assert.equal(savedAnswer.text, answer);
	assert.equal((await owner.retryDelivery(guide.runId)).kind, "superseded");
	assert.deepEqual(store.load(), saved);
	assert.deepEqual(load("requests.json"), [
		guide.runId,
		guide.runId,
		"replacement",
	]);
}
if (process.argv[2]) await restart(process.argv[2]);
else {
	const cwd = mkdtempSync(join(tmpdir(), "corrected guide "));
	try {
		for (const stage of ["correction", "answer", "delivery"]) {
			const child = spawnSync(process.execPath, [process.argv[1], stage], {
				cwd,
				encoding: "utf8",
			});
			assert.ifError(child.error);
			assert.equal(
				child.status,
				stage === "delivery" ? 0 : interrupted,
				child.stderr,
			);
		}
		console.log(
			"Corrected guide restored twice, one replacement model request",
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}
