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
const identify = "Check the active train.";
const count = "How many bookings are on that train?";
const next = "What is tomorrow’s route?";
const line = { kind: "range", from: 1 };

function removeFixture(base) {
	rmSync(base, {
		recursive: true,
		force: true,
		maxRetries: 3,
		retryDelay: 100,
	});
}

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
			assert.doesNotMatch(
				JSON.stringify([turn, context]),
				/fileDependencies|fileBatches/,
			);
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

function earlierFormat(directory, id) {
	const file = readdirSync(directory)
		.map((entry) => join(directory, entry, "sessions.sqlite"))
		.find(existsSync);
	assert.ok(file);
	const db = new DatabaseSync(file);
	try {
		const rows = db
			.prepare(
				"SELECT run,state,batches FROM turns JOIN model_turns USING(session,run) WHERE session=?",
			)
			.all(id);
		assert.equal(rows.length, 2);
		for (const row of rows) {
			const batches = JSON.parse(row.batches).map(({ ids, text }) => ({
				ids,
				text,
			}));
			db.prepare(
				"UPDATE model_turns SET batches=? WHERE session=? AND run=?",
			).run(JSON.stringify(batches), id, row.run);
			const state = JSON.parse(row.state);
			delete state.fileBatches;
			delete state.fileInputs;
			if (state.fileDependencies) {
				state.fileDependencies = state.fileDependencies.filter(
					({ callId }) => callId === "total",
				);
				assert.equal(state.fileDependencies.length, 1);
			}
			db.prepare("UPDATE turns SET state=? WHERE session=? AND run=?").run(
				JSON.stringify(state),
				id,
				row.run,
			);
		}
	} finally {
		db.close();
	}
}

