import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import {
	inspectionActions,
	inspectCommand,
} from "../src/inspection-command.ts";
import {
	lastRequest,
	measurements,
	recordRun,
	recordSummary,
	savePreparation,
} from "../src/inspection-store.ts";
import {
	activeInspection,
	Inspection,
	measuredConnection,
	measuredModel,
	reportUsage,
} from "../src/inspection.ts";
import { describeRun, describeUsage } from "../src/inspection-view.ts";
import {
	runHost,
	type Host,
	type HostRequest,
	type MaintenanceReport,
} from "../src/host.ts";
import { createHarness } from "../src/index.ts";
import { createDispatcher } from "../src/tools.ts";
import type { RunState } from "../src/index.ts";
import type { Event, ToolResult, Turn } from "../src/index.ts";

const privateWord = "private-service-message";
const call = {
	id: privateWord,
	name: privateWord,
	arguments: { key: privateWord },
};
const position = { version: 1, revision: 1, runId: privateWord } as const;
const result: ToolResult = {
	runId: position.runId,
	call,
	outcome: { kind: "effect", receipt: { note: privateWord } },
};
const turn: Turn = {
	...position,
	input: privateWord,
	instructions: privateWord,
	tools: [],
	results: [],
};
const start: HostRequest = {
	kind: "start",
	input: privateWord,
	runId: privateWord,
};
const answer: Event = { ...position, kind: "candidate", text: privateWord };
const signal = new AbortController().signal;

function directory(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "inspection "));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const project = join(directory, "project");
	mkdirSync(project);
	return { directory, project };
}

function host(
	run: Host["harness"]["run"],
	dispatch: Host["dispatcher"]["dispatch"] = async () => {
		throw new Error("Unexpected tool dispatch");
	},
): Host {
	return {
		harness: { run },
		dispatcher: { discover: () => [], dispatch },
	};
}

test("the shell and terminal read the same project request without replay or usage", async (t) => {
	const scope = directory(t);
	const options = { ...scope, session: "first" };
	const alternate = { ...scope, session: "second" };
	assert.equal(lastRequest(scope), undefined);
	assert.deepEqual(readdirSync(scope.directory), ["project"]);
	let opened = 0;
	const model = measuredModel(async function* () {
		opened++;
		reportUsage({ totalTokens: opened, cost: 0 });
		yield { kind: "candidate", text: privateWord };
	});
	const target = host(async function* (command) {
		for await (const reply of model(turn, signal))
			yield { ...position, ...reply, runId: command.runId };
	});
	await recordRun(options, target, start);
	await recordRun(alternate, target, start);
	const expected = describeRun(lastRequest(scope));
	assert.match(expected, /2 tokens/);
	assert.match(expected, /Cost 0/);
	const lines: string[] = [];
	const output = {
		log: (text: string) => lines.push(text),
		error: (text: string) => assert.fail(text),
	};
	assert.equal(inspectCommand(["--last"], output, scope), 0);
	const shell = {
		options: scope,
		session: { id: alternate.session },
		present: (text: string) => lines.push(text),
		show: (text: string) => assert.fail(text),
	};
	inspectionActions[0].run(shell, "");
	assert.deepEqual(lines, [expected, expected]);
	inspectionActions[1].run(shell, "");
	assert.equal(lines.at(-1), describeUsage(measurements(alternate)));
	assert.match(describeRun(lastRequest(options)), /1 token/);
	assert.equal(opened, 2);
	assert.doesNotMatch(lines.join(" "), /private-service-message/);
	assert.doesNotMatch(
		JSON.stringify(measurements(options)),
		/private-service-message/,
	);
	assert.equal(
		lastRequest({ ...options, project: scope.directory }),
		undefined,
	);
});

test("a manual summary counts once and leaves the preceding request available", async (t) => {
	const scope = { ...directory(t), session: "summarize" };
	const caller = host(async function* () {
		yield answer;
	});
	await recordRun(scope, caller, start);
	const previous = lastRequest(scope);
	const model = measuredModel(async function* () {
		reportUsage({ totalTokens: 11, cost: 0.3 });
		yield { kind: "candidate", text: privateWord };
	});
	await recordSummary(scope, signal, async () => {
		for await (const reply of model(turn, signal, {
			messages: [],
			purpose: "compaction",
			contextTokens: 1000,
			outputTokens: 100,
			toolChoice: "none",
		}))
			assert.equal(reply.text, privateWord);
	});
	assert.deepEqual(lastRequest(scope), previous);
	assert.match(describeUsage(measurements(scope)), /11 tokens/);
	assert.match(describeUsage(measurements(scope)), /Cost 0\.3/);
});

