import assert from "node:assert/strict";
import { test } from "node:test";
import type { Model, ModelContext, ToolResult, Turn } from "../src/index.ts";
import {
	Inspection,
	activeInspection,
	measuredConnection,
	measuredModel,
	reportUsage,
} from "../src/inspection.ts";
import { describeRun, describeUsage } from "../src/inspection-view.ts";

const sensitive = "private-canary";
const call = {
	id: sensitive,
	name: sensitive,
	arguments: { authorization: sensitive },
};
const position = { version: 1, runId: sensitive, revision: 1 } as const;
const turn: Turn = {
	...position,
	input: sensitive,
	instructions: sensitive,
	tools: [{ name: sensitive, description: sensitive, schema: {} }],
	results: [],
};
const context: ModelContext = {
	purpose: "conversation",
	messages: [{ role: "assistant", content: sensitive, reasoning: sensitive }],
	contextTokens: 8000,
	outputTokens: 500,
	toolChoice: "auto",
};
const signal = new AbortController().signal;
const read: ToolResult = {
	runId: sensitive,
	call,
	outcome: { kind: "value", value: sensitive },
};

async function replay({
	tool = 0,
	verify = 0,
	model = 0,
	pause = 0,
	stream = 0,
} = {}) {
	let now = 0;
	const log: string[] = [];
	const run = new Inspection({ now: () => now });
	const adapter: Model = async function* ({ results }) {
		log.push(results.length ? "answer" : "select");
		now += 4;
		yield { kind: "progress", text: sensitive, reasoning: sensitive };
		yield { kind: "progress", text: sensitive };
		now += 3;
		reportUsage({ inputTokens: 9, outputTokens: 3, cost: 0.1 });
		if (!results.length) yield { kind: "calls", calls: [call] };
		else {
			now += model;
			yield { kind: "candidate", text: sensitive, reasoning: sensitive };
		}
	};
	await run.observe(async () => {
		for (const results of [[], [read]]) {
			const source = measuredModel(adapter);
			for await (const event of source({ ...turn, results }, signal, context)) {
				run.event({ ...position, ...event });
				if (event.kind === "progress") {
					if (!results.length) now += stream;
					continue;
				}
				if (event.kind === "calls") {
					run.permission(0, "allowed");
					const finish = run.attempt(0);
					now += 11 + tool;
					log.push("read");
					finish(true);
					const checked = run.verifying();
					now += 2 + verify;
					checked();
					run.event({ ...position, kind: "accepted", results: [read] });
					now += pause;
				}
				break;
			}
		}
	});
	assert.deepEqual(log, ["select", "read", "answer"]);
	const facts = run.finish("answered");
	assert.doesNotMatch(JSON.stringify(facts), /private-canary/);
	assert.equal(facts.requests.length, 2);
	assert.deepEqual(
		facts.requests.map((r) => r.result),
		["calls", "answer"],
	);
	return facts;
}

test("read timing separates model waits, execution, verification and pauses in consumption", async () => {
	const normal = await replay();
	assert.equal(normal.reply, 18);
	assert.equal(normal.accepted, 20);
	assert.equal(normal.elapsed, 27);
	assert.equal(normal.verification, 2);
	const text = describeRun(normal);
	assert.match(text, /2 model requests/);
	assert.match(text, /1 read/);
	assert.match(text, /Last tool reply 18 ms/);
	assert.match(text, /After the last reply 9 ms/);
	assert.match(text, /Model wait 14 ms/);
	assert.match(text, /Host time 0 ms/);
	assert.match(text, /Total 27 ms/);
	assert.doesNotMatch(text, /private-canary/);
	for (const delay of ["tool", "verify", "pause", "stream", "model"]) {
		const facts = await replay({ [delay]: delay === "stream" ? 25 : 50 });
		assert.equal(facts.reply, ["tool", "stream"].includes(delay) ? 68 : 18);
		assert.equal(facts.accepted, ["pause", "model"].includes(delay) ? 20 : 70);
		assert.equal(facts.elapsed, 77);
		assert.equal(facts.verification, delay === "verify" ? 52 : 2);
		assert.equal(facts.requests[1].wait, delay === "model" ? 57 : 7);
		assert.match(
			describeRun(facts),
			["stream", "pause"].includes(delay)
				? /Host time 50 ms/
				: /Host time 0 ms/,
		);
	}
});

test("a streamed answer needs no read and the original adapter runs unchanged outside observation", async () => {
	let now = 0;
	let calls = 0;
	const model: Model = async function* () {
		calls++;
		now += 3;
		yield { kind: "progress", text: sensitive };
		now += 6;
		yield { kind: "candidate", text: sensitive };
	};
	const source = measuredModel(model);
	for await (const reply of source(turn, signal))
		assert.equal(reply.text, sensitive);
	const run = new Inspection({ now: () => now });
	await run.observe(async () => {
		for await (const reply of source(turn, signal))
			run.event({ ...position, ...reply });
	});
	assert.equal(calls, 2);
	const text = describeRun(run.finish("answered"));
	assert.match(text, /1 model request/);
	assert.match(text, /Total 9 ms/);
	assert.doesNotMatch(text, /read|reply|private-canary/i);
	assert.equal(activeInspection(), undefined);
});

