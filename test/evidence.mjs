import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness } from "@acuo/theseus";
import { createEngine } from "@acuo/theseus/engine";
import { runHost } from "@acuo/theseus/host";
import { createFileReader, selectTools } from "@acuo/theseus/selection";
import { openSession } from "@acuo/theseus/sessions";
import { createDispatcher } from "@acuo/theseus/tools";

const path = "bookings.jsonl";
const contains = '"status":"cancelled"';
const page = { kind: "range", from: 1, to: 5 };
const sample = { kind: "sample", size: 4 };
const count = { kind: "count", contains };
const full = { kind: "full" };

function open(base, worker, access = () => "allowed", approve) {
	return createFileReader({
		project: join(base, "schedule"),
		directory: join(base, "records"),
		worker,
		access,
		approve,
	});
}

function value(result) {
	assert.equal(result.outcome.kind, "value");
	return result.outcome.value;
}

function fetch(source, select) {
	return { ...source, select };
}

async function ask(reader, runId, plan, answer) {
	let state;
	const store = {
		load: () => state,
		commit(next, previous) {
			assert.equal(previous, state?.revision ?? 0);
			state = next;
			return true;
		},
	};
	const dispatcher = createDispatcher({ ...reader, store });
	const seen = [];
	const model = reader.model(async function* ({ results }) {
		seen.push(structuredClone(results));
		const args = plan(results);
		if (args) {
			yield {
				kind: "calls",
				calls: [
					{
						id: String(results.length + 1),
						name: "read_file",
						arguments: args,
					},
				],
			};
		} else {
			yield { kind: "candidate", text: answer(results) };
		}
	});
	const harness = createHarness(
		selectTools({ store, model, verifyResult: reader.verifyResult }, () => ({
			kind: "reads",
			reads: dispatcher.discover(),
			current: async (result, signal) =>
				(await reader.verifyResult(result)) ? signal : false,
			answer,
		})),
	);
	const started = performance.now();
	const result = await runHost(
		{ dispatcher, harness },
		{ kind: "start", runId, input: "Check the bookings." },
	);
	const elapsedMs = performance.now() - started;
	assert.equal(result.kind, "candidate");
	assert.deepEqual(seen.at(-1), state.results);
	assert.equal(seen.length, state.results.length + 1);
	return { text: result.text, results: state.results, elapsedMs };
}

function lines(text) {
	return text
		.trimEnd()
		.split("\n")
		.map((row) => JSON.parse(row));
}

function cancelCount(results) {
	const last = value(results.at(-1));
	if (last.coverage.kind === "count") return String(last.count);
	const records = last.rows
		? last.rows.map((row) => JSON.parse(row.text))
		: lines(last.content);
	return String(records.filter((item) => item.status === "cancelled").length);
}

async function compare(base, expected) {
	const reader = open(base, "planner");
	const comparison = [];
	for (const [label, choices] of [
		["whole file", [full]],
		["first page and exact record", [page, count, "exact"]],
		["local count", [count]],
		["sample only", [sample]],
		["sample and verification", [sample, count, "exact"]],
	]) {
		const report = await ask(
			reader,
			label,
			(results) => {
				const next = choices[results.length];
				if (!next) return;
				if (!results.length) return fetch({ path }, next);
				const prior = value(results.at(-1));
				if (next !== "exact") return fetch(prior.source, next);
				assert.equal(prior.count, 1);
				assert.ok(prior.first > page.to);
				return fetch(prior.source, { kind: "range", from: prior.first });
			},
			(results) => {
				if (choices.at(-1) !== "exact") return cancelCount(results);
				const exact = value(results.at(-1));
				const totals = value(results.at(-2));
				assert.equal(exact.coverage.from, totals.first);
				assert.deepEqual(exact.source, totals.source);
				assert.equal(JSON.parse(exact.content).status, "cancelled");
				return String(totals.count);
			},
		);
		const values = report.results.map(value);
		const bytes = values.map((data) => Buffer.byteLength(JSON.stringify(data)));
		const score = Number(report.text === String(expected.length));
		if (choices.at(-1) === "exact") {
			assert.deepEqual(JSON.parse(values.at(-1).content), expected[0]);
			assert.doesNotMatch(JSON.stringify(values.slice(0, -1)), /private seat/);
		}
		if (choices[0] === page)
			assert.deepEqual(lines(values[0].content).slice(0, 2), [
				{ totalCancelled: 0 },
				{ totalCancelled: 2 },
			]);
		comparison.push({
			label,
			bytes,
			returnedBytes: bytes.reduce((a, b) => a + b, 0),
			uncachedInputTokens: null,
			elapsedMs: report.elapsedMs,
			score,
		});
	}
	assert.deepEqual(
		comparison.map((row) => row.score),
		[1, 1, 1, 0, 1],
	);
	for (const row of comparison.slice(1))
		assert.ok(row.returnedBytes < comparison[0].returnedBytes);
	console.log("File evidence", JSON.stringify(comparison));
}