for (const phase of ["resume", "failed", "cancelled", "manual"] as const) {
	test(`a late summary price follows its measured call after ${phase}`, async (t) => {
		const scope = { ...directory(t), session: phase };
		const release = Promise.withResolvers<void>();
		const received = Promise.withResolvers<void>();
		const connection = measuredConnection(async function* () {
			reportUsage({ totalTokens: 3 });
			yield { kind: "candidate", text: privateWord };
		});
		const model = measuredModel(async function* (...args) {
			reportUsage({ inputTokens: 2 });
			yield* connection(...args);
			release.promise.then(() => {
				reportUsage({ cost: 0.28 });
				reportUsage({ cost: 0.28 });
				received.resolve();
			});
		});
		async function summarize() {
			for await (const reply of model(turn, signal, {
				messages: [],
				purpose: "compaction",
				contextTokens: 2048,
				outputTokens: 384,
				toolChoice: "none",
			}))
				assert.equal(reply.text, privateWord);
		}
		const preparation = new Inspection();
		if (phase === "manual") await recordSummary(scope, signal, summarize);
		else await preparation.observe(summarize);
		if (phase === "resume") {
			const target = host(
				async function* (command) {
					if (command.kind === "start")
						yield { ...position, kind: "calls", calls: [call] };
					else {
						yield { ...position, kind: "resumed", pending: [] };
						yield answer;
					}
				},
				async () => ({ status: "needs_approval", results: [] }),
			);
			await recordRun({ ...scope, preparation }, target, start);
			await recordRun(scope, target, { ...position, kind: "resume" });
			assert.equal(lastRequest(scope)?.resumes, 1);
		} else if (phase !== "manual") {
			await savePreparation({ ...scope, preparation }, phase);
			assert.equal(measurements(scope)[0].outcome, phase);
		}
		const before = measurements(scope);
		assert.equal(before.length, 1);
		assert.equal(before[0].requests.length, 1);
		const [summary] = before[0].requests;
		assert.equal(summary.purpose, "summary");
		assert.deepEqual(summary.usage, { inputTokens: 2, totalTokens: 3 });
		release.resolve();
		await received.promise;
		summary.usage = { ...summary.usage, cost: 0.28 };
		assert.deepEqual(measurements(scope), before);
		if (phase !== "resume") assert.equal(lastRequest(scope), undefined);
	});
}

test("a missing notebook reply, restart and verified lookup leave two attempts and two lines", async (t) => {
	const scope = { ...directory(t), session: "book" };
	const second = { ...call, id: "second" };
	const pair = [call, second];
	const results = [result, { ...result, call: second }];
	const lines: string[] = [];
	const service = host(
		async function* (command) {
			if (command.kind === "start")
				yield { ...position, kind: "calls", calls: pair };
			else if (command.kind === "resume")
				yield { ...position, kind: "resumed", pending: pair };
			else if (command.kind === "results") {
				yield { ...position, kind: "accepted", results };
				yield answer;
			}
		},
		async (event) => {
			const inspection = activeInspection();
			assert.ok(inspection);
			if (event.kind === "calls") {
				for (const [index, line] of ["Iris", "Moss"].entries()) {
					inspection.permission(index, "allowed");
					const done = inspection.attempt(index);
					lines.push(line);
					done(index === 0);
				}
				inspection.verified(results[0]);
				return {
					status: "missing",
					results: [result],
					failures: [{ index: 1, reason: "missing" }],
					assisted: false,
					userConfirmations: 0,
					userRetries: 0,
				};
			}
			inspection.recoveryReply(1, "lookup")();
			return { status: "complete", results };
		},
	);
	const options = {
		notebook: () => ({
			lines: lines.length,
			repeats: lines.length - new Set(lines).size,
		}),
	};
	await recordRun(scope, service, start, options);
	const interrupted = describeRun(lastRequest(scope));
	assert.match(interrupted, /2 attempts/);
	assert.match(interrupted, /1 verified write/);
	assert.match(interrupted, /reply missing/);
	await recordRun(scope, service, { ...position, kind: "resume" }, options);
	assert.deepEqual(lines, ["Iris", "Moss"]);
	const text = describeRun(lastRequest(scope));
	assert.match(text, /2 attempts/);
	assert.match(text, /2 verified writes/);
	assert.match(text, /2 lines {2}0 repeated writes/);
	assert.match(text, /first failure, reply missing/);
	assert.match(text, /recovered by checking the service/);
	assert.equal(measurements(scope).length, 1);
	assert.doesNotMatch(
		JSON.stringify(measurements(scope)),
		/private-service-message/,
	);
});