test("a failure, a new attempt, a summary and a correction preserve usage without counting chunks", async () => {
	const run = new Inspection();
	let count = 0;
	const model = measuredModel(async function* () {
		yield { kind: "progress", text: sensitive };
		count++;
		if (count === 1) {
			reportUsage({ totalTokens: 9, cost: 0.1 });
			throw new Error(sensitive);
		}
		reportUsage({
			inputTokens: 5,
			cachedTokens: 2,
			cacheWriteTokens: 3,
			uncachedTokens: 0,
			outputTokens: 3,
			reasoningTokens: 1,
			cost: 0.2,
		});
		yield { kind: "candidate", text: sensitive };
	});
	await run.observe(async () => {
		async function consume(purpose: ModelContext["purpose"]) {
			for await (const event of model(turn, signal, { ...context, purpose }))
				assert.equal(event.text, sensitive);
		}
		await assert.rejects(consume("conversation"));
		await consume("compaction");
		await consume("conversation");
		await run.correct(async () => {
			reportUsage({ totalTokens: 1 });
			return sensitive;
		}, signal);
	});
	const facts = run.finish("answered");
	const text = describeRun(facts);
	assert.match(text, /Conversation.*failed/);
	assert.match(text, /Summary/);
	assert.match(text, /Correction/);
	assert.match(text, /26 tokens/);
	assert.match(text, /Cost 0\.5 .*partial/i);
	assert.doesNotMatch(text, /private-canary/);
	assert.doesNotMatch(JSON.stringify(facts), /private-canary/);
	const previous = await replay();
	const total = describeUsage([previous, facts]);
	assert.match(total, /50 tokens/);
	assert.match(total, /Cost 0\.7 .*partial/i);
	assert.match(total, /4 cached.*partial/i);
	assert.match(total, /6 written to cache.*partial/i);
	assert.match(total, /0 uncached.*partial/i);
	assert.match(total, /2 reasoning.*partial/i);
});

test("missing reports, missing prices, invalid values and historical gaps never become a complete bill", async () => {
	const run = new Inspection();
	const callModel = measuredModel(async function* () {
		reportUsage({
			inputTokens: -1,
			outputTokens: 1.5,
			cost: Infinity,
			cachedTokens: NaN,
		});
		yield { kind: "candidate", text: sensitive };
	});
	await run.observe(async () => {
		for await (const reply of callModel(turn, signal))
			assert.equal(reply.text, sensitive);
	});
	const empty = run.finish("answered");
	assert.match(describeUsage([empty]), /Tokens unknown/);
	assert.match(describeUsage([empty]), /Cost unknown/);
	assert.doesNotMatch(describeUsage([empty]), /uncached/);
	const previous = await replay();
	const partial = describeUsage([previous, empty]);
	assert.match(partial, /24 tokens .*partial/i);
	assert.match(partial, /Cost 0\.2 .*partial/i);
	assert.doesNotMatch(partial, /NaN|Infinity|private-canary/);
	assert.match(describeUsage([{ ...previous, partial: true }]), /partial/i);
});

test("a retrying wrapper attributes each streamed request to its original purpose", async () => {
	let now = 0;
	let fail = false;
	const run = new Inspection({ now: () => now });
	const adapter = measuredConnection(async function* () {
		now += 2;
		yield { kind: "progress", text: sensitive };
		if (fail) {
			fail = false;
			reportUsage({ totalTokens: 4, cost: 0.02 });
			throw new Error(sensitive);
		}
		now += 3;
		reportUsage({ totalTokens: 10, cost: 0.05 });
		yield { kind: "candidate", text: sensitive };
	});
	const retry = measuredModel(async function* (turn, signal) {
		now += 5;
		fail = true;
		try {
			yield* adapter(turn, signal);
		} catch {
			now += 7;
			yield* adapter(turn, signal);
		}
		now += 11;
	});
	await run.observe(async () => {
		for (const purpose of ["conversation", "compaction"] as const) {
			for await (const reply of retry(turn, signal, { ...context, purpose })) {
				assert.equal(reply.text, sensitive);
				now += 13;
			}
		}
		run.corrected();
		for await (const reply of retry(turn, signal, context))
			assert.equal(reply.text, sensitive);
		for await (const reply of adapter(turn, signal))
			assert.equal(reply.text, sensitive);
	});
	const facts = run.finish("answered");
	assert.deepEqual(
		facts.requests.map(({ purpose, result, wait }) => [purpose, result, wait]),
		[
			["conversation", "failed", 2],
			["conversation", "answer", 5],
			["summary", "failed", 2],
			["summary", "answer", 5],
			["revision", "failed", 2],
			["revision", "answer", 5],
			["conversation", "answer", 5],
		],
	);
	assert.match(describeRun(facts), /Model wait 26 ms {2}Host time 147 ms/);
	const usage = describeUsage([facts]);
	assert.match(usage, /7 model requests/);
	assert.match(usage, /2 summary requests/);
	assert.match(usage, /52 tokens/);
	assert.match(usage, /Cost 0\.26/);
	assert.doesNotMatch(usage, /partial|private-canary/);
});

