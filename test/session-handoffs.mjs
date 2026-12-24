import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { listSessions, openSession } from "@acuo/theseus/sessions";
import {
	createDispatcher,
	createRecoverableDispatcher,
} from "@acuo/theseus/tools";
import { load, save } from "./recovery-host.mjs";

const options = { directory: "sessions" };
const exit = 23;
const input = "Add Iris";
const call = { id: "a", name: "append", arguments: { text: "Iris" } };
const handler = {
	tool: {
		name: "append",
		description: "Append a line",
		schema: { type: "object" },
	},
	authorize: (_request, signal) => signal,
	execute(request) {
		const lines = load("lines.json") ?? [];
		lines.push(request.call.arguments.text);
		save("lines.json", lines);
		const result = {
			...request,
			outcome: { kind: "effect", receipt: { line: lines.length } },
		};
		save("receipt.json", result);
		return result;
	},
};

function adapter(file) {
	return {
		async load(runId, offset) {
			const item = load(file);
			if (item?.runId === runId && item.offset === offset) return item;
		},
		async commit(next, previous) {
			if ((load(file)?.revision ?? 0) !== previous) return false;
			save(file, next);
			if (next.offset === 0 && next.revision === 1)
				save(join(dirname(file), "ready.json"), next);
			return true;
		},
	};
}

function hostFor(store, journal) {
	const verifyResult = (result) =>
		isDeepStrictEqual(load("receipt.json"), result);
	const harness = createHarness({
		store,
		verifyResult,
		async *model(turn) {
			if (turn.input === input && !turn.results.length)
				yield { kind: "calls", calls: [call] };
			else yield { kind: "candidate", text: "Done" };
		},
	});
	const dispatcher = createRecoverableDispatcher({
		store,
		journal,
		handlers: () => [handler],
		verifyResult,
		read: () => load("receipt.json"),
	});
	return { store, journal, harness, dispatcher };
}

async function send(session, host, request) {
	const command = { version: protocolVersion, ...request };
	if (request.kind === "start") {
		command.instructions = "";
		command.tools = host.dispatcher.discover();
	}
	let last;
	for await (const event of host.harness.run(command)) {
		session.observe(event);
		last = event;
	}
	return last;
}

async function effects(sources, scenario, stage) {
	const [summary] = listSessions(options);
	const session = openSession({ ...options, id: summary?.id });
	const externalStore = sources[0] === "h";
	const externalJournal = sources[1] === "h";
	const store = externalStore ? adapter("run.json") : session.store;
	const journal = externalJournal ? adapter("journal.json") : session.journal;
	const host = hostFor(store, journal);
	try {
		if (stage === "launch") {
			const launch = await session.start(input, host);
			save("launch.json", launch);
			const event = await send(session, host, launch);
			assert.equal(event.kind, "calls");
			if (scenario === "before") process.exit(exit);
			const report = await host.dispatcher.dispatch(event);
			assert.equal(report.status, "complete");
			assert.deepEqual(load("lines.json"), ["Iris"]);
			process.exit(exit);
		}
		const launch = load("launch.json");
		const before = await session.current(host);
		assert.equal(before.runId, launch.runId);
		assert.equal(before.status, "waiting");
		const switched = externalJournal ? session.journal : adapter("other.json");
		await assert.rejects(
			session.resume({ ...host, journal: switched }),
			/journal/i,
		);
		if (externalJournal) {
			await assert.rejects(
				session.resume({ ...host, journal: undefined }),
				/journal/i,
			);
			if (scenario === "after") {
				await assert.rejects(
					session.resume({ ...host, journal: adapter("missing.json") }),
					/journal/i,
				);
				await assert.rejects(
					session.resume({ ...host, journal: adapter("ready.json") }),
					/journal/i,
				);
				const swapped = load("journal.json");
				swapped.entries[0] = { kind: "ready", call };
				save("swapped.json", swapped);
				await assert.rejects(
					session.resume({ ...host, journal: adapter("swapped.json") }),
					/journal/i,
				);
				swapped.revision++;
				save("swapped.json", swapped);
				await assert.rejects(
					session.resume({ ...host, journal: adapter("swapped.json") }),
					/journal/i,
				);
			} else {
				assert.equal(await journal.load(launch.runId, 0), undefined);
			}
		}
		assert.deepEqual(await session.current(host), before);
		const owner = sources === "ll" ? { harness: host.harness } : host;
		const event = await send(session, host, await session.resume(owner));
		assert.equal(event.runId, launch.runId);
		assert.equal(event.kind, "resumed");
		assert.deepEqual(event.pending, [call]);
		const wrong = hostFor(store, switched);
		assert.notEqual(
			(await wrong.dispatcher.dispatch(event)).status,
			"complete",
		);
		const plain = createDispatcher({ store, handlers: () => [handler] });
		assert.notEqual((await plain.dispatch(event)).status, "complete");
		assert.equal(load("lines.json")?.length ?? 0, scenario === "after" ? 1 : 0);
		const report = await host.dispatcher.dispatch(event);
		assert.equal(report.status, "complete");
		assert.deepEqual(report.results, [load("receipt.json")]);
		const answer = await send(session, host, {
			kind: "results",
			runId: event.runId,
			revision: event.revision,
			results: report.results,
		});
		assert.equal(answer.kind, "candidate");
		assert.deepEqual(
			session.history().map((m) => m.content),
			[input, "Done"],
		);
	} finally {
		session.close();
	}
}