async function ordered(selected, shape, change) {
	const base = realpathSync.native(
		mkdtempSync(join(tmpdir(), "ordered evidence ")),
	);
	const project = join(base, "schedule");
	const directory = join(base, "records");
	const route = join(project, "current.txt");
	const ledger = join(project, "bookings.txt");
	const prepare = "Prepare the booking count.";
	const detail = "Check the first matching platform.";
	const question = "Which platform did you find?";
	const split = shape === "carry" || shape === "older";
	const hidden = shape === "short" || split;
	const available = change === "none" || change === "draft";
	let id;
	let revoked = false;

	async function ask(input, resume = false) {
		const session = openSession({ directory, id });
		id = session.id;
		const { store, journal } = session;
		const reader = createFileReader({
			directory,
			project,
			worker: "schedule",
			access: (target) => (revoked && target === route ? "denied" : "allowed"),
		});
		const dispatcher = createRecoverableDispatcher({
			...reader,
			store,
			journal,
		});
		const engine = createEngine({
			contextTokens: 16384,
			outputTokens: 512,
			async context({ tools }, signal) {
				return {
					history: await session.requestHistory(
						{ tools, connection, verifyResult: reader.canReplay },
						signal,
					),
				};
			},
		});
		function observe(context) {
			if (!hidden) return context;
			const omitted = (id) =>
				id === "route" || (shape === "older" && id === "notice");
			const messages = context.messages.flatMap((message) => {
				if (omitted(message.callId)) return [];
				if (!message.calls) return [message];
				const calls = message.calls.filter(({ id }) => !omitted(id));
				return calls.length ? [{ ...message, calls }] : [];
			});
			return { ...context, messages };
		}
		const adapters = {
			store,
			engine,
			verifyResult: reader.verifyResult,
			model: reader.model(async function* (turn, _, context) {
				if (shape !== "checkpoint")
					session.recordModel(turn.runId, observe(context));
				const { results } = turn;
				const saved = (id) => context.history.find((m) => m.callId === id);
				if (input === question) {
					const history = JSON.stringify(context.history);
					assert.equal(!!saved("notice"), !split);
					assert.equal(!!saved("total"), !split && available);
					assert.equal(!!saved("platform"), available);
					if (!available) {
						assert.doesNotMatch(
							history,
							/Counting bookings|Checking platforms|contains|West/,
						);
						if (change !== "ledger") assert.doesNotMatch(history, /Express/);
					}
					if (hidden || change === "revoke")
						assert.doesNotMatch(history, /Checking routes/);
					if (change === "draft") unlinkSync(route);
					const platform = saved("platform");
					yield {
						kind: "candidate",
						text: platform ? JSON.parse(platform.content).content : "Unknown.",
					};
				} else if (input === prepare && !results.length) {
					const batch = read(
						"route",
						"current.txt",
						shape === "observed" ? undefined : line,
					);
					batch.calls.push(...read("notice", "notice.txt", line).calls);
					yield { ...batch, text: "Checking routes and notices." };
				} else if (input === prepare && results.length === 2) {
					const contains = results[0].outcome.value.content;
					yield {
						...read("total", "bookings.txt", { kind: "count", contains }),
						text: "Counting bookings.",
					};
				} else if (
					(split && input === detail && !results.length) ||
					(!split && results.length === 3)
				) {
					const match = split
						? JSON.parse(saved("total").content)
						: results[2].outcome.value;
					assert.equal(match.count, 1);
					yield {
						...read("platform", "platforms.txt", {
							kind: "range",
							from: match.first,
						}),
						text: "Checking platforms.",
					};
				} else yield { kind: "candidate", text: "Ready." };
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
			journal,
			dispatcher,
			engine: options.engine,
			harness: createHarness(options),
		};
		try {
			const start = resume
				? await session.resume(host)
				: await session.start(input, host, { connection, expected: [] });
			if (shape === "resume" && input === prepare && !resume) {
				const pause = new Error("Interrupted before the count");
				await assert.rejects(
					runHost(host, start, {
						onEvent(event) {
							if (event.kind === "calls" && event.calls[0].id === "total")
								throw pause;
						},
					}),
					pause,
				);
				const { runId, revision } = store.load(start.runId);
				const stop = await runHost(host, { kind: "suspend", runId, revision });
				assert.equal(stop.kind, "suspended");
				return;
			}
			const reply = await runHost(host, start);
			assert.equal(reply.kind, "candidate");
			assert.equal(store.load(reply.runId).candidate, reply.text);
			if (input === detail) {
				const stage = session.stageContext();
				assert.equal(stage.commit(stage.messages.slice(-2)), true);
			}
			return reply.text;
		} finally {
			session.close();
		}
	}

	try {
		mkdirSync(project);
		writeFileSync(route, "Express");
		writeFileSync(ledger, "Express\nLocal\nLocal\n");
		writeFileSync(join(project, "platforms.txt"), "West\nEast\nEast\n");
		writeFileSync(join(project, "notice.txt"), "Tickets required");
		if (shape === "resume") await ask(prepare);
		assert.equal(await ask(prepare, shape === "resume"), "Ready.");
		if (split) assert.equal(await ask(detail), "Ready.");
		if (shape === "older") earlierFormat(directory, id);
		if (change === "replace") writeFileSync(route, "Local");
		if (change === "remove") unlinkSync(route);
		if (change === "ledger") writeFileSync(ledger, "Local\nExpress\n");
		revoked = change === "revoke";
		const answer = await ask(question);
		if (change === "draft") assert.match(answer, /couldn’t verify/);
		else assert.equal(answer, available ? "West\n" : "Unknown.");
	} finally {
		removeFixture(base);
	}
}

if (process.argv[2]) await run(JSON.parse(process.argv[2]));
else {
	for (const selected of [false, true])
		for (const shape of [
			"checkpoint",
			"observed",
			"short",
			"carry",
			"resume",
			"older",
		])
			for (const change of [
				"none",
				"replace",
				"remove",
				"revoke",
				"ledger",
				"draft",
			])
				await ordered(selected, shape, change);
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
					removeFixture(base);
				}
			}
}
