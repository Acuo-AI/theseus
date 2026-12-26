import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHarness, protocolVersion as version } from "@acuo/theseus";
import { createEngine } from "@acuo/theseus/engine";
import { openSession } from "@acuo/theseus/sessions";
import { load, save } from "./recovery-host.mjs";
import { adapter } from "./session-host.mjs";

const [scenario, stage] = process.argv.slice(2);
const reverse = scenario === "reverse";
const names =
	scenario === "single"
		? ["Iris"]
		: reverse
			? ["Moss", "Iris"]
			: ["Iris", "Moss"];
const [first, second] = names;
const people = ["parent", ...names];
const engine = reverse
	? createEngine({ contextTokens: 8192, outputTokens: 1024 })
	: undefined;
const marker = (name) => `private-${name}`;
const tool = (name) => ({
	name,
	description: name,
	schema: { type: "object" },
});
const call = (name, target, id = name) => ({ id, name, arguments: { target } });
const commands = (name) =>
	name === "parent"
		? names.map((target) => call("collect", target, target))
		: [call("read", name), call("append", name)];
const source = (name) => ({ runId: name, call: call("append", name) });
const access = new AbortController();
const revoked = new Set();
const sessions = new Map();
const workers = new Map();
const hostJournal = {
	load(runId, offset) {
		return adapter(`${runId}-${offset}.json`).load(runId, offset);
	},
	commit(record, previous) {
		return adapter(`${record.runId}-${record.offset}.json`).commit(
			record,
			previous,
		);
	},
};
const modelLog = () => load("models.json") ?? [];
const service = () =>
	load("service.json") ?? { attempts: [], replies: [], lookups: [] };
const ledger = ({ runId, call }) =>
	service().replies.find(
		(r) => r.runId === runId && isDeepStrictEqual(r.call, call),
	);

function receipt(name) {
	const record = ledger(source(name));
	return revoked.has(name)
		? { ...record, call: { ...record.call, arguments: {} } }
		: record;
}

async function last(events, kind) {
	const result = (await Array.fromAsync(events)).at(-1);
	assert.equal(result?.kind, kind);
	return result;
}

async function seed(session, name) {
	const harness = createHarness({
		store: session.store,
		verifyResult: () => false,
		async *model() {
			yield { kind: "candidate", text: marker(name) };
		},
	});
	const request = await session.start("Remember my note.");
	await last(
		harness.run({ ...request, version, instructions: "", tools: [] }),
		"candidate",
	);
}

function record(name, turn, context) {
	const models = modelLog();
	const sessionId = sessions.get(name).id;
	assert.equal(turn.sessionId, sessionId);
	assert.equal(turn.assignmentId, "notes");
	assert.equal(turn.instructions, `Keep ${marker(name)} here.`);
	assert.deepEqual(
		turn.history.map((m) => m.content),
		["Remember my note.", marker(name)],
	);
	for (const other of people) {
		if (other !== name)
			assert.ok(!JSON.stringify([turn, context]).includes(marker(other)));
	}
	const messages = context?.messages ?? [
		{ role: "user", content: turn.input },
		...turn.results.map((r) => ({ role: "tool", content: JSON.stringify(r) })),
	];
	const previous = models.findLastIndex((r) => r.sessionId === sessionId);
	const prior = models[previous];
	if (prior?.runId === turn.runId && revoked.has(name)) {
		assert.deepEqual(turn.results, [receipt(name)]);
	} else if (prior?.runId === turn.runId) {
		assert.deepEqual(messages.slice(0, prior.messages.length), prior.messages);
		assert.deepEqual(
			turn.results.slice(0, prior.results.length),
			prior.results,
		);
		assert.equal(turn.input, prior.input);
	}
	models.push({ sessionId, previous, messages, ...turn });
	save("models.json", models);
}

function operation(name, operation) {
	return {
		tool: tool(operation),
		authorize: (_, signal) => signal,
		execute(request) {
			assert.deepEqual(request.call, call(operation, name));
			const log = service();
			log.attempts.push(request);
			const result = {
				...request,
				outcome:
					operation === "read"
						? { kind: "value", value: marker(name) }
						: {
								kind: "effect",
								receipt: {
									line:
										log.replies.filter((r) => r.outcome.kind === "effect")
											.length + 1,
									note: marker(name),
								},
							},
			};
			log.replies.push(result);
			save("service.json", log);
			if (name === first && operation === "append" && scenario === "lost")
				return;
			return result;
		},
	};
}