async function isolation() {
	const project = mkdtempSync(join(tmpdir(), "session adapters "));
	const scope = { directory: join(project, "sessions"), project };
	let session = openSession(scope);
	try {
		const store = adapter(join(project, "host.json"));
		const journal = adapter(join(project, "journal.json"));
		const host = hostFor(store, journal);
		const launch = await session.start(input, host);
		const event = await send(session, host, launch);
		const snapshot = await session.current(host);
		const denied = () => [{ ...handler, authorize: () => false }];
		const independent = createRecoverableDispatcher({
			store: { load: () => snapshot },
			journal: adapter(join(project, "independent.json")),
			handlers: denied,
			verifyResult: (r) => r.outcome.kind === "denied",
			read: () => undefined,
		});
		assert.equal((await independent.dispatch(event)).status, "complete");
		assert.equal(await journal.load(event.runId, 0), undefined);
		session.close();
		session = openSession({ ...scope, id: session.id });
		const resumed = await send(session, host, await session.resume(host));
		assert.equal(resumed.kind, "resumed");
		const exclusive = createRecoverableDispatcher({
			store,
			journal,
			handlers: denied,
			verifyResult: (r) => r.outcome.kind === "denied",
			read: () => undefined,
		});
		assert.equal((await exclusive.dispatch(resumed)).status, "complete");
		session.close();
		session = openSession(scope);
		const plain = hostFor(session.store, undefined);
		plain.dispatcher = createDispatcher({
			store: session.store,
			handlers: denied,
		});
		const pending = await send(
			session,
			plain,
			await session.start(input, plain),
		);
		assert.equal((await plain.dispatcher.dispatch(pending)).status, "complete");
		assert.notEqual(
			(await plain.dispatcher.dispatch(pending)).status,
			"complete",
		);
		await assert.rejects(session.resume(plain), /journal/i);
	} finally {
		session.close();
		rmSync(project, { recursive: true, force: true });
	}
}

async function firstSave(scenario, stage) {
	const [summary] = listSessions(options);
	const session = openSession({ ...options, id: summary?.id });
	const store = adapter("run.json");
	const journal = adapter("journal.json");
	const host = hostFor(store, journal);
	try {
		if (stage === "launch") {
			const local = hostFor(session.store, session.journal);
			await send(session, local, await session.start("First", local));
			const commit = store.commit;
			store.commit = async (...args) => {
				if (scenario === "acknowledgement") await commit(...args);
				throw new Error("Unavailable");
			};
			const launch = await session.start("Follow-up", host);
			save("launch.json", launch);
			await assert.rejects(send(session, host, launch), /Unavailable/);
			process.exit(exit);
		}
		const launch = load("launch.json");
		assert.deepEqual(
			session.history().map((m) => m.content),
			["First", "Done"],
		);
		await assert.rejects(
			session.resume({ ...host, store: undefined }),
			/host/i,
		);
		await assert.rejects(
			session.resume({
				...host,
				store: {
					load() {
						throw new Error("Unavailable");
					},
				},
			}),
			/Unavailable/,
		);
		await assert.rejects(session.start("Replacement", host));
		if (scenario === "acknowledgement") {
			assert.equal((await session.current(host)).status, "running");
			await assert.rejects(
				session.resume({ ...host, store: { load: () => undefined } }),
				/original host/,
			);
		}
		if (scenario === "failed") {
			const lost = {
				...host,
				journal: { load: () => ({ runId: launch.runId, offset: 0 }) },
			};
			await assert.rejects(session.resume(lost), /journal/i);
			assert.equal(await session.current(host), undefined);
		}
		const request = await session.resume(host);
		if (scenario === "failed") assert.deepEqual(request, launch);
		else {
			assert.equal(request.kind, "resume");
			assert.equal(request.runId, launch.runId);
		}
		const answer = await send(session, host, request);
		assert.equal(answer.kind, "candidate");
		assert.deepEqual(
			session.history().map((m) => m.content),
			["First", "Done", "Follow-up", "Done"],
		);
	} finally {
		session.close();
	}
}

function exercise(sources, scenario) {
	const cwd = mkdtempSync(join(tmpdir(), "session-handoff "));
	try {
		for (const stage of ["launch", "reopen"]) {
			const result = spawnSync(
				process.execPath,
				[process.argv[1], sources, scenario, stage],
				{ cwd, encoding: "utf8" },
			);
			assert.ifError(result.error);
			assert.equal(
				result.status,
				stage === "launch" ? exit : 0,
				`${sources} ${scenario} ${stage} ${result.stderr}`,
			);
			assert.equal(result.stdout, "");
			assert.equal(result.stderr, "");
		}
		if (sources !== "first")
			assert.deepEqual(load(join(cwd, "lines.json")), ["Iris"]);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

const [sources, scenario, stage] = process.argv.slice(2);
if (sources === "first") await firstSave(scenario, stage);
else if (sources) await effects(sources, scenario, stage);
else {
	await isolation();
	for (const selection of ["lh", "hl", "hh", "ll"])
		for (const point of ["after", "before"]) exercise(selection, point);
	for (const failure of ["failed", "acknowledgement"])
		exercise("first", failure);
}