test("a denial is not execution and a user confirmation is not a service receipt", async (t) => {
	const scope = { ...directory(t), session: "request" };
	for (const denied of [true, false]) {
		const outcome = denied
			? { kind: "denied" as const, reason: privateWord }
			: {
					kind: "value" as const,
					value: { confirmedBy: "user", occurred: true },
				};
		const results = [{ ...result, outcome }];
		const target = host(
			async function* (command) {
				if (command.kind === "start")
					yield { ...position, kind: "calls", calls: [call] };
				else {
					yield { ...position, kind: "accepted", results };
					yield answer;
				}
			},
			async () => {
				const observer = activeInspection();
				assert.ok(observer);
				if (denied) observer.permission(0, "denied");
				else observer.confirmation(0, true);
				return { status: "complete", results };
			},
		);
		await recordRun({ ...scope, session: String(denied) }, target, start, {
			evidence: {
				results,
				expected: [{ name: call.name, arguments: call.arguments }],
			},
		});
		const text = describeRun(
			lastRequest({ ...scope, session: String(denied) }),
		);
		assert.match(text, /0 attempts {2}0 reads {2}0 verified writes/);
		assert.match(
			text,
			denied ? /Permission was denied/ : /you confirmed it happened/,
		);
		assert.doesNotMatch(text, /private-service-message/);
	}
});

test("empty or invalid command lines do not open profiles or repeat untrusted text", (t) => {
	const scope = directory(t);
	const output = {
		log: (text: string) => assert.fail(text),
		error: (text: string) =>
			assert.doesNotMatch(text, /private-service-message/),
	};
	for (const args of [
		[],
		["--last", "--last"],
		["--last", privateWord],
		["--last", "--host", privateWord],
		["--project", ""],
		["--last", "notebook", "--project", "."],
	])
		assert.equal(inspectCommand(args, output, scope), 2);
	assert.deepEqual(readdirSync(scope.directory), ["project"]);
});

test("the first measured request in an older conversation does not imply complete usage", async (t) => {
	const scope = { ...directory(t), session: "earlier", previousTurns: 2 };
	const model = measuredModel(async function* () {
		reportUsage({ totalTokens: 8, cost: 0.07 });
		yield { kind: "candidate", text: privateWord };
	});
	const target = host(async function* () {
		for await (const reply of model(turn, signal))
			yield { ...position, ...reply };
	});
	await recordRun(scope, target, start);
	assert.doesNotMatch(describeRun(lastRequest(scope)), /partial/);
	const total = describeUsage(measurements(scope));
	assert.match(total, /8 tokens .*partial/);
	assert.match(total, /Cost 0\.07 .*partial/);
});