test("correction attempts keep failed usage and exclude host work from model waits", async () => {
	let now = 0;
	let calls = 0;
	const run = new Inspection({ now: () => now });
	const adapter = measuredConnection(async function* () {
		if (++calls === 1) {
			now += 7;
			reportUsage({ totalTokens: 4, cost: 0.02 });
			throw new Error(sensitive);
		}
		now += 11;
		yield { kind: "progress", text: sensitive };
		now += 2;
		yield { kind: "candidate", text: sensitive };
	});
	const ask = async () => {
		for await (const reply of adapter(turn, signal)) {
			if (reply.kind === "candidate") return reply.text;
			now += 3;
		}
	};
	await run.observe(async () => {
		await run.correct(async () => {
			now += 5;
			await assert.rejects(ask(), /private-canary/);
			now += 17;
			const answer = await ask();
			now += 19;
			return answer;
		}, signal);
	});
	const facts = run.finish("answered");
	assert.deepEqual(
		facts.requests.map(({ purpose, result, wait }) => [purpose, result, wait]),
		[
			["correction", "failed", 7],
			["correction", "answer", 13],
		],
	);
	assert.equal(facts.elapsed, 64);
	const report = describeRun(facts);
	assert.match(report, /Model wait 20 ms {2}Host time 44 ms/);
	for (const text of [report, describeUsage([facts])]) {
		assert.match(text, /2 model requests/);
		assert.match(text, /4 tokens \(partial, 1 of 2/);
		assert.match(text, /Cost 0\.02 \(partial, 1 of 2/);
		assert.doesNotMatch(text, /private-canary/);
	}
});

test("a host correction without a model request does not create a model turn", async () => {
	const run = new Inspection();
	await run.observe(async () => {
		await run.correct(() => sensitive, signal);
		run.evidence("corrected");
	});
	const text = describeRun(run.finish("answered"));
	assert.match(text, /0 model requests/);
	assert.match(text, /Correction {2}answer/);
	assert.match(text, /revised answer matched/);
});

test("overlapping sessions and a cancelled stream keep each report with its own request", async () => {
	const stopped = new AbortController();
	const together = Promise.withResolvers<void>();
	const first = new Inspection();
	const second = new Inspection();
	const model = measuredModel(async function* (_, signal) {
		yield { kind: "progress", text: sensitive };
		await together.promise;
		reportUsage({ totalTokens: signal.aborted ? 5 : 8 });
		signal.throwIfAborted();
		yield { kind: "candidate", text: sensitive };
	});
	async function run(inspection: Inspection, active: AbortSignal) {
		await inspection.observe(async () => {
			for await (const reply of model(turn, active))
				assert.equal(reply.text, sensitive);
		});
	}
	const a = run(first, stopped.signal);
	const b = run(second, signal);
	stopped.abort();
	together.resolve();
	await assert.rejects(a, /abort/i);
	await b;
	const cancelled = describeRun(first.finish("cancelled"));
	assert.match(cancelled, /5 tokens/);
	assert.match(cancelled, /Conversation {2}interrupted/);
	assert.match(describeRun(second.finish("answered")), /8 tokens/);
});
test("a summary inside a model turn consumes its wait once", async () => {
	let now = 0;
	const run = new Inspection({ now: () => now });
	const summary = measuredModel(async function* () {
		now += 12;
		yield { kind: "candidate", text: sensitive };
	});
	const model = measuredModel(async function* () {
		now += 4;
		for await (const message of summary(turn, signal, {
			...context,
			purpose: "compaction",
		}))
			assert.equal(message.text, sensitive);
		now += 6;
		yield { kind: "candidate", text: sensitive };
	});
	await run.observe(async () => {
		for await (const reply of model(turn, signal))
			assert.equal(reply.text, sensitive);
	});
	const facts = run.finish("answered");
	assert.deepEqual(
		facts.requests.map((item) => item.wait),
		[10, 12],
	);
	const report = describeRun(facts);
	assert.match(report, /Model wait 22 ms/);
	assert.match(report, /Total 22 ms/);
});
