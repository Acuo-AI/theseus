import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";
import { load, save, notebook } from "./recovery-host.mjs";

const id = { version: protocolVersion, runId: "notes" };
const calls = ["Iris", "Moss"].map((text, i) => ({
	id: i ? "B" : "A",
	name: "append",
	arguments: { text },
}));
const expected = calls.map((call, i) => ({
	runId: id.runId,
	call,
	outcome: {
		kind: "effect",
		receipt: { text: call.arguments.text, line: i + 1 },
	},
}));
const exited = 23;

function note(key) {
	const log = load("counts.json") ?? [];
	save("counts.json", [...log, key]);
}
function records(path) {
	return {
		load(runId, offset) {
			const state = load(path);
			return state?.runId === runId && state.offset === offset
				? state
				: undefined;
		},
		commit(next, previous) {
			if ((load(path)?.revision ?? 0) !== previous) return false;
			save(path, next);
			return true;
		},
	};
}
async function worker(mode, scenario, stage, version) {
	const createEngine =
		version === "previous"
			? (await import("@acuo/theseus/dsh")).createDshEngine
			: (await import("@acuo/theseus/engine")).createEngine;
	const store = records("state.json");
	const journal = records("journal.json");
	const grant = new AbortController();
	function contact(kind, request, signal) {
		signal.throwIfAborted();
		grant.signal.throwIfAborted();
		const message = { kind, request };
		if (mode === "local") return notebook(message) ?? undefined;
		note("host");
		const server = fileURLToPath(
			new URL("./recovery-host.mjs", import.meta.url),
		);
		return (
			JSON.parse(
				execFileSync(process.execPath, [server], {
					encoding: "utf8",
					input: JSON.stringify(message),
				}),
			) ?? undefined
		);
	}
	const handler = {
		tool: {
			name: "append",
			description: "Append a notebook line",
			schema: {
				type: "object",
				properties: { text: { type: "string" } },
				required: ["text"],
				additionalProperties: false,
			},
		},
		authorize({ call }) {
			note(`grant ${call.id}`);
			return grant.signal;
		},
		async execute(request, { signal }) {
			const result = contact("append", request, signal);
			if (scenario === "cancel") {
				const stopped = await send({
					...id,
					kind: "cancel",
					revision: store.load(id.runId).revision,
				});
				assert.equal(stopped.kind, "cancelled");
				process.exit(exited);
			}
			if (
				stage === "first" &&
				request.call.id === "B" &&
				scenario !== "between" &&
				scenario !== "before"
			)
				process.exit(exited);
			return result;
		},
	};
	function verifyResult(result) {
		if (result.outcome.kind === "effect")
			return (
				load("receipts.json")?.some((item) =>
					isDeepStrictEqual(item, result),
				) ?? false
			);
		const decision = load("decision.json");
		return (
			!!decision &&
			isDeepStrictEqual(decision, {
				runId: result.runId,
				call: result.call,
				occurred: true,
			}) &&
			isDeepStrictEqual(result.outcome, {
				kind: "value",
				value: { confirmedBy: "user", occurred: true },
			})
		);
	}
	const dispatch = createRecoverableDispatcher({
		store,
		journal,
		handlers: () => [handler],
		verifyResult,
		trace({ index, kind }) {
			if (
				stage === "first" &&
				scenario === "between" &&
				index === 0 &&
				kind === "effect"
			)
				process.exit(exited);
		},
		read: ({ runId, call }) =>
			load("receipts.json")?.find(
				(item) => item.runId === runId && item.call.id === call.id,
			),
		lookup:
			scenario === "unknown"
				? undefined
				: (request, signal) => contact("lookup", request, signal),
	});
	const harness = createHarness({
		store,
		verifyResult,
		engine: createEngine({ contextTokens: 8192, outputTokens: 1024 }),
		async *model(turn, _, context) {
			note("model");
			assert.equal(turn.runId, id.runId);
			if (!turn.results.length) {
				assert.equal(stage, "first");
				yield { kind: "calls", calls };
				return;
			}
			const messages = context.messages.filter((m) => m.role === "tool");
			assert.deepEqual(
				messages.map((m) => m.callId),
				["A", "B"],
			);
			const assisted = turn.results[1].outcome.kind === "value";
			assert.deepEqual(
				messages.map((m) => JSON.parse(m.content)),
				turn.results.map((r) => r.outcome.receipt ?? r.outcome.value),
			);
			yield {
				kind: "candidate",
				text: assisted
					? "I added Iris. You confirmed Moss was added."
					: "I added Iris and Moss.",
			};
		},
	});
	const send = async (command) =>
		(await Array.fromAsync(harness.run(command))).at(-1);
	if (stage === "first") {
		const event = await send({
			...id,
			kind: "start",
			input: "Add Iris, then Moss, to my notebook.",
			instructions: "",
			tools: dispatch.discover(),
		});
		assert.equal(event.kind, "calls");
		if (scenario === "before") process.exit(exited);
		await dispatch.dispatch(event);
		assert.fail("Expected process interruption");
	}
	const saved = store.load(id.runId);
	if (scenario === "cancel") {
		assert.equal(saved.status, "cancelled");
		await assert.rejects(
			send({ ...id, kind: "resume", revision: saved.revision }),
			/finished/,
		);
		const report = await dispatch.dispatch({
			...id,
			revision: saved.revision - 1,
			kind: "calls",
			calls,
		});
		assert.equal(report.status, "cancelled");
		assert.deepEqual(load("receipts.json"), [expected[0]]);
		return;
	}
	assert.equal(saved.status, "waiting");
	assert.ok(saved.checkpoint);
	const paused = await send({
		...id,
		kind: "suspend",
		revision: saved.revision,
	});
	const event = await send({
		...id,
		kind: "resume",
		revision: paused.revision,
	});
	assert.equal(event.kind, "resumed");
	assert.deepEqual(event.pending, calls);
	const report =
		stage === "retry"
			? await dispatch.retryDelivery(event)
			: await dispatch.dispatch(event);
	if (stage === "confirm") {
		assert.equal(report.status, "missing");
		assert.deepEqual(report.results, [expected[0]]);
		assert.deepEqual(report.unresolved, { runId: id.runId, call: calls[1] });
		const decision = { ...report.unresolved, occurred: true };
		save("decision.json", decision);
		note("decision");
		assert.ok(await dispatch.confirm(event, decision));
		process.exit(exited);
	}
	assert.equal(report.status, "complete");
	assert.deepEqual(
		report.failures,
		["before", "between"].includes(scenario)
			? []
			: [{ index: 1, reason: "interrupted" }],
	);
	assert.equal(report.userRetries, stage === "retry" ? 1 : 0);
	assert.equal(report.userConfirmations, stage === "retry" ? 1 : 0);
	assert.equal(report.assisted, stage === "retry");
	assert.deepEqual(report.results[0], expected[0]);
	if (stage === "retry")
		assert.deepEqual(report.results[1], {
			runId: id.runId,
			call: calls[1],
			outcome: {
				kind: "value",
				value: { confirmedBy: "user", occurred: true },
			},
		});
	else assert.deepEqual(report.results[1], expected[1]);
	const reply = await send({
		...id,
		kind: "results",
		revision: event.revision,
		results: report.results,
	});
	assert.equal(reply.kind, "candidate");
	assert.equal(
		reply.text,
		stage === "retry"
			? "I added Iris. You confirmed Moss was added."
			: "I added Iris and Moss.",
	);
	assert.deepEqual(store.load(id.runId).results, report.results);
	assert.equal((await dispatch.dispatch(event)).status, "stale");
}