async function find(base, name) {
	return ask(
		open(base, "desk"),
		name,
		(results) => {
			if (!results.length)
				return fetch(
					{ path },
					{ kind: "count", contains: JSON.stringify({ name }).slice(1, -1) },
				);
			const matches = value(results[0]);
			if (!matches.count) return;
			if (results.length === 1)
				return fetch(matches.source, { kind: "range", from: matches.first });
			if (results.length === 2 && matches.last !== matches.first)
				return fetch(matches.source, { kind: "range", from: matches.last });
		},
		(results) => {
			const matches = value(results[0]);
			if (!matches.count) return "No matching booking.";
			if (matches.count > 1) return "Which booking number?";
			const booking = JSON.parse(value(results[1]).content);
			return booking.seat ?? "Seat unknown.";
		},
	);
}

async function history(base, source) {
	const directory = join(base, "conversation");
	const connection = { provider: "local", model: "scripted" };
	const reader = open(base, "archive");
	const session = openSession({ directory });
	const { store, id } = session;
	const dispatcher = createDispatcher({ ...reader, store });
	const tools = dispatcher.discover();
	const label = "send the booking list";
	const call = {
		name: "read_file",
		id: "page",
		arguments: fetch(source, page),
	};
	const note = {
		name: "read_file",
		id: "note",
		arguments: fetch({ path: "desk.txt" }, { kind: "range", from: 1 }),
	};
	const file = join(base, "schedule", note.arguments.path);
	writeFileSync(file, "Earlier memo.\n");
	let inspected = false;
	const harness = createHarness(
		selectTools(
			{
				store,
				engine: createEngine({ contextTokens: 16384, outputTokens: 512 }),
				verifyResult: reader.verifyResult,
				model: reader.model(async function* (turn, _, context) {
					session.recordModel(turn.runId, context);
					if (!turn.results.length)
						yield { kind: "calls", calls: [call, note] };
					else yield { kind: "candidate", text: "Sent." };
				}),
				answers: {
					subjects: () => [
						{
							kind: "deliverable",
							label,
							destination: "desk",
							version: "1",
							required: { rows: 258 },
						},
					],
					claims: () => [{ kind: "completed", label }],
					inspectDelivery() {
						inspected = true;
					},
				},
			},
			() => ({
				kind: "reads",
				reads: tools,
				current: (_, signal) => signal,
				answer: () => "Sent.",
			}),
		),
	);
	try {
		const start = await session.start("Send the booking list.", undefined, {
			expected: [],
			connection,
		});
		const result = await runHost({ harness, dispatcher }, start);
		assert.equal(inspected, true);
		assert.equal(
			result.text,
			"I can’t confirm the request to send the booking list.",
		);
	} finally {
		session.close();
	}
	const next = openSession({ directory, id });
	try {
		const replay = (policy) =>
			next.requestHistory(
				{ tools, connection, verifyResult: policy.canReplay },
				new AbortController().signal,
			);
		const reopened = open(base, "archive");
		const visible = await replay(reopened);
		assert.deepEqual(visible.find((m) => m.calls)?.calls, [call, note]);
		const prior = JSON.parse(visible.find((m) => m.role === "tool").content);
		assert.deepEqual(prior.source, source);
		assert.equal(lines(prior.content).length, page.to);
		assert.doesNotMatch(JSON.stringify(visible), /private seat/);
		writeFileSync(file, "Revised memo.\n");
		const current = await replay(reopened);
		assert.deepEqual(current.find((m) => m.calls)?.calls, [call]);
		assert.deepEqual(
			current.filter((m) => m.role === "tool").map((m) => m.callId),
			[call.id],
		);
		assert.doesNotMatch(JSON.stringify(current), /desk\.txt|memo/);
		const plain = next.modelHistory();
		assert.deepEqual(await replay(open(base, "other")), plain);
		for (const decision of ["ask", "denied"]) {
			const changed = open(base, "archive", (target) =>
				target ? decision : "allowed",
			);
			assert.deepEqual(await replay(changed), plain);
		}
		reopened.inventory()[0].change({ mode: "revoke" });
		assert.deepEqual(await replay(open(base, "archive")), plain);
	} finally {
		next.close();
	}
}

