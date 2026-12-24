import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { createDshEngine } from "@acuo/theseus/dsh";
import { listSessions, openSession } from "@acuo/theseus/sessions";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";
import { load, notebook, save } from "./recovery-host.mjs";

const first = "When does order 218 ship?";
const second = "Can it be held?";
const calls = ["Iris", "Moss"].map((text, index) => ({
	id: index ? "B" : "A",
	name: "append",
	arguments: { text },
}));
const interrupted = 23;
const options = { directory: "sessions" };

async function ask(session, input) {
	const before = session.history();
	const harness = createHarness({
		store: session.store,
		verifyResult: () => false,
		async *model(turn) {
			assert.equal(turn.input, input);
			if (turn.input === first) {
				assert.deepEqual(before, []);
				yield { kind: "candidate", text: "Thursday." };
				return;
			}
			assert.deepEqual(before, [
				{ role: "user", content: first },
				{ role: "assistant", content: "Thursday." },
			]);
			yield {
				kind: "candidate",
				text: `I can check order ${before[0].content.match(/\d+/)[0]}.`,
			};
		},
	});
	const command = await session.start(input);
	const events = await Array.fromAsync(
		harness.run({
			version: protocolVersion,
			...command,
			instructions: "",
			tools: [],
		}),
	);
	assert.deepEqual(
		events.map((e) => e.kind),
		["started", "candidate"],
	);
	const state = await session.current();
	assert.equal(state.runId, command.runId);
	assert.equal(
		state.candidate,
		input === first ? "Thursday." : "I can check order 218.",
	);
	assert.equal(await session.store.commit(state, 0), false);
	return state.runId;
}

async function chat(stage) {
	const [saved] = listSessions(options);
	const session = openSession({ ...options, id: saved?.id, title: "Orders" });
	try {
		if (stage === "ask") {
			const runId = await ask(session, first);
			save("order.json", { id: session.id, runId });
			return;
		}
		const { id, runId } = load("order.json");
		assert.equal(session.id, id);
		assert.equal((await session.current()).runId, runId);
		assert.notEqual(await ask(session, second), runId);
		assert.equal((await session.store.load(runId)).status, "answered");
		assert.deepEqual(
			session.history().map((m) => m.content),
			[first, "Thursday.", second, "I can check order 218."],
		);
		const fresh = openSession({ ...options, title: "Orders" });
		try {
			assert.deepEqual(fresh.history(), []);
			assert.equal(await fresh.store.load(runId), undefined);
			await ask(fresh, first);
			assert.notEqual(fresh.id, id);
		} finally {
			fresh.close();
		}
		const choices = listSessions(options);
		assert.deepEqual(
			choices.map((s) => s.title),
			["Orders", "Orders"],
		);
		assert.equal(choices.find((s) => s.id === id).lastInput, second);
		mkdirSync("other");
		for (const scope of [{ project: "other" }, { host: "different" }]) {
			assert.deepEqual(listSessions({ ...options, ...scope }), []);
			assert.throws(
				() => openSession({ ...options, ...scope, id }),
				/conversation/i,
			);
		}
		assert.throws(
			() => openSession({ ...options, id: "../orders" }),
			/conversation/i,
		);
	} finally {
		session.close();
	}
}

function inspect(sql, root = "sessions") {
	const directory = join(root, readdirSync(root)[0]);
	const db = new DatabaseSync(join(directory, "sessions.sqlite"));
	try {
		db.exec(sql);
	} finally {
		db.close();
	}
}

function supplied(file) {
	return {
		load(runId, offset) {
			const record = load(file);
			if (record?.runId === runId && record.offset === offset) return record;
		},
		commit(next, previous) {
			if ((load(file)?.revision ?? 0) !== previous) return false;
			save(file, next);
			return true;
		},
	};
}

