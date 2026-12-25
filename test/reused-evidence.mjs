import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHarness } from "@acuo/theseus";
import { createEngine } from "@acuo/theseus/engine";
import { runHost } from "@acuo/theseus/host";
import { createFileReader, selectTools } from "@acuo/theseus/selection";
import { openSession } from "@acuo/theseus/sessions";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";

const connection = { provider: "local", model: "scripted" };
const route = "Read the active route.";
const prepare = "Prepare the booking count.";
const platform = "Check the first matching platform.";
const question = "What did you find?";
const unrelated = "Count local tickets.";
const line = { kind: "range", from: 1 };
const ready = "Ready.";

function read(id, path, select) {
	return { id, name: "read_file", arguments: { path, select } };
}

function removeSource(directory, run) {
	const file = readdirSync(directory)
		.map((name) => join(directory, name, "sessions.sqlite"))
		.find(existsSync);
	assert.ok(file);
	const db = new DatabaseSync(file);
	try {
		assert.equal(
			db.prepare("DELETE FROM model_turns WHERE run=?").run(run).changes,
			1,
		);
	} finally {
		db.close();
	}
}

async function exercise({ base, phase, mode, resume }) {
	const project = join(base, "schedule");
	const directory = join(base, "records");
	const current = join(project, "route.txt");
	const ledger = join(project, "bookings.txt");
	const pause = phase === "restart";
	const renewal = phase === "renew" || phase === "renew answer";
	const fresh = renewal || phase === "fresh";
	const grant = new AbortController();
	const direct = phase === "direct" || phase === "direct chain";
	const standalone = direct || phase === "without history";
	const approval =
		pause || phase === "approval" || (standalone && phase !== "direct chain");
	const beforeReuse = phase === "before reuse" || phase === "direct chain";
	let id = resume?.session;
	let changed = false;
	let answered = 0;
	const valid = mode === "none";
	function change(source) {
		if (changed || valid) return;
		changed = true;
		if (mode === "replace") writeFileSync(current, "Local");
		if (mode === "remove") unlinkSync(current);
		if (mode === "missing") removeSource(directory, source);
	}
	async function ask(input, source) {
		const session = openSession({ directory, id });
		id = session.id;
		const { store, journal } = session;
		const previous = source && store.load(source).results.at(-1);
		const reader = createFileReader({
			directory,
			project,
			worker: "schedule",
			access(target) {
				if (changed && mode === "revoke" && target === current) return "denied";
				return approval && target === ledger ? "ask" : "allowed";
			},
			approve() {
				if (pause && !resume) return;
				change(source);
				return true;
			},
		});
		const dispatcher = createRecoverableDispatcher({
			...reader,
			store,
			journal,
		});
		const reads = dispatcher.discover();
		const engine = direct
			? undefined
			: createEngine({
					contextTokens: 16384,
					outputTokens: 512,
					...(!standalone && {
						async context({ tools }, signal) {
							return {
								history: await session.requestHistory(
									{ tools, connection, verifyResult: reader.canReplay },
									signal,
								),
							};
						},
					}),
				});
		const adapters = {
			store,
			engine,
			verifyResult: reader.verifyResult,
			model: reader.model(async function* (turn, _, context) {
				if (context) session.recordModel(turn.runId, context);
				const { results } = turn;
				if (input === question) {
					const history = JSON.stringify(context.history);
					if (!valid && phase !== "parallel" && !fresh)
						assert.doesNotMatch(
							history,
							/Express|Counting bookings|Finding a platform|West/,
						);
					const last = context.history.findLast((m) => m.role === "tool");
					const value = last && JSON.parse(last.content);
					yield {
						kind: "candidate",
						text: value ? String(value.count ?? value.content) : "Unknown.",
					};
					return;
				}
				if (!results.length) {
					const row = read("source", "route.txt", line);
					const total = read("total", "bookings.txt", {
						kind: "count",
						contains: "Local",
					});
					const calls =
						input === platform
							? [previous.call]
							: input === unrelated
								? [row, total]
								: [row];
					yield { kind: "calls", calls };
				} else if (input === prepare && results.length === 1) {
					const result = results[0];
					if (renewal && result.runId !== turn.runId) {
						assert.deepEqual(result, previous);
						if (phase === "renew") {
							grant.abort();
							change(source);
						}
						yield { kind: "candidate", text: ready };
						return;
					}
					if (!fresh) assert.deepEqual(result, previous);
					else assert.equal(result.runId, turn.runId);
					yield {
						kind: "calls",
						text: "Counting bookings.",
						calls: [
							read("total", "bookings.txt", {
								kind: "count",
								contains: result.outcome.value.content,
							}),
						],
					};
				} else if (input === platform && results.length === 1) {
					assert.deepEqual(results[0], previous);
					yield {
						kind: "calls",
						text: "Finding a platform.",
						calls: [
							read("seat", "platforms.txt", {
								kind: "range",
								from: results[0].outcome.value.first,
							}),
						],
					};
				} else {
					if (phase === "draft" && input === prepare) change(source);
					yield { kind: "candidate", text: ready };
				}
			}),
		};
		const options = selectTools(adapters, ({ runId }) => ({
			kind: "reads",
			reads,
			previous: previous ? [{ tool: reads[0], result: previous }] : [],
			async current(result, signal) {
				if (renewal && result.runId !== runId) return grant.signal;
				if (
					changed &&
					mode === "grant" &&
					result.runId !== runId &&
					result.call.arguments.path === "route.txt"
				)
					return false;
				return (await reader.verifyResult(result)) &&
					(result.runId === runId || (await reader.canReplay(result, reads[0])))
					? signal
					: false;
			},
			async answer(results) {
				if (input === prepare || input === platform) {
					answered++;
					if (phase === "renew answer" && results.length === 1) {
						assert.deepEqual(results[0], previous);
						grant.abort();
						change(source);
						return ready;
					}
					assert.equal(results.length, 2);
					if (!fresh) assert.deepEqual(results[0], previous);
					if (input === prepare) {
						assert.equal(
							results[1].call.arguments.select.contains,
							results[0].outcome.value.content,
						);
						if (phase === "answer") {
							await Promise.resolve();
							change(source);
						}
						return String(results[1].outcome.value.count);
					}
				}
				return ready;
			},
		}));
		const host = {
			store,
			journal,
			dispatcher,
			engine: options.engine,
			harness: createHarness(options),
		};
		try {
			const command = resume
				? await session.resume(host)
				: await session.start(input, host, { connection, expected: [] });
			const reply = await runHost(host, command);
			if (reply.kind === "pending") {
				assert.ok(pause && !resume);
				const { runId, revision } = reply.event;
				assert.equal(store.load(runId).fileDependencies[0].runId, source);
				assert.equal(
					(await runHost(host, { kind: "suspend", runId, revision })).kind,
					"suspended",
				);
				return;
			}
			assert.equal(reply.kind, "candidate");
			const state = store.load(reply.runId);
			assert.equal(reply.text, state.candidate);
			if (
				input === route ||
				(input === prepare && (phase === "chain" || beforeReuse))
			)
				assert.equal(
					session
						.stageContext()
						.commit([{ role: "assistant", content: "Checked." }]),
					true,
				);
			return state;
		} finally {
			session.close();
		}
	}
	if (!resume) {
		mkdirSync(project);
		writeFileSync(current, "Express");
		writeFileSync(ledger, "Express\nLocal\nLocal\n");
		writeFileSync(join(project, "platforms.txt"), "West\nEast\nEast");
	}
	const source = resume?.source ?? (await ask(route)).runId;
	if (phase === "fresh") change(source);
	const count = await ask(phase === "parallel" ? unrelated : prepare, source);
	if (pause && !resume) {
		assert.equal(count, undefined);
		execFileSync(
			process.execPath,
			[
				process.argv[1],
				JSON.stringify({ base, phase, mode, resume: { session: id, source } }),
			],
			{ stdio: "inherit" },
		);
		return;
	}
	if (phase === "parallel" || fresh) {
		assert.equal(count.fileDependencies, undefined);
		assert.equal(count.results.at(-1).outcome.value.count, 2);
		change(source);
	} else {
		assert.deepEqual(
			count.results.map(({ call }) => call.id),
			["total"],
		);
		assert.equal(count.fileDependencies[0].runId, source);
		if (approval || phase === "answer" || phase === "draft") {
			assert.equal(answered, Number(valid || phase === "answer"));
			if (valid) assert.equal(count.candidate, "1");
			else assert.match(count.candidate, /couldn’t verify/);
			return;
		}
		assert.equal(count.candidate, "1");
		if (phase === "chain" || beforeReuse) {
			if (beforeReuse) change(source);
			const seat = await ask(platform, count.runId);
			if (!valid && beforeReuse) {
				assert.match(seat.candidate, /couldn’t verify/);
				assert.equal(answered, 1);
				assert.equal(seat.results.length, 0);
				return;
			}
			assert.equal(seat.candidate, ready);
			assert.deepEqual(
				seat.results.map(({ call }) => call.id),
				["seat"],
			);
			assert.deepEqual(
				new Set(seat.fileDependencies.map((key) => key.runId)),
				new Set([source, count.runId]),
			);
			if (direct) return;
		}
		change(source);
	}
	const result = await ask(question);
	const expected =
		phase === "parallel" || fresh
			? "2"
			: !valid
				? "Unknown."
				: phase === "replay"
					? "1"
					: "West\n";
	assert.equal(result.candidate, expected);
}

if (process.argv[2]) await exercise(JSON.parse(process.argv[2]));
else
	for (const phase of [
		"replay",
		"approval",
		"draft",
		"answer",
		"restart",
		"chain",
		"before reuse",
		"parallel",
		"fresh",
		"renew",
		"renew answer",
		"direct",
		"direct chain",
		"without history",
	]) {
		const modes = ["fresh", "renew", "renew answer"].includes(phase)
			? ["replace"]
			: ["none", "replace", "remove", "revoke"];
		if (["replay", "chain", "before reuse"].includes(phase))
			modes.push("missing");
		if (["approval", "restart", "direct", "direct chain"].includes(phase))
			modes.push("grant");
		for (const mode of modes) {
			const base = realpathSync.native(
				mkdtempSync(join(tmpdir(), "reused evidence ")),
			);
			try {
				await exercise({ base, phase, mode });
			} catch (error) {
				throw new Error(`${phase} with ${mode}`, { cause: error });
			} finally {
				rmSync(base, {
					recursive: true,
					force: true,
					maxRetries: 3,
					retryDelay: 100,
				});
			}
		}
	}