async function answerChecks(base, mode, stage, revoke) {
	const file = join(base, "schedule", "departure.txt");
	writeFileSync(file, "08:45");
	const id = [mode, stage, revoke].join("-");
	let allowed = true;
	const reader = open(base, id, () => (allowed ? "allowed" : "denied"));
	const args = fetch({ path: "departure.txt" }, { kind: "range", from: 1 });
	const call = { id: "time", name: "read_file", arguments: args };
	let saved;
	const store = {
		load: () => saved,
		commit(next, previous) {
			assert.equal(previous, saved?.revision ?? 0);
			saved = structuredClone(next);
			return true;
		},
	};
	const dispatcher = createDispatcher({ ...reader, store });
	const reads = dispatcher.discover();
	const prior =
		mode === "reuse" &&
		(
			await ask(
				reader,
				`prior-${id}`,
				(results) => (results.length ? undefined : args),
				() => "Ready.",
			)
		).results[0];
	const expected =
		stage === "corrected" ? "It leaves at 08:45." : "Departure is 08:45.";
	let changed = false;
	function change() {
		changed = true;
		if (revoke) allowed = false;
		else writeFileSync(file, "12:00");
	}
	let corrections = 0;
	const draft =
		stage === "supported" || stage === "claims" ? expected : "Unknown.";
	const adapters = {
		store,
		engine: createEngine({ contextTokens: 16384, outputTokens: 512 }),
		verifyResult: reader.verifyResult,
		model: reader.model(async function* (turn) {
			if (!turn.results.length) yield { kind: "calls", calls: [call] };
			else {
				if (stage === "draft" || stage === "before correction") change();
				yield { kind: "candidate", text: draft };
			}
		}),
		answers: {
			subjects: () => [
				{
					kind: "fact",
					label: "Departure",
					sources: [
						prior
							? { document: "Verified line", value: value(prior).content }
							: { callId: call.id, path: ["content"] },
					],
				},
			],
			claims(text) {
				if (stage === "claims") change();
				if (text === expected)
					return [{ kind: "value", label: "Departure", value: "08:45" }];
			},
			...(["correct", "fallback", "corrected", "before correction"].includes(
				stage,
			) && {
				async correct({ evidence }) {
					corrections++;
					assert.deepEqual(evidence, [
						{ kind: "value", label: "Departure", value: "08:45" },
					]);
					await Promise.resolve();
					if (stage !== "corrected") change();
					if (stage !== "fallback") return expected;
				},
			}),
		},
	};
	const harness = createHarness(
		mode === "plain"
			? adapters
			: selectTools(adapters, () => ({
					kind: "reads",
					reads,
					previous: prior ? [{ tool: reads[0], result: prior }] : [],
					current: (_, signal) => signal,
					answer: () => draft,
				})),
	);
	const reply = await runHost(
		{ harness, dispatcher },
		{
			kind: "start",
			runId: id,
			input: "When is departure?",
		},
	);
	assert.equal(reply.kind, "candidate", id);
	assert.equal(reply.text, saved.candidate, id);
	assert.equal(
		corrections,
		Number(["correct", "fallback", "corrected"].includes(stage)),
		id,
	);
	if (["supported", "corrected", "verified fallback"].includes(stage)) {
		assert.equal(reply.text, expected, id);
	} else {
		assert.equal(changed, true, id);
		assert.equal(
			await reader.verifyResult(prior || saved.results[0]),
			false,
			id,
		);
		assert.match(reply.text, /couldn’t verify/, id);
		assert.doesNotMatch(reply.text, /08:45|12:00/, id);
	}
}