test("permission, evidence and delivery hold the answer while later work keeps its own clock and bill", async (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const scope = { ...directory(t), session: "current" };
	const gate = () => ({
		started: Promise.withResolvers<void>(),
		permit: Promise.withResolvers<void>(),
		async wait() {
			this.started.resolve();
			await this.permit.promise;
		},
	});
	const permission = gate();
	const verify = gate();
	const deliver = gate();
	const title = gate();
	const summary = gate();
	const reports: MaintenanceReport[] = [];
	const completed = Promise.withResolvers<void>();
	const ledger: number[] = [];
	let saved: RunState | undefined;
	const store = {
		load: () => saved,
		commit(next: RunState) {
			saved = next;
			return true;
		},
	};
	const tool = {
		tool: {
			name: call.name,
			description: "Save this line.",
			schema: { type: "object" },
		},
		async authorize(_request: unknown, access: AbortSignal) {
			await permission.wait();
			return access;
		},
		execute() {
			now += 11;
			ledger.push(now);
			return result;
		},
	};
	const adapter = measuredModel(async function* () {
		reportUsage({ totalTokens: 7 });
		yield { kind: "candidate", text: privateWord };
	});
	const owner: Host = {
		harness: createHarness({
			store,
			async *model({ results }) {
				now += 7;
				reportUsage({ totalTokens: 10, cost: 0.05 });
				yield { kind: "progress", text: privateWord };
				if (!results.length) yield { kind: "calls", calls: [call] };
				else yield { kind: "candidate", text: "Saved." };
			},
			async verifyResult(receipt) {
				assert.deepEqual(receipt, result);
				await verify.wait();
				now += 2;
				return true;
			},
		}),
		dispatcher: createDispatcher({ store, handlers: () => [tool] }),
		maintenance: [
			{
				after: "start",
				owner: "reply",
				purpose: "title",
				authorize: (_, signal) => signal,
				async run(_, { reportUsage }) {
					await title.wait();
					now += 40;
					ledger.push(now);
					reportUsage({
						totalTokens: 4,
						cacheWriteTokens: 2,
						uncachedTokens: 1,
					});
					reportUsage({ cost: 0.02 });
					reportUsage({ cost: 0.02 });
					throw new Error(privateWord);
				},
			},
			{
				after: "answer",
				owner: "independent",
				signal,
				purpose: "summary",
				authorize: (_, signal) => signal,
				async run(request, { signal, reportUsage }) {
					await summary.wait();
					if (request.kind === "candidate") request.text = privateWord;
					now += 20;
					ledger.push(now);
					for await (const reply of adapter(turn, signal)) {
						assert.equal(reply.kind, "candidate");
					}
					reportUsage({ cost: 0.03 });
				},
			},
		],
	};
	let answered = false;
	const response = recordRun(scope, owner, start, {
		async onEvent(event) {
			if (event.kind !== "candidate") return;
			ledger.push(now);
			await deliver.wait();
			now += 17;
			ledger.push(now);
		},
		onMaintenance(report) {
			reports.push(report);
			if (reports.length === 2) completed.resolve();
			throw new Error(privateWord);
		},
	}).then((result) => {
		answered = true;
		return result;
	});
	await Promise.all([permission.started.promise, title.started.promise]);
	assert.equal(ledger.length, 0);
	for (const check of [permission, verify, deliver]) {
		await check.started.promise;
		assert.equal(answered, false);
		assert.equal(lastRequest(scope)?.stableAnswer, undefined);
		check.permit.resolve();
	}
	const reply = await response;
	assert.equal(reply.kind, "candidate");
	assert.equal(reply.text, "Saved.");
	await summary.started.promise;
	const first = lastRequest(scope);
	assert.equal(first?.reply, 18);
	assert.equal(first?.accepted, 20);
	assert.equal(first?.firstAnswer, 27);
	assert.equal(first?.stableAnswer, 44);
	assert.equal(first?.elapsed, 44);
	assert.equal(first?.maintenance?.length, 2);
	assert.deepEqual(ledger, [18, 27, 44]);
	assert.match(describeUsage(measurements(scope)), /20 tokens/);
	assert.doesNotMatch(describeRun(first), /Maintenance finished/);
	const next = host(async function* () {
		yield { ...answer, runId: "next" };
	});
	await recordRun(scope, next, { ...start, runId: "next" });
	const recent = lastRequest(scope);
	title.permit.resolve();
	await new Promise<void>((resolve) => setImmediate(resolve));
	summary.permit.resolve();
	await completed.promise;
	assert.deepEqual(ledger, [18, 27, 44, 84, 104]);
	assert.equal(reply.text, "Saved.");
	assert.deepEqual(
		reports.map(({ result, elapsed, usage }) => [
			result,
			elapsed,
			usage.length,
		]),
		[
			["failed", 84, 1],
			["completed", 104, 1],
		],
	);
	const records = measurements(scope);
	assert.equal(records.length, 2);
	assert.deepEqual(lastRequest(scope), recent);
	assert.equal(records[0].elapsed, 44);
	assert.equal(records[0].outcome, "answered");
	assert.match(describeRun(records[0]), /Maintenance finished 104 ms/);
	assert.match(describeRun(records[0]), /Model wait 14 ms/);
	const usage = describeUsage(records);
	assert.match(usage, /4 model requests/);
	assert.match(usage, /31 tokens/);
	assert.match(usage, /2 written to cache/);
	assert.match(usage, /1 uncached/);
	assert.match(usage, /Cost 0\.15/);
	assert.doesNotMatch(JSON.stringify(records), /private-service-message/);
});