function child(name) {
	const session = sessions.get(name);
	const handlers = ["read", "append"].map((item) => operation(name, item));
	const parent = sessions.get("parent");
	const recipient = {
		sessionId: parent.id,
		runId: "parent",
		call: call("collect", name, name),
	};
	const options = {
		assignmentId: "notes",
		store: adapter("unrelated-store.json"),
		engine,
		applies: ({ call }) => call.name === "append",
		verifyResult: (r) =>
			isDeepStrictEqual(r, ledger(r)) &&
			(r.call.name !== "read" || !revoked.has(name)),
		recovery: {
			journal: scenario === "lost" ? hostJournal : undefined,
			handlers: () => handlers,
			read: () => undefined,
			lookup(request) {
				const log = service();
				log.lookups.push(request);
				save("service.json", log);
				return ledger(request);
			},
		},
		async *model(turn, signal, context) {
			record(name, turn, context);
			assert.equal(signal.aborted, false);
			if (turn.input.includes("Only report")) {
				assert.deepEqual(turn.evidence, [receipt(name)]);
				yield { kind: "candidate", text: `Corrected ${marker(name)}` };
			} else if (turn.results.length < 2) {
				yield { kind: "calls", calls: [commands(name)[turn.results.length]] };
			} else {
				assert.deepEqual(turn.results[1], ledger(source(name)));
				yield { kind: "candidate", text: `Recorded ${marker(name)}` };
			}
		},
	};
	if (stage === "launch") options.parent = recipient;
	else
		assert.throws(
			() =>
				session.worker({
					...options,
					parent: { ...recipient, runId: "other" },
				}),
			/original parent/,
		);
	return session.worker(options);
}

function projection({ parent, result }) {
	const name = parent.call.arguments.target;
	assert.deepEqual(result, receipt(name));
	return {
		access: access.signal,
		outcome: {
			kind: "effect",
			receipt: { line: result.outcome.receipt.line, target: name },
		},
	};
}

async function collect(request) {
	const name = request.call.arguments.target;
	const worker = workers.get(name);
	const { runId } = sessions.get(name).requests.current().current;
	const reply = await worker.retryDelivery(runId);
	return worker.handoff(
		sessions.get("parent"),
		reply,
		source(name),
		projection,
	);
}

function parent() {
	const handler = {
		tool: tool("collect"),
		authorize: (_, signal) => signal,
		execute: collect,
	};
	return sessions.get("parent").worker({
		assignmentId: "notes",
		engine,
		applies: () => true,
		verifyResult(result) {
			const name = result.call.arguments.target;
			const proof = ledger(source(name));
			return (
				!!proof &&
				!access.signal.aborted &&
				isDeepStrictEqual(result, {
					runId: "parent",
					call: call("collect", name, name),
					outcome: {
						kind: "effect",
						receipt: { line: proof.outcome.receipt.line, target: name },
					},
				})
			);
		},
		recovery: { handlers: () => [handler], read: collect },
		async *model(turn, _, context) {
			record("parent", turn, context);
			if (!turn.results.length)
				yield { kind: "calls", calls: commands("parent") };
			else {
				assert.deepEqual(
					turn.results.map((r) => r.outcome.receipt.target),
					names,
				);
				yield { kind: "candidate", text: names.join(" and ") };
			}
		},
	});
}

async function open() {
	const ids = load("ids.json") ?? {};
	for (const name of people) {
		const session = openSession({
			directory: stage === "launch" ? "original" : "copy",
			title: "Notes",
			id: ids[name],
		});
		sessions.set(name, session);
		if (stage === "launch") {
			ids[name] = session.id;
			await seed(session, name);
		}
	}
	if (stage === "launch") save("ids.json", ids);
	workers.set("parent", parent());
	for (const name of names) workers.set(name, child(name));
}

function start(name) {
	const worker = workers.get(name);
	return last(
		worker.run({
			kind: "start",
			version,
			runId: name,
			input: name === "parent" ? "Collect the notes." : `Record ${name}.`,
			instructions: `Keep ${marker(name)} here.`,
			tools: worker.dispatcher.discover(),
		}),
		"calls",
	);
}