async function followUp(base, selected, stage, revoke) {
	const connection = { provider: "local", model: "scripted" };
	const file = join(base, "schedule", "departure.txt");
	writeFileSync(file, "08:45");
	const session = openSession({ directory: join(base, "history") });
	const { store } = session;
	const label = [selected, stage, revoke].join("-");
	let access = true;
	let share = true;
	const reader = open(base, label, () => (access ? "allowed" : "denied"));
	const dispatcher = createDispatcher({ store, ...reader });
	const engine = createEngine({
		contextTokens: 16384,
		outputTokens: 512,
		async context({ tools }, signal) {
			const history = await session.requestHistory(
				{
					tools,
					connection,
					verifyResult: (record, tool) =>
						share && reader.canReplay(record, tool),
				},
				signal,
			);
			return { history };
		},
	});
	const answer = "Departure is 08:45.";
	const question = "When is departure?";
	let departure;
	let corrected = 0;
	function change() {
		if (stage === "withdraw") share = false;
		else if (revoke) access = false;
		else writeFileSync(file, "12:00");
	}
	const adapters = {
		store,
		engine,
		verifyResult: reader.verifyResult,
		model: reader.model(async function* (turn, _, context) {
			session.recordModel(turn.runId, context);
			if (turn.input !== question) {
				if (!turn.results.length)
					yield {
						kind: "calls",
						calls: [
							{
								name: "read_file",
								id: "departure",
								arguments: {
									path: "departure.txt",
									select: { kind: "range", from: 1 },
								},
							},
						],
					};
				else yield { kind: "candidate", text: "Ready." };
				return;
			}
			assert.deepEqual(turn.results, []);
			assert.doesNotMatch(JSON.stringify(context), /runId|checkpoint/);
			const replay = context.history.find((message) => message.role === "tool");
			departure = replay && JSON.parse(replay.content).content;
			if (stage === "draft" || stage === "withdraw") change();
			const draft = departure ? `Departure is ${departure}.` : "No evidence.";
			if (stage === "draft") yield { kind: "progress", text: draft };
			yield {
				kind: "candidate",
				text: ["correct", "fallback"].includes(stage) ? "Unknown." : draft,
			};
		}),
		...(["correct", "fallback", "withdraw"].includes(stage) && {
			answers: {
				subjects: (turn) =>
					turn.input !== question
						? []
						: [
								{
									kind: "fact",
									label: "Departure",
									sources: [
										{ document: "Earlier selection", value: departure },
									],
								},
							],
				claims: (text) =>
					text === answer
						? [{ kind: "value", label: "Departure", value: departure }]
						: undefined,
				async correct() {
					corrected++;
					await Promise.resolve();
					change();
					if (stage === "correct") return answer;
				},
			},
		}),
	};
	const options = selected
		? selectTools(adapters, () => ({
				kind: "reads",
				reads: dispatcher.discover(),
				current: (_, signal) => signal,
				answer: () => "Ready.",
			}))
		: adapters;
	const host = {
		store,
		dispatcher,
		engine: options.engine,
		harness: createHarness(options),
	};
	const ask = async (input) =>
		runHost(
			host,
			await session.start(input, host, { connection, expected: [] }),
			{
				onEvent(event) {
					if (event.kind === "progress")
						assert.doesNotMatch(event.text, /08:45/);
				},
			},
		);
	try {
		const first = await ask("Check the departure.");
		assert.equal(first.text, "Ready.");
		const old = store.load(first.runId).results[0];
		if (stage === "before") change();
		const reply = await ask(question);
		assert.equal(reply.kind, "candidate", label);
		assert.equal(store.load(reply.runId).candidate, reply.text, label);
		assert.equal(departure, stage === "before" ? undefined : "08:45", label);
		assert.equal(
			corrected,
			Number(["correct", "fallback"].includes(stage)),
			label,
		);
		assert.equal(
			await reader.verifyResult(old),
			["untouched", "withdraw"].includes(stage),
			label,
		);
		if (stage === "untouched") assert.equal(reply.text, answer);
		else if (stage === "before") assert.equal(reply.text, "No evidence.");
		else {
			assert.match(reply.text, /couldn’t verify/, label);
			assert.doesNotMatch(reply.text, /08:45|12:00/, label);
		}
	} finally {
		session.close();
	}
}

async function receive(base) {
	const source = JSON.parse(readFileSync(join(base, "source.json"), "utf8"));
	assert.deepEqual(Object.keys(source).sort(), ["path", "reference"]);
	const plan = (results) => (results.length ? undefined : fetch(source, full));
	const answer = (results) =>
		results[0].outcome.kind === "value"
			? cancelCount(results)
			: "Unable to verify.";
	let approved = 0;
	const peer = open(
		base,
		"reviewer",
		() => "ask",
		() => {
			approved++;
			return true;
		},
	);
	const reply = await ask(peer, "review", plan, answer);
	assert.equal(approved, 1);
	assert.equal(reply.text, "1");
	assert.equal(
		value(reply.results[0]).content,
		readFileSync(join(base, "schedule", path), "utf8"),
	);
	peer.inventory()[0].change({ mode: "revoke" });
}

