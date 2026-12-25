import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness } from "@acuo/theseus";
import { createEngine } from "@acuo/theseus/engine";
import { runHost } from "@acuo/theseus/host";
import { createFileReader, selectTools } from "@acuo/theseus/selection";
import { openSession } from "@acuo/theseus/sessions";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";

const connection = { provider: "local", model: "scripted" };
const identify = "Check the active train.";
const count = "How many bookings are on that train?";
const next = "What is tomorrow’s route?";
const line = { kind: "range", from: 1 };

function read(id, path, select) {
	return {
		kind: "calls",
		calls: [
			{ name: "read_file", id, arguments: { path, ...(select && { select }) } },
		],
	};
}

async function run({ base, selected, change, pause, id }) {
	const project = join(base, "schedule");
	const directory = join(base, "records");
	const current = join(project, "current.txt");
	const approval = pause ? "platform.txt" : "bookings.txt";
	if (!id) {
		mkdirSync(project);
		writeFileSync(current, "Express");
		writeFileSync(join(project, "bookings.txt"), "Express\nLocal\nLocal\n");
		writeFileSync(join(project, "platform.txt"), "West");
		writeFileSync(join(project, "tomorrow.txt"), "Coastal");
	}
	const session = openSession({ directory, id });
	const { store, journal } = session;
	let approved = false;
	let corrected = false;
	const correction = change === "correct" || change === "fallback";
	const reader = createFileReader({
		project,
		directory,
		worker: "schedule",
		access(target) {
			if (approved && change === "revoke" && target === current)
				return "denied";
			return target === join(project, approval) ? "ask" : "allowed";
		},
		approve(request) {
			assert.equal(request.call.arguments.path, approval);
			if (pause && !id) return;
			assert.equal(approved, false);
			approved = true;
			if (change === "replace") writeFileSync(current, "Local");
			if (change === "remove") unlinkSync(current);
			return true;
		},
	});
	const dispatcher = createRecoverableDispatcher({ ...reader, store, journal });
	const engine = createEngine({
		contextTokens: 16384,
		outputTokens: 512,
		async context({ tools }, signal) {
			const history = await session.requestHistory(
				{
					tools,
					connection,
					verifyResult: (record, tool) =>
						!(
							change === "withdraw" &&
							approved &&
							record.call.arguments.path === "current.txt"
						) && reader.canReplay(record, tool),
				},
				signal,
			);
			return { history };
		},
	});
	function answer(results) {
		const first = results[0].outcome.value;
		return first.content === "Coastal"
			? first.content
			: first.count
				? String(first.count)
				: "Ready.";
	}
	const adapters = {
		store,
		engine,
		verifyResult: reader.verifyResult,
		...(correction && {
			answers: {
				subjects: ({ input }) =>
					input === count
						? [
								{
									kind: "fact",
									label: "Bookings",
									sources: [{ callId: "total", path: ["count"] }],
								},
							]
						: [],
				claims: (text) =>
					text === "One booking."
						? [{ kind: "value", label: "Bookings", value: "1" }]
						: undefined,
				async correct() {
					corrected = true;
					await Promise.resolve();
					writeFileSync(current, "Local");
					if (change === "correct") return "One booking.";
				},
			},
		}),
		model: reader.model(async function* (turn, _, context) {
			session.recordModel(turn.runId, context);
			assert.doesNotMatch(JSON.stringify([turn, context]), /fileDependencies/);
			const { input, results } = turn;
			if (input === identify && !results.length) {
				yield read(
					"route",
					"current.txt",
					selected || pause ? line : undefined,
				);
				return;
			}
			if (input === count) {
				if (!results.length) {
					const route = context.history.find(
						(message) => message.role === "tool",
					);
					assert.equal(JSON.parse(route.content).content, "Express");
					yield read("total", "bookings.txt", {
						kind: "count",
						contains: JSON.parse(route.content).content,
					});
					return;
				}
				if (pause && results.length === 1) {
					assert.equal(results[0].outcome.value.count, 1);
					yield read("platform", "platform.txt", line);
					return;
				}
				assert.ok(correction || ["none", "after", "draft"].includes(change));
				if (change === "draft") {
					unlinkSync(current);
					yield { kind: "progress", text: "One booking." };
				}
			}
			if (input === next && !results.length) {
				const replayed = context.history.some(
					(message) => message.callId === "total",
				);
				assert.equal(replayed, pause && change === "none");
				yield read("route", "tomorrow.txt", line);
				return;
			}
			yield { kind: "candidate", text: answer(results) };
		}),
	};
	const options = selected
		? selectTools(adapters, () => ({
				kind: "reads",
				reads: dispatcher.discover(),
				current: (_, signal) => signal,
				answer,
			}))
		: adapters;
	const host = {
		store,
		journal,
		dispatcher,
		engine: options.engine,
		harness: createHarness(options),
	};
	const ask = async (input) =>
		runHost(
			host,
			await session.start(input, host, { connection, expected: [] }),
		);
	const observe = {
		onEvent(event) {
			if (event.kind === "progress")
				assert.doesNotMatch(event.text, /One booking/);
		},
	};
	try {
		if (!id) assert.equal((await ask(identify)).text, "Ready.");
		const reply = id
			? await runHost(host, await session.resume(host), observe)
			: await runHost(
					host,
					await session.start(count, host, { connection, expected: [] }),
					observe,
				);
		if (pause && !id) {
			assert.equal(reply.kind, "pending");
			const { runId, revision } = reply.event;
			const saved = store.load(runId);
			assert.equal(saved.results.length, 1);
			assert.equal(saved.fileDependencies.length, 1);
			assert.doesNotMatch(
				JSON.stringify(saved.fileDependencies),
				/Express|current.txt/,
			);
			assert.equal(
				(await runHost(host, { kind: "suspend", runId, revision })).kind,
				"suspended",
			);
			assert.equal(
				session
					.stageContext()
					.commit([{ role: "assistant", content: "The route was checked." }]),
				true,
			);
			return session.id;
		}
		assert.equal(approved, true);
		assert.equal(reply.kind, "candidate");
		const saved = store.load(reply.runId);
		assert.equal(saved.candidate, reply.text);
		assert.equal(saved.results[0].outcome.value.count, 1);
		assert.equal(corrected, correction);
		if (change === "none" || change === "after") assert.equal(reply.text, "1");
		else assert.match(reply.text, /couldn’t verify/);
		if (change === "after") writeFileSync(current, "Local");
		assert.equal((await ask(next)).text, "Coastal");
	} finally {
		session.close();
	}
}

if (process.argv[2]) await run(JSON.parse(process.argv[2]));
else {
	for (const selected of [false, true])
		for (const change of [
			"none",
			"replace",
			"remove",
			"revoke",
			"withdraw",
			"after",
			"draft",
			"correct",
			"fallback",
		])
			for (const pause of [false, true]) {
				const base = realpathSync.native(
					mkdtempSync(join(tmpdir(), "continued evidence ")),
				);
				try {
					const options = { base, selected, change, pause };
					const id = await run(options);
					if (pause)
						execFileSync(
							process.execPath,
							[process.argv[1], JSON.stringify({ ...options, id })],
							{ stdio: "inherit" },
						);
				} finally {
					rmSync(base, { recursive: true, force: true });
				}
			}
}