test("a missing confirmation or rejected delivery never starts work for an answer", async (t) => {
	const scope = { ...directory(t), session: "noanswer" };
	const owner = host(async function* ({ runId }) {
		yield { ...answer, runId };
	});
	let starts = 0;
	owner.maintenance = [
		{
			owner: "reply",
			purpose: "summary",
			after: "answer",
			authorize: (_, signal) => signal,
			run() {
				starts++;
			},
		},
	];
	await recordRun(scope, owner, start, {
		evidence: { expected: [call], results: [] },
	});
	assert.equal(lastRequest(scope)?.outcome, "unresolved");
	assert.equal(lastRequest(scope)?.firstAnswer, undefined);
	await assert.rejects(
		recordRun(
			scope,
			owner,
			{ ...start, runId: "other" },
			{
				onEvent() {
					throw new Error("delivery failed");
				},
			},
		),
		/delivery failed/,
	);
	assert.equal(lastRequest(scope)?.stableAnswer, undefined);
	owner.expectedEffects = () => [call];
	await runHost(owner, start);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(starts, 0);
});

test("obsolete candidates and progress cannot deliver or start an old summary", async () => {
	const owner = host(async function* () {
		yield { ...position, kind: "started", revision: 3 };
		yield { ...answer, revision: 4, runId: "old" };
		yield { ...position, revision: 2, kind: "progress", text: privateWord };
		yield { ...answer, revision: 2 };
		yield { ...answer, revision: 4, text: "Current" };
	});
	const delivered: string[] = [];
	const summaries: string[] = [];
	owner.maintenance = [
		{
			owner: "reply",
			after: "answer",
			purpose: "summary",
			authorize: (_, signal) => signal,
			run(request) {
				if (request.kind === "candidate") summaries.push(request.text);
			},
		},
	];
	const result = await runHost(owner, start, {
		onEvent(event) {
			if (event.kind === "candidate" || event.kind === "progress")
				delivered.push(event.text);
		},
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(result.kind, "candidate");
	assert.equal(result.text, "Current");
	assert.deepEqual(delivered, ["Current"]);
	assert.deepEqual(summaries, ["Current"]);
});

test("Stop affects only the reply and an expired grant cannot start the next operation", async () => {
	const stop = new AbortController();
	const separate = new AbortController();
	const revoke = new AbortController();
	const wait = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<void>();
	const owner = host(async function* () {
		yield answer;
	});
	const signals: AbortSignal[] = [];
	const reports: MaintenanceReport[] = [];
	const work = async (_: unknown, { signal }: { signal: AbortSignal }) => {
		signals.push(signal);
		if (signals.length === 2) started.resolve();
		await wait.promise;
	};
	owner.maintenance = [
		{
			after: "answer",
			owner: "reply",
			purpose: "title",
			authorize: (_, signal) => signal,
			run: work,
		},
		{
			after: "answer",
			owner: "independent",
			signal: separate.signal,
			purpose: "maintenance",
			authorize: (_, signal) => signal,
			run: work,
		},
		{
			after: "answer",
			owner: "independent",
			signal,
			purpose: "summary",
			async authorize() {
				await wait.promise;
				return revoke.signal;
			},
			run: work,
		},
	];
	const reply = await runHost(owner, start, {
		signal: stop.signal,
		onMaintenance(report) {
			reports.push(report);
			if (reports.length === 3) finished.resolve();
		},
	});
	assert.equal(reply.kind, "candidate");
	await started.promise;
	stop.abort();
	assert.deepEqual(
		signals.map((access) => access.aborted),
		[true, false],
	);
	separate.abort();
	revoke.abort();
	wait.resolve();
	await finished.promise;
	assert.deepEqual(
		signals.map((access) => access.aborted),
		[true, true],
	);
	assert.deepEqual(reports.map(({ result }) => result).sort(), [
		"cancelled",
		"cancelled",
		"denied",
	]);
	assert.equal(reply.text, privateWord);
});

test("the host keeps late charges separate for failed and cancelled work", async () => {
	const reports: MaintenanceReport[] = [];
	const price: (() => void)[] = [];
	const completed = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const stop = new AbortController();
	const owner = host(async function* () {
		yield answer;
	});
	owner.maintenance = [1, 2].map((tokens) => ({
		after: "answer",
		owner: "reply",
		purpose: "summary",
		authorize: (_, access) => access,
		async run(_, { reportUsage }) {
			if (tokens === 1) reportUsage({ totalTokens: tokens });
			price.push(() => reportUsage({ totalTokens: tokens, cost: tokens / 10 }));
			if (tokens === 1) throw new Error(privateWord);
			started.resolve();
			await release.promise;
		},
	}));
	const result = await runHost(owner, start, {
		signal: stop.signal,
		async onMaintenance(report) {
			reports.push(report);
			Object.freeze(report);
			if (reports.length === 2) completed.resolve();
			throw new Error(privateWord);
		},
	});
	await started.promise;
	stop.abort();
	release.resolve();
	await completed.promise;
	assert.equal(result.kind, "candidate");
	assert.deepEqual(
		reports.map(({ result }) => result),
		["failed", "cancelled"],
	);
	assert.deepEqual(
		reports.map(({ usage }) => usage),
		[[{ totalTokens: 1 }], []],
	);
	const expected = structuredClone(reports);
	for (const [index, report] of expected.entries()) {
		const tokens = index + 1;
		report.usage = [{ totalTokens: tokens, cost: tokens / 10 }];
	}
	for (const send of price.reverse()) {
		send();
		send();
	}
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(reports, expected);
	assert.equal(result.text, privateWord);
});

test("late prices follow the original measured calls in a completed operation", async (t) => {
	const scope = { ...directory(t), session: "prices" };
	const reports: MaintenanceReport[] = [];
	const completed = Promise.withResolvers<void>();
	const callback = Promise.withResolvers<void>();
	const prices = [3, 4].map((tokens) => ({
		tokens,
		release: Promise.withResolvers<void>(),
		received: Promise.withResolvers<void>(),
	}));
	const owner = host(async function* () {
		yield answer;
	});
	owner.maintenance = [
		{
			after: "answer",
			owner: "independent",
			signal,
			purpose: "summary",
			authorize: (_, access) => access,
			async run(_, { reportUsage: charge }) {
				for (const { tokens, release, received } of prices) {
					const model = measuredModel(async function* () {
						reportUsage({ totalTokens: tokens });
						release.promise.then(() => {
							charge({ cost: tokens / 100 });
							charge({ cost: tokens / 100 });
							received.resolve();
						});
						yield { kind: "candidate", text: privateWord };
					});
					for await (const event of model(turn, signal))
						assert.equal(event.kind, "candidate");
				}
			},
		},
	];
	const result = await recordRun(scope, owner, start, {
		onMaintenance(report) {
			reports.push(report);
			completed.resolve();
			return callback.promise;
		},
	});
	assert.equal(result.kind, "candidate");
	await completed.promise;
	const before = lastRequest(scope);
	const initial = structuredClone(reports[0]);
	assert.deepEqual(
		[...initial.usage],
		[{ totalTokens: 3 }, { totalTokens: 4 }],
	);
	assert.ok(before?.maintenance?.[0]);
	for (const [index, { release, received, tokens }] of prices.entries()) {
		release.resolve();
		await received.promise;
		initial.usage[index].cost = tokens / 100;
		before.maintenance[0].requests[index].usage = initial.usage[index];
		assert.deepEqual(reports, [initial]);
		assert.deepEqual(lastRequest(scope), before);
	}
	reports[0].usage[0].cost = 99;
	assert.deepEqual(reports, [initial]);
	assert.deepEqual(lastRequest(scope), before);
	assert.match(describeUsage(measurements(scope)), /7 tokens.*\nCost 0\.07/);
	callback.resolve();
});

async function duringUpdate<T>(directory: string, action: () => T) {
	const file = readdirSync(directory, {
		encoding: "utf8",
		recursive: true,
	}).find((path) => path.endsWith("inspection.sqlite"));
	assert.ok(file);
	const writer = new Worker(
		new URL("./inspection-writer.ts", import.meta.url),
		{
			workerData: join(directory, file),
		},
	);
	const closed = once(writer, "exit");
	try {
		await once(writer, "message");
		writer.postMessage("release");
		return await action();
	} finally {
		const [code] = await closed;
		assert.equal(code, 0);
	}
}

test("a delayed provider receipt survives concurrent inspection and keeps the newer answer current", async (t) => {
	const scope = { ...directory(t), session: "late" };
	const receipt = Promise.withResolvers<void>();
	const reported = Promise.withResolvers<void>();
	const model = measuredModel(async function* () {
		reportUsage({ totalTokens: 6 });
		receipt.promise.then(() => {
			reportUsage({ cost: 0.07 });
			reportUsage({ cost: 0.07 });
			reported.resolve();
		});
		yield { kind: "candidate", text: privateWord };
	});
	await recordRun(
		scope,
		host(async function* () {
			for await (const reply of model(turn, signal))
				yield { ...position, ...reply };
		}),
		start,
	);
	const first = await duringUpdate(scope.directory, () => lastRequest(scope));
	assert.deepEqual(first?.requests[0].usage, { totalTokens: 6 });
	await recordRun(
		scope,
		host(async function* () {
			yield { ...answer, runId: "new" };
		}),
		{ ...start, runId: "new" },
	);
	const second = lastRequest(scope);
	await duringUpdate(scope.directory, () => {
		receipt.resolve();
		return reported.promise;
	});
	const records = await duringUpdate(scope.directory, () =>
		measurements(scope),
	);
	assert.deepEqual(lastRequest(scope), second);
	assert.equal(records[0].stableAnswer, first?.stableAnswer);
	assert.equal(records[0].outcome, "answered");
	assert.equal(records[0].requests.length, 1);
	assert.match(describeUsage(records), /6 tokens\nCost 0\.07/);
});

for (const failed of ["close", "delivery", undefined]) {
	test(`a checked answer waits for cleanup and delivery${failed ? ` with failed ${failed}` : ""}`, async (t) => {
		const scope = { ...directory(t), session: "delivery" };
		let now = 0;
		t.mock.method(performance, "now", () => now);
		const events: string[] = [];
		const target = host(async function* () {
			now = 20;
			yield answer;
		});
		target.close = async () => {
			await new Promise<void>((resolve) => setImmediate(resolve));
			assert.equal(lastRequest(scope)?.stableAnswer, undefined);
			assert.equal(events.length, 0);
			now = 65;
			events.push("close");
			if (failed === "close") throw new Error(failed);
		};
		target.maintenance = [
			{
				owner: "reply",
				purpose: "summary",
				after: "answer",
				authorize: (_, signal) => signal,
				run() {
					events.push("summary");
				},
			},
		];
		const reply = recordRun(scope, target, start, {
			async onAnswer(candidate) {
				assert.equal(candidate.text, answer.text);
				assert.equal(lastRequest(scope)?.stableAnswer, undefined);
				await new Promise<void>((resolve) => setImmediate(resolve));
				assert.deepEqual(events, ["close"]);
				now = 82;
				events.push("delivery");
				if (failed === "delivery") throw new Error(failed);
			},
		});
		if (failed) await assert.rejects(reply, new RegExp(failed));
		else assert.equal((await reply).kind, "candidate");
		await new Promise<void>((resolve) => setImmediate(resolve));
		const saved = lastRequest(scope);
		assert.equal(saved?.outcome, failed ? "failed" : "answered");
		assert.equal(saved?.firstAnswer, failed ? undefined : 65);
		assert.equal(saved?.stableAnswer, failed ? undefined : 82);
		assert.deepEqual(
			events,
			failed === "close"
				? ["close"]
				: failed
					? ["close", "delivery"]
					: ["close", "delivery", "summary"],
		);
	});
}

for (const required of [2, 3]) {
	test(`two accepted batches and ${required} requirements survive separate pauses and late receipts`, async (t) => {
		const scope = { ...directory(t), session: "holds" };
		let saved: RunState | undefined;
		const store = {
			load: () => saved,
			commit(next: RunState) {
				saved = next;
				return true;
			},
		};
		const ledger: string[] = [];
		const receipts = [0.28, 0.02].map((cost) => ({
			cost,
			send: Promise.withResolvers<void>(),
			received: Promise.withResolvers<void>(),
		}));
		let permitted = 0;
		const allowed = () => permitted > ledger.length;
		const tool = {
			tool: {
				name: call.name,
				description: "Hold a place.",
				schema: { type: "object" },
			},
			authorize: (_: unknown, signal: AbortSignal) =>
				allowed() ? signal : undefined,
			execute(request: Pick<ToolResult, "runId" | "call">): ToolResult {
				ledger.push(request.call.id);
				return {
					...request,
					outcome: { kind: "effect", receipt: { line: ledger.length } },
				};
			},
		};
		const summaries: string[] = [];
		function open(): Host {
			return {
				harness: createHarness({
					store,
					verifyResult: ({ call, outcome }) =>
						outcome.kind === "effect" &&
						ledger[Number(outcome.receipt.line) - 1] === call.id,
					async *model({ results }) {
						const index = results.length;
						const receipt = receipts[index];
						if (index === 1 && required === 2) {
							receipts[0].send.resolve();
							await receipts[0].received.promise;
							assert.deepEqual(lastRequest(scope)?.requests[0].usage, {
								totalTokens: 3,
								cost: 0.28,
							});
						}
						if (!receipt) {
							reportUsage({ totalTokens: 6, cost: 0.05 });
							yield { kind: "candidate", text: "Saved." };
							return;
						}
						reportUsage({ totalTokens: 3 + index });
						receipt.send.promise.then(() => {
							reportUsage({ cost: receipt.cost });
							reportUsage({ cost: receipt.cost });
							receipt.received.resolve();
						});
						yield { kind: "calls", calls: [{ ...call, id: String(index) }] };
					},
				}),
				dispatcher: createDispatcher({ store, handlers: () => [tool] }),
				expectedEffects(input) {
					assert.equal(input, privateWord);
					return Array.from({ length: required }, () => call);
				},
				maintenance: [
					{
						after: "answer",
						owner: "reply",
						purpose: "summary",
						authorize: (_, signal) => signal,
						run(event) {
							if (event.kind === "candidate") summaries.push(event.text);
						},
					},
				],
			};
		}
		const accepted: string[] = [];
		const snapshots: string[][] = [];
		const observe = {
			onEvent(event: Event) {
				if (event.kind === "accepted")
					accepted.push(...event.results.map(({ call }) => call.id));
			},
			notebook(results: ToolResult[]) {
				snapshots.push(results.map(({ call }) => call.id));
				return { lines: ledger.length, repeats: 0 };
			},
		};
		let command: HostRequest = start;
		for (const [index] of receipts.entries()) {
			const pending = await recordRun(scope, open(), command, observe);
			assert.equal(pending.kind, "pending");
			assert.equal(pending.report.status, "needs_approval");
			assert.equal(lastRequest(scope)?.outcome, "needs_approval");
			assert.deepEqual(summaries, []);
			const held = await runHost(open(), {
				kind: "suspend",
				runId: start.runId,
				revision: pending.event.revision,
			});
			assert.equal(held.kind, "suspended");
			permitted++;
			command = { kind: "resume", runId: start.runId, revision: held.revision };
			assert.equal(ledger.length, index);
		}
		assert.equal(
			(await recordRun(scope, open(), command, observe)).kind,
			"candidate",
		);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(ledger, ["0", "1"]);
		assert.deepEqual(accepted, ledger);
		assert.deepEqual(snapshots, [[], ["0"], ["0", "1"]]);
		assert.deepEqual(summaries, required === 2 ? ["Saved."] : []);
		const before = lastRequest(scope);
		assert.equal(before?.resumes, 2);
		assert.equal(before?.outcome, required === 2 ? "answered" : "unresolved");
		assert.equal(before?.stableAnswer !== undefined, required === 2);
		await recordRun(
			scope,
			host(async function* () {
				yield { ...answer, runId: "other" };
			}),
			{ ...start, runId: "other" },
		);
		const latest = lastRequest(scope);
		for (const receipt of [...receipts].reverse()) {
			receipt.send.resolve();
			await receipt.received.promise;
			assert.deepEqual(lastRequest(scope), latest);
		}
		const [after, other] = measurements(scope);
		assert.deepEqual(other, latest);
		assert.deepEqual(
			after.requests.map(({ usage }) => usage),
			[
				{ totalTokens: 3, cost: 0.28 },
				{ totalTokens: 4, cost: 0.02 },
				{ totalTokens: 6, cost: 0.05 },
			],
		);
		assert.deepEqual({ ...after, requests: before?.requests }, before);
		assert.match(describeUsage([after]), /13 tokens\nCost 0\.35/);
	});
}