async function work(scenario, stage) {
	const scope = stage === "copy" ? { directory: "copy" } : options;
	const [saved] = listSessions(scope);
	if (stage === "contend") {
		assert.throws(
			() => openSession({ ...options, id: saved.id }),
			/already open/,
		);
		return;
	}
	const session = openSession({ ...scope, id: saved?.id, title: "Notebook" });
	try {
		const external = scenario === "custom";
		const store = external ? supplied("private-run.json") : session.store;
		const journal = external
			? supplied("private-journal.json")
			: session.journal;
		const engine = createDshEngine({ contextTokens: 8192, outputTokens: 1024 });
		const start = stage === "start";
		const launch = start
			? await session.start("Add Iris and Moss.", { store, journal })
			: undefined;
		if (launch)
			save("permission.json", { runId: launch.runId, calls, scenario });
		const { runId } = load("permission.json");
		const verifyResult = (result) => {
			if (result.outcome.kind === "effect")
				return load("receipts.json").some((r) => isDeepStrictEqual(r, result));
			if (result.outcome.kind === "denied") return scenario === "deny";
			return (
				isDeepStrictEqual(load("decision.json"), {
					runId,
					call: result.call,
					occurred: true,
				}) &&
				isDeepStrictEqual(result.outcome, {
					kind: "value",
					value: { confirmedBy: "user", occurred: true },
				})
			);
		};
		const handler = {
			tool: {
				name: "append",
				description: "Append a notebook line",
				schema: { type: "object" },
			},
			authorize({ call }, signal) {
				if (stage === "race" && call.id === "B") {
					process.send("ready");
					return once(process, "message").then(() => signal);
				}
				return scenario === "deny" && call.id === "B" ? false : signal;
			},
			execute(request) {
				const result = notebook({ kind: "append", request });
				if (
					start &&
					request.call.id === "B" &&
					["unknown", "saved"].includes(scenario)
				)
					process.exit(interrupted);
				return result;
			},
		};
		const dispatch = createRecoverableDispatcher({
			store,
			journal,
			handlers: () => [handler],
			verifyResult,
			read: ({ call }) =>
				load("receipts.json")?.find((r) => r.call.id === call.id),
			trace({ index, kind }) {
				if (
					start &&
					index === 0 &&
					kind === "effect" &&
					[
						"between",
						"race",
						"deny",
						"cancel",
						"missing",
						"incompatible",
						"custom",
						"suspended",
						"backup",
					].includes(scenario)
				)
					process.exit(interrupted);
			},
		});
		const harness = createHarness({
			store,
			engine,
			verifyResult,
			async *model(turn) {
				if (!turn.results.length) {
					assert.ok(start);
					yield { kind: "calls", calls };
					return;
				}
				assert.deepEqual(
					turn.results.map((r) => r.call),
					calls,
				);
				yield { kind: "candidate", text: "Ready" };
			},
		});
		const host = { store, journal, harness, engine };
		const command = async (input) => {
			const events = await Array.fromAsync(
				harness.run({ version: protocolVersion, ...input }),
			);
			for (const event of events) {
				if (external && event.kind === "candidate") process.exit(interrupted);
				session.observe(event);
			}
			return events.at(-1);
		};
		if (stage === "check") {
			assert.deepEqual(session.history(), []);
			assert.equal((await session.current(host)).status, "answered");
			assert.deepEqual(
				session.history().map((m) => m.content),
				["Add Iris and Moss.", "Ready"],
			);
			session.observe({
				kind: "candidate",
				text: "Late reply",
				revision: 100,
				runId,
				version: protocolVersion,
			});
			assert.equal(session.history().at(-1).content, "Ready");
			assert.throws(() => session.store.load(runId), /original host/);
			assert.deepEqual(
				load("private-journal.json").entries.map((e) => e.kind),
				["stored", "stored"],
			);
			return;
		}
		if (external && !start) {
			const before = await session.current(host);
			await assert.rejects(
				session.resume({ ...host, journal: undefined }),
				/journal/,
			);
			await assert.rejects(
				session.resume({ ...host, store: undefined }),
				/original host/,
			);
			assert.deepEqual(await session.current(host), before);
		}
		if (stage === "pause" || stage === "original") {
			const before = await session.current();
			assert.equal(before.status, "waiting");
			assert.deepEqual(
				(await journal.load(runId, 0)).entries.map((e) => e.kind),
				["stored", "ready"],
			);
			if (stage === "pause")
				await command({ kind: "suspend", runId, revision: before.revision });
			return;
		}
		if (stage === "missing") {
			await assert.rejects(session.resume(host), /journal/i);
			return;
		}
		if (stage === "incompatible") {
			const before = await session.current();
			await assert.rejects(
				session.resume({ ...host, engine: undefined }),
				/checkpoint/i,
			);
			await assert.rejects(
				session.resume({
					...host,
					engine: {
						validate() {
							throw new Error("Incompatible checkpoint");
						},
					},
				}),
				/checkpoint/i,
			);
			assert.deepEqual(await session.current(), before);
			return;
		}
		if (stage === "cancel") {
			const { revision } = await session.current();
			await command({ kind: "cancel", runId, revision });
			return;
		}
		if (stage === "late") {
			const before = await session.current();
			assert.equal(before.status, "cancelled");
			await assert.rejects(session.resume(host), /cancel/i);
			await assert.rejects(
				command({
					kind: "results",
					runId,
					revision: before.revision - 1,
					results: load("receipts.json"),
				}),
			);
			assert.deepEqual(await session.current(), before);
			return;
		}
		const event = await command(
			start
				? { ...launch, tools: dispatch.discover(), instructions: "" }
				: await session.resume(host),
		);
		assert.equal(event.runId, runId);
		if (event.kind === "candidate") {
			assert.equal(scenario, "accepted");
			assert.equal((await session.current()).results.length, 2);
			return;
		}
		assert.deepEqual(event.calls ?? event.pending, calls);
		const report = await dispatch.dispatch(event);
		if (stage === "confirm") {
			assert.equal(report.status, "missing");
			assert.deepEqual(report.results, load("receipts.json"));
			assert.deepEqual(report.unresolved, { runId, call: calls[1] });
			const decision = { ...report.unresolved, occurred: true };
			save("decision.json", decision);
			assert.ok(await dispatch.confirm(event, decision));
			process.exit(interrupted);
		}
		assert.equal(report.status, "complete");
		if (start && scenario === "delivery") process.exit(interrupted);
		const record = await journal.load(runId, 0);
		assert.equal(await journal.commit(record, 0), false);
		if (scenario === "unknown") {
			assert.deepEqual(
				record.entries.map((e) => e.kind),
				["stored", "confirmed"],
			);
			assert.equal(report.userConfirmations, 1);
		}
		if (scenario === "deny")
			assert.equal(report.results[1].outcome.kind, "denied");
		const input = {
			kind: "results",
			runId,
			revision: event.revision,
			results: report.results,
		};
		if (start && scenario === "failure") {
			const before = await session.current();
			inspect(
				"CREATE TRIGGER fail BEFORE UPDATE ON turns BEGIN SELECT RAISE(ABORT, 'full'); END;",
			);
			await assert.rejects(command(input), /save/i);
			assert.deepEqual(await session.current(), before);
			assert.deepEqual(await journal.load(runId, 0), record);
			inspect("DROP TRIGGER fail");
			process.exit(interrupted);
		}
		if (start && scenario === "accepted") {
			for await (const update of harness.run({
				...input,
				version: protocolVersion,
			})) {
				assert.equal(update.kind, "accepted");
				process.exit(interrupted);
			}
		}
		assert.equal((await command(input)).kind, "candidate");
		assert.deepEqual((await session.current()).results, report.results);
	} finally {
		session.close();
	}
}