function scenarioRun(mode, scenario) {
	const cwd = mkdtempSync(join(tmpdir(), "notebook "));
	const file = (name) => load(join(cwd, `${name}.json`));
	const assisted = ["unknown", "inconclusive"].includes(scenario);
	const reads = ["lookup", "inconclusive"].includes(scenario) ? ["B"] : [];
	function step(stage, status) {
		const child = spawnSync(
			process.execPath,
			[process.argv[1], mode, scenario, stage],
			{ cwd, encoding: "utf8" },
		);
		assert.ifError(child.error);
		assert.equal(
			child.status,
			status,
			`${mode} ${scenario} ${stage}: ${child.stderr}`,
		);
	}
	try {
		save(join(cwd, "permission.json"), { runId: id.runId, calls, scenario });
		step("first", exited);
		const attempts =
			scenario === "before"
				? 0
				: ["between", "cancel"].includes(scenario)
					? 1
					: 2;
		assert.equal(file("service")?.attempts.length ?? 0, attempts);
		if (assisted) {
			step("confirm", exited);
			assert.equal(file("journal").entries[1].kind, "confirmed");
			assert.equal(file("receipts").length, 1);
		}
		step(assisted ? "retry" : "resume", 0);
		const service = file("service");
		if (scenario === "cancel") {
			assert.deepEqual(service.lines, ["Iris"]);
			assert.deepEqual(service.attempts, ["A"]);
			assert.deepEqual(service.lookups, []);
			assert.deepEqual(service.effects, [expected[0]]);
			assert.equal(file("counts").filter((x) => x === "model").length, 1);
			return;
		}
		assert.deepEqual(service.lines, ["Iris", "Moss"]);
		assert.deepEqual(service.attempts, ["A", "B"]);
		assert.deepEqual(service.effects, expected);
		assert.deepEqual(service.lookups, reads);
		assert.equal(file("receipts").length, assisted ? 1 : 2);
		const counts = file("counts");
		const count = (kind) => counts.filter((x) => x === kind).length;
		assert.equal(count("host"), mode === "local" ? 0 : 2 + reads.length);
		assert.equal(count("grant A"), 1);
		assert.equal(count("grant B"), 1);
		assert.equal(count("decision"), assisted ? 1 : 0);
		assert.equal(count("model"), 2);
		if (scenario === "saved" || scenario === "unknown" || scenario === "lookup")
			console.log(mode, scenario, {
				attempts: service.attempts.length,
				writes: service.lines.length,
				lookups: service.lookups.length,
				decisions: count("decision"),
			});
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

if (process.argv[2]) await worker(...process.argv.slice(2));
else
	for (const mode of ["local", "host"])
		for (const scenario of [
			"before",
			"between",
			"saved",
			"lookup",
			"unknown",
			"inconclusive",
			"cancel",
		])
			scenarioRun(mode, scenario);