async function run(base) {
	const project = join(base, "schedule");
	mkdirSync(project);
	const file = join(project, path);
	const data = [
		{ totalCancelled: 0 },
		{ totalCancelled: 2 },
		...Array.from({ length: 256 }, (_, i) => ({
			id: i + 1,
			name: [1, 214].includes(i) ? "Moss" : i === 88 ? "Iris" : "Guest " + i,
			status: i === 214 ? "cancelled" : "confirmed",
			...(i === 88 ? {} : { seat: i === 214 ? "private seat" : "Window " + i }),
		})),
	];
	writeFileSync(
		file,
		data.map((item) => JSON.stringify(item)).join("\n") + "\n",
	);
	const sourceText = readFileSync(file, "utf8");
	const records = sourceText
		.trim()
		.split(/\r?\n/)
		.map((text) => JSON.parse(text));
	const expected = records.filter(
		(row) => row.id && row.status === "cancelled",
	);
	assert.equal(expected.length, 1);
	await compare(base, expected);
	for (const selected of [false, true]) {
		for (const stage of ["before", "draft", "correct", "fallback"])
			for (const revoke of [true, false])
				await followUp(base, selected, stage, revoke);
		await followUp(base, selected, "untouched", false);
		await followUp(base, selected, "withdraw", false);
	}
	for (const mode of ["plain", "selected", "reuse"]) {
		for (const stage of [
			"draft",
			"before correction",
			"correct",
			"fallback",
			"claims",
		])
			for (const revoke of [true, false])
				await answerChecks(base, mode, stage, revoke);
		for (const stage of ["supported", "corrected", "verified fallback"])
			await answerChecks(base, mode, stage, false);
	}
	const matches = await find(base, "Moss");
	assert.equal(matches.text, "Which booking number?");
	assert.deepEqual(
		matches.results.slice(1).map((result) => JSON.parse(value(result).content)),
		records.filter((row) => row.name === "Moss"),
	);
	assert.equal((await find(base, "Iris")).text, "Seat unknown.");
	assert.equal((await find(base, "Fern")).text, "No matching booking.");

	const first = await ask(
		open(base, "sender"),
		"initial",
		(results) => (results.length ? undefined : fetch({ path }, page)),
		() => "Read the first page.",
	);
	const snapshot = value(first.results[0]);
	await history(base, snapshot.source);
	writeFileSync(join(base, "source.json"), JSON.stringify(snapshot.source));
	execFileSync(process.execPath, [process.argv[1], "receive", base], {
		stdio: "inherit",
	});
	const revoked = open(
		base,
		"reviewer",
		() => "ask",
		() => assert.fail("Revoked"),
	);
	const plan = (results) =>
		results.length
			? undefined
			: fetch(snapshot.source, {
					kind: "range",
					from: page.to + 1,
					to: snapshot.coverage.lines,
				});
	const answer = (results) =>
		results[0].outcome.kind === "value" ? "Retrieved." : "Unable to verify.";
	const denial = await ask(revoked, "revoked", plan, answer);
	assert.equal(denial.text, "Unable to verify.");
	assert.equal(denial.results[0].outcome.kind, "denied");
	assert.doesNotMatch(JSON.stringify(denial), /private seat/);
	const reopened = open(base, "sender");
	const rest = await ask(reopened, "remainder", plan, answer);
	assert.equal(snapshot.content + value(rest.results[0]).content, sourceText);
	writeFileSync(file, sourceText.replace("private seat", "changed seat"));
	assert.equal(await reopened.verifyResult(first.results[0]), false);
	const stale = await ask(reopened, "stale", plan, answer);
	assert.equal(stale.text, "Unable to verify.");
	assert.equal(stale.results[0].outcome.kind, "failed");
	assert.doesNotMatch(JSON.stringify(stale), /private seat|changed seat/);
}

if (process.argv[2] === "receive") await receive(process.argv[3]);
else {
	const base = mkdtempSync(join(tmpdir(), "file evidence "));
	try {
		await run(base);
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}