async function exercise(scenario) {
	const cwd = mkdtempSync(join(tmpdir(), "sessions "));
	const step = (stage, status = 0) => {
		const child = spawnSync(
			process.execPath,
			[process.argv[1], scenario, stage],
			{ cwd, encoding: "utf8" },
		);
		assert.ifError(child.error);
		assert.equal(child.status, status, `${scenario} ${stage} ${child.stderr}`);
		assert.equal(child.stdout, "");
		assert.equal(child.stderr, "");
	};
	try {
		if (scenario === "chat") {
			step("ask");
			step("follow");
			return;
		}
		step("start", interrupted);
		switch (scenario) {
			case "custom":
				step("resume", interrupted);
				step("check");
				break;
			case "backup":
				cpSync(join(cwd, "sessions"), join(cwd, "copy"), { recursive: true });
				step("copy");
				step("original");
				break;
			case "suspended":
				step("pause");
				step("resume");
				break;
			case "unknown":
				step("confirm", interrupted);
				step("resume");
				break;
			case "race": {
				const worker = spawn(
					process.execPath,
					[process.argv[1], scenario, "race"],
					{ cwd, stdio: ["ignore", "inherit", "inherit", "ipc"] },
				);
				const ended = once(worker, "exit");
				try {
					assert.deepEqual(
						await Promise.race([once(worker, "message"), ended]).then(
							(parts) => parts[0],
						),
						"ready",
					);
					step("contend");
					worker.send("finish");
					assert.equal((await ended)[0], 0);
				} finally {
					if (worker.exitCode === null) worker.kill();
				}
				break;
			}
			case "cancel":
				step("cancel");
				step("late");
				break;
			case "missing": {
				inspect("DELETE FROM journal", join(cwd, "sessions"));
				step("missing");
				break;
			}
			case "incompatible":
				step("incompatible");
				step("resume");
				break;
			default:
				step("resume");
		}
		const ledger = load(join(cwd, "service.json"));
		const one = ["deny", "cancel", "missing"].includes(scenario);
		assert.deepEqual(ledger.attempts, one ? ["A"] : ["A", "B"]);
		assert.deepEqual(ledger.lines, one ? ["Iris"] : ["Iris", "Moss"]);
		assert.deepEqual(ledger.lookups, []);
		assert.equal(
			load(join(cwd, "receipts.json")).length,
			one || scenario === "unknown" ? 1 : 2,
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

const [scenario, stage] = process.argv.slice(2);
if (scenario === "chat") await chat(stage);
else if (scenario) await work(scenario, stage);
else {
	for (const name of [
		"chat",
		"custom",
		"backup",
		"suspended",
		"between",
		"saved",
		"delivery",
		"accepted",
		"unknown",
		"race",
		"deny",
		"cancel",
		"missing",
		"incompatible",
		"failure",
	])
		await exercise(name);
}