function submit(name, event, report, kind) {
	assert.equal(report.status, "complete");
	return last(
		workers.get(name).run({
			version,
			runId: event.runId,
			revision: event.revision,
			kind: "results",
			results: report.results,
		}),
		kind,
	);
}

async function launch() {
	await start("parent");
	const events = new Map();
	for (const name of names) events.set(name, await start(name));
	if (second) {
		const event = events.get(first);
		const worker = workers.get(second);
		assert.equal(event.sessionId, sessions.get(first).id);
		await assert.rejects(
			Array.fromAsync(worker.run({ ...event, kind: "cancel" })),
			/worker/,
		);
		await assert.rejects(worker.dispatcher.dispatch(event), /worker/);
		assert.equal(await worker.isCurrent(event), false);
	}
	for (const name of names) {
		const request = events.get(name);
		const read = await workers.get(name).dispatcher.dispatch(request);
		events.set(name, await submit(name, request, read, "calls"));
	}
	for (const name of names) {
		const event = events.get(name);
		const worker = workers.get(name);
		if (scenario === "stop" && name === first) {
			await last(worker.run({ ...event, kind: "cancel" }), "cancelled");
			assert.notEqual(
				(await worker.dispatcher.dispatch(event)).status,
				"complete",
			);
			continue;
		}
		const report = await worker.dispatcher.dispatch(event);
		if (name === first) {
			assert.equal(report.status, scenario === "lost" ? "missing" : "complete");
			continue;
		}
		await submit(name, event, report, "candidate");
	}
	process.exit(23);
}

async function resume() {
	const session = sessions.get(first);
	const worker = workers.get(first);
	const parent = sessions.get("parent");
	const before = modelLog();
	if (second) {
		assert.equal(before.at(-1).sessionId, sessions.get(second).id);
		await last(workers.get(second).resume(), "saved");
		assert.deepEqual(modelLog(), before);
	}
	const host = workers.get("parent");
	let waiting = await last(host.resume(), "resumed");
	assert.deepEqual(waiting.pending, commands("parent"));
	if (scenario === "stop") {
		await assert.rejects(Array.fromAsync(worker.resume()), /stopped/);
		assert.equal(await worker.retryDelivery(first), undefined);
		assert.equal(
			(await collect({ call: call("collect", second, second) })).outcome.receipt
				.line,
			1,
		);
		assert.equal(session.lastTurn().status, "cancelled");
		return;
	}
	assert.equal(session.requests.current().current.runId, first);
	let reply;
	if (scenario === "revoke") {
		revoked.add(first);
		const reconciled = await last(worker.resume(), "candidate");
		assert.match(reconciled.text, /already confirmed/);
		assert.deepEqual(modelLog().at(-1).results, [receipt(first)]);
		const { runId, revision } = session.requests.current().current;
		reply = await last(
			worker.run({
				kind: "correct",
				version,
				runId,
				revision,
				nextRunId: "replacement",
				input: "Only report the line.",
			}),
			"candidate",
		);
	} else {
		const event = await last(worker.resume(), "resumed");
		assert.deepEqual(event.pending, [source(first).call]);
		assert.equal(event.runId, first);
		const report = await worker.dispatcher.dispatch(event);
		assert.deepEqual(report.results, [ledger(source(first))]);
		reply = await submit(first, event, report, "candidate");
	}
	assert.equal(
		modelLog().length,
		before.length + (scenario === "revoke" ? 2 : 1),
	);
	assert.equal(
		await worker.handoff(
			parent,
			{ ...reply, sessionId: parent.id },
			source(first),
			assert.fail,
		),
		undefined,
	);
	assert.equal(
		await worker.handoff(session, reply, source(first), assert.fail),
		undefined,
	);
	if (second)
		assert.equal(
			await worker.handoff(parent, reply, source(second), assert.fail),
			undefined,
		);
	assert.equal(
		await worker.handoff(parent, reply, source(first), () => undefined),
		undefined,
	);
	assert.equal(
		await worker.handoff(parent, reply, undefined, () => ({
			access: access.signal,
			outcome: { kind: "effect", receipt: { line: 1 } },
		})),
		undefined,
	);
	assert.deepEqual(
		await worker.handoff(parent, reply, undefined, ({ answer }) => ({
			access: access.signal,
			outcome: { kind: "value", value: answer.split(" ")[0] },
		})),
		{
			runId: "parent",
			call: commands("parent")[0],
			outcome: { kind: "value", value: reply.text.split(" ")[0] },
		},
	);
	const blocked = new AbortController();
	assert.equal(
		await worker.handoff(parent, reply, source(first), (share) => {
			const grant = { ...projection(share), access: blocked.signal };
			queueMicrotask(() => blocked.abort());
			return grant;
		}),
		undefined,
	);
	if (scenario === "correct") {
		const changed = await worker.handoff(
			parent,
			reply,
			source(first),
			async (share) => {
				waiting = await last(host.resume(), "resumed");
				return projection(share);
			},
		);
		assert.equal(changed, undefined);
		const begun = Promise.withResolvers();
		const finish = Promise.withResolvers();
		const stale = worker.handoff(
			parent,
			reply,
			source(first),
			async (share) => {
				begun.resolve();
				await finish.promise;
				return projection(share);
			},
		);
		await begun.promise;
		reply = await last(
			worker.run({
				...reply,
				kind: "correct",
				nextRunId: "replacement",
				input: "Only report the line.",
			}),
			"candidate",
		);
		finish.resolve();
		assert.equal(await stale, undefined);
		assert.equal((await worker.retryDelivery(first)).kind, "superseded");
		assert.match(reply.text, /Corrected/);
	}
	const accepted = await worker.handoff(
		parent,
		reply,
		source(first),
		projection,
	);
	assert.deepEqual(
		await worker.handoff(parent, reply, source(first), projection),
		accepted,
	);
	assert.deepEqual(accepted, {
		runId: "parent",
		call: commands("parent")[0],
		outcome: { kind: "effect", receipt: { line: 1, target: first } },
	});
	const report = await host.dispatcher.dispatch(waiting);
	assert.equal(report.status, "complete");
	assert.deepEqual(report.results[0], accepted);
	assert.deepEqual(
		(await host.dispatcher.dispatch(waiting)).results,
		report.results,
	);
	await submit("parent", waiting, report, "candidate");
	assert.equal(
		await worker.handoff(parent, reply, source(first), assert.fail),
		undefined,
	);
	assert.equal(parent.lastTurn().status, "answered");
}

async function reopen() {
	if (scenario === "revoke") revoked.add(first);
	assert.equal(load("unrelated-store.json"), undefined);
	const before = modelLog();
	for (const name of people) {
		const session = sessions.get(name);
		if (scenario === "stop" && name !== second) continue;
		const answer = await last(workers.get(name).resume(), "saved");
		assert.equal(session.history().at(-1).content, answer.text);
		assert.equal(session.turnCount(), 2);
	}
	assert.deepEqual(modelLog(), before);
	const { attempts, lookups } = service();
	assert.deepEqual(
		attempts.filter(({ call }) => call.name === "append"),
		(scenario === "stop" ? [second] : names).map(source),
	);
	assert.deepEqual(lookups, scenario === "lost" ? [source(first)] : []);
	for (const [index, request] of before.entries()) {
		assert.equal(
			request.previous,
			before
				.slice(0, index)
				.findLastIndex((r) => r.sessionId === request.sessionId),
		);
	}
}

if (stage) {
	await open();
	try {
		if (stage === "launch") await launch();
		if (stage === "resume") await resume();
		if (stage === "reopen") await reopen();
	} finally {
		for (const session of sessions.values()) session.close();
	}
} else {
	for (const scenario of [
		"single",
		"lost",
		"reverse",
		"correct",
		"revoke",
		"stop",
	]) {
		const cwd = mkdtempSync(join(tmpdir(), "worker sessions "));
		try {
			for (const stage of ["launch", "resume", "reopen"]) {
				if (stage === "resume")
					cpSync(join(cwd, "original"), join(cwd, "copy"), { recursive: true });
				const result = spawnSync(
					process.execPath,
					[process.argv[1], scenario, stage],
					{ cwd, encoding: "utf8" },
				);
				assert.ifError(result.error);
				assert.equal(
					result.status,
					stage === "launch" ? 23 : 0,
					[scenario, stage, result.stdout, result.stderr].join(" "),
				);
			}
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	}
}
