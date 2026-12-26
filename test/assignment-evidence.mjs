import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness } from "@acuo/theseus";
import { createAssignment } from "@acuo/theseus/assignments";
import { createEngine } from "@acuo/theseus/engine";
import { runHost } from "@acuo/theseus/host";
import { createFileReader, selectTools } from "@acuo/theseus/selection";
import { openSession } from "@acuo/theseus/sessions";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";
import { load, save } from "./recovery-host.mjs";

const version = 1;
const connection = { provider: "local", model: "scripted" };
const budget = { contextTokens: 16384, outputTokens: 512 };
const line = { kind: "range", from: 1 };
const position = ({ runId, revision }) => ({ version, runId, revision });
const send = async (owner, command) =>
	(await Array.fromAsync(owner.run(command))).at(-1);
const correct = (owner, event, nextRunId) =>
	send(owner, {
		...position(event),
		kind: "correct",
		nextRunId,
		input: "Give me the number for the current train.",
	});
const read = (id, path, select) => ({
	name: "read_file",
	id,
	arguments: { path, ...(select && { select }) },
});
const bookings = (contains, id = "total") =>
	read(id, "bookings.txt", { kind: "count", contains });

function records(path, key) {
	return {
		load: (...args) => load(path)?.[JSON.stringify(args)],
		commit(next, previous) {
			const data = load(path) ?? {};
			const id = JSON.stringify(key(next));
			if ((data[id]?.revision ?? 0) !== previous) return false;
			data[id] = next;
			save(path, data);
			return true;
		},
	};
}

function fixture(base, resume) {
	const project = join(base, "schedule");
	const directory = join(base, "records");
	if (!resume) mkdirSync(project);
	const target = realpathSync.native(project);
	const route = join(target, "route.txt");
	const ledger = join(target, "bookings.txt");
	if (!resume) {
		writeFileSync(route, "Express");
		writeFileSync(ledger, "Express\nLocal\nLocal\n");
		writeFileSync(join(project, "notice.txt"), "Cafe open");
	}
	const store = records(join(base, "assignment.json"), (s) => [s.assignmentId]);
	const journal = records(join(base, "journal.json"), (s) => [
		s.runId,
		s.offset,
	]);
	return { project, directory, route, ledger, store, journal };
}

async function dispatch(owner, event) {
	assert.equal(event.kind, "calls");
	const report = await owner.dispatcher.dispatch(event);
	assert.equal(report.status, "complete");
	return { kind: "results", ...position(event), results: report.results };
}

function select(adapters, reads, previous = [], grant = (_, signal) => signal) {
	return selectTools(adapters, () => ({
		kind: "reads",
		reads,
		previous,
		current: grant,
		answer: (results) => {
			const last = results.at(-1);
			return last.call.id === "latest"
				? String(last.outcome.value.count)
				: "Ready.";
		},
	}));
}

async function assignment(
	base,
	{ selected, stage, change, ordinary, resume, outcome },
) {
	const { project, directory, route, ledger, store, journal } = fixture(
		base,
		resume,
	);
	if (outcome && !resume) {
		writeFileSync(join(project, "latest.txt"), "Express\nLocal\nLocal\n");
		if (outcome === "failed") unlinkSync(ledger);
	}
	if (stage === "older") {
		const commit = store.commit;
		store.commit = (next, revision) => {
			if (next.current.runId === "prepare") {
				delete next.current.fileInputs;
				delete next.current.fileBatches;
			}
			return commit(next, revision);
		};
	}
	const separated = ["chain", "restart", "approval", "wait"].includes(stage);
	const countRun = separated ? "lookup" : "prepare";
	let changed = false;
	function update() {
		changed = true;
		if (change === "edit") writeFileSync(route, "Local");
		if (change === "delete") unlinkSync(route);
	}
	const reader = createFileReader({
		project,
		directory,
		worker: "schedule",
		access(target) {
			if (outcome === "denied" && target === ledger) return "denied";
			if (changed && change === "revoke" && target === route) return "denied";
			if (stage === "approval" && target === ledger) return "ask";
			return "allowed";
		},
		approve() {
			update();
			return true;
		},
	});
	const tools = reader.handlers().map(({ tool }) => tool);
	const source = read("route", "route.txt", ordinary ? undefined : line);
	const notice = read("notice", "notice.txt", line);
	const assignmentId = "schedule";
	let last;
	let claims;
	const adapters = {
		store,
		verifyResult: reader.verifyResult,
		engine: createEngine(budget),
		...(stage === "fallback" && {
			answers: {
				subjects: (turn) =>
					turn.runId === "answer"
						? [
								{
									kind: "fact",
									label: "Bookings",
									sources: [
										{ runId: countRun, callId: "total", path: ["count"] },
									],
								},
							]
						: [],
				claims: () => undefined,
				correct: ({ evidence }) => {
					claims = evidence;
				},
			},
		}),
		model: reader.model(async function* (turn, _, context) {
			const { runId, results, evidence } = turn;
			const data = [...evidence, ...results];
			const pointer = data.find(({ call }) => call.id === "route");
			const total = data.find(({ call }) => call.id === "total");
			if (runId === "prepare" && !results.length) {
				yield { kind: "calls", calls: [source, notice] };
			} else if (runId === countRun && pointer && !total) {
				yield {
					kind: "calls",
					calls: [bookings(pointer.outcome.value.content)],
				};
			} else if (outcome && runId === "answer") {
				last = { data: evidence, messages: context.messages };
				const name =
					pointer?.outcome.value.content ??
					total?.call.arguments.select.contains;
				if (!name) yield { kind: "candidate", text: "Unknown." };
				else if (!results.length)
					yield {
						kind: "calls",
						calls: [
							read("latest", "latest.txt", { kind: "count", contains: name }),
						],
					};
				else
					yield {
						kind: "candidate",
						text: String(results.at(-1).outcome.value.count),
					};
			} else if (runId === "answer" && stage === "fresh") {
				assert.ok(!total);
				if (!results.length)
					yield { kind: "calls", calls: [read("current", "route.txt", line)] };
				else if (results.length === 1)
					yield {
						kind: "calls",
						calls: [bookings(results[0].outcome.value.content, "latest")],
					};
				else
					yield {
						kind: "candidate",
						text: String(results[1].outcome.value.count),
					};
			} else {
				last = { data, messages: context.messages };
				if (stage === "draft" && runId === "answer" && !changed) update();
				yield {
					kind: "candidate",
					text:
						stage === "fallback"
							? "Checking."
							: total?.outcome.kind === "value"
								? String(total.outcome.value.count)
								: "Unknown.",
				};
			}
		}),
	};
	const open = () =>
		createAssignment({
			...(selected
				? select(adapters, tools, [], (result, signal) =>
						changed && change === "grant" && result.call.id === "route"
							? false
							: signal,
					)
				: adapters),
			assignmentId,
			applies: ({ call }) =>
				!(changed && change === "scope" && call.id === "route"),
			recovery: {
				...reader,
				journal,
				mayShowResult: (tool) =>
					!(changed && change === "hide") && reader.mayShowResult(tool),
			},
		});
	const owner = open();
	let event = store.load(assignmentId)?.current;
	if (!resume) {
		event = await send(owner, {
			version,
			kind: "start",
			runId: "prepare",
			input: "Check the active train.",
			instructions: "",
			tools,
		});
		event = await send(owner, await dispatch(owner, event));
		if (separated) event = await correct(open(), event, countRun);
		assert.equal(event.calls[0].arguments.select.contains, "Express");
		if (stage === "approval") {
			assert.equal(await owner.isCurrent(event), true);
			assert.equal((await owner.dispatcher.dispatch(event)).status, "stale");
			assert.equal(await open().isCurrent(event), false);
		} else {
			const result = await dispatch(owner, event);
			if (outcome) assert.equal(result.results.at(-1).outcome.kind, outcome);
			if (stage === "accepted" || stage === "wait") {
				const pending = owner.run(result);
				event = (await pending.next()).value;
				assert.equal(event.kind, "accepted");
				await pending.return();
			} else if (stage !== "journal") {
				event = await send(owner, result);
				assert.equal(event.kind, "candidate");
			}
		}
		if (stage === "restart") {
			execFileSync(process.execPath, [
				process.argv[1],
				base,
				JSON.stringify({
					selected,
					stage,
					change,
					ordinary,
					resume: true,
					outcome,
				}),
			]);
			return;
		}
	}
	if (stage === "retry") {
		event = await correct(open(), event, "answer");
		assert.equal(event.text, "1");
	}
	if (!changed && stage !== "draft") update();
	let result;
	if (["delivery", "approval", "retry"].includes(stage)) {
		assert.equal(await open().isCurrent(event), false);
		assert.equal(await open().retryDelivery(event.runId), undefined);
		result = await send(open(), { ...position(event), kind: "resume" });
	} else result = await correct(open(), event, "answer");
	const valid = change === "none";
	if (outcome) {
		const earlier = journal.load(countRun, separated ? 0 : 2).entries.at(-1);
		assert.equal(earlier.result.outcome.kind, outcome);
		assert.equal(earlier.call.arguments.select.contains, "Express");
		if (valid) {
			assert.equal(result.calls[0].arguments.path, "latest.txt");
			result = await send(open(), await dispatch(open(), result));
		} else assert.equal(result.kind, "candidate");
	}
	if (stage === "fresh") {
		for (const id of ["current", "latest"]) {
			assert.equal(result.calls[0].id, id);
			result = await send(open(), await dispatch(open(), result));
		}
		assert.equal(result.text, "2");
	} else {
		assert.deepEqual(
			last.data.map(({ call }) => call.id),
			valid
				? ["route", "notice", "total"]
				: change === "hide"
					? []
					: ["notice"],
		);
		if (!valid) assert.doesNotMatch(JSON.stringify(last), /Express|"total"/);
		if (stage === "fallback") {
			assert.equal(claims[0].kind, valid ? "value" : "missing");
			assert.equal(
				result.text,
				valid ? "Bookings is 1." : "I can’t determine Bookings.",
			);
		} else assert.equal(result.text, valid ? "1" : "Unknown.");
	}
	assert.equal(store.load(assignmentId).current.candidate, result.text);
	assert.equal(await open().isCurrent(result), true);
	assert.equal((await open().retryDelivery(result.runId)).text, result.text);
}

async function conversation(base, selected, change, answerOnly, note = false) {
	const { project, directory, route, store, journal } = fixture(base);
	const session = openSession({ directory });
	const reader = createFileReader({
		project,
		directory,
		worker: "schedule",
		access: () => "allowed",
	});
	const dispatcher = createRecoverableDispatcher({
		...reader,
		store: session.store,
		journal: session.journal,
	});
	const tools = dispatcher.discover();
	const saveNote = { name: "note", description: "Save the note", schema: {} };
	let written;
	const handler = {
		tool: saveNote,
		authorize: (_, signal) => signal,
		execute(request) {
			assert.equal(written, undefined);
			written = {
				...request,
				outcome: { kind: "effect", receipt: { saved: true } },
			};
			return written;
		},
	};
	if (note) tools.push(saveNote);
	const source = read("route", "route.txt", line);
	let withdrawn = false;
	function engine() {
		return createEngine({
			...budget,
			async context({ tools }, signal) {
				const history = await session.requestHistory(
					{
						tools,
						connection,
						verifyResult: (record, tool) =>
							!withdrawn && reader.canReplay(record, tool),
					},
					signal,
				);
				return { history };
			},
		});
	}
	const first = {
		store: session.store,
		engine: engine(),
		verifyResult: reader.verifyResult,
		model: reader.model(async function* (turn, _, context) {
			session.recordModel(turn.runId, context);
			if (!turn.results.length) yield { kind: "calls", calls: [source] };
			else yield { kind: "candidate", text: "Ready." };
		}),
	};
	const host = {
		store: session.store,
		journal: session.journal,
		dispatcher,
		engine: first.engine,
		harness: createHarness(first),
	};
	try {
		const initial = await runHost(
			host,
			await session.start("Check this train.", host, {
				connection,
				expected: [],
			}),
		);
		const previous = session.store.load(initial.runId).results[0];
		const compact = () =>
			assert.equal(
				session
					.stageContext()
					.commit([{ role: "assistant", content: "Checked." }]),
				true,
			);
		if (selected) compact();
		let shown;
		function open() {
			const adapters = {
				store: selected === "supplied" ? store : session.store,
				engine: typeof selected === "string" ? undefined : engine(),
				verifyResult(result) {
					if (result.call.name !== saveNote.name)
						return reader.verifyResult(result);
					assert.deepEqual(result, written);
					return true;
				},
				model: reader.model(async function* (turn, _, context) {
					if (turn.runId === "answer") {
						shown = { data: turn.evidence, messages: context?.messages };
						if (note) {
							const [receipt] = turn.evidence;
							assert.deepEqual(receipt.outcome, written.outcome);
							yield {
								kind: "candidate",
								text: receipt.call.arguments.train ?? "Note saved.",
							};
							return;
						}
						yield {
							kind: "candidate",
							text: turn.evidence.length ? "One." : "Unknown.",
						};
						return;
					}
					const total = turn.results.find((item) => item.call.id === "total");
					if (total) {
						yield {
							kind: "candidate",
							text: note ? "Note saved." : String(total.outcome.value.count),
						};
						return;
					}
					if (selected && !turn.results.length) {
						yield { kind: "calls", calls: [source] };
						return;
					}
					const route = selected
						? turn.results[0].outcome.value.content
						: JSON.parse(
								context.history.find((m) => m.callId === "route").content,
							).content;
					assert.equal(route, "Express");
					if (answerOnly) yield { kind: "candidate", text: route };
					else if (note)
						yield {
							kind: "calls",
							calls: [
								{
									name: saveNote.name,
									id: "total",
									arguments: { train: route },
								},
							],
						};
					else yield { kind: "calls", calls: [bookings(route)] };
				}),
			};
			return createAssignment({
				...(selected
					? select(
							adapters,
							tools,
							[{ tool: tools[0], result: previous }],
							(result, signal) =>
								withdrawn && result.runId === initial.runId ? false : signal,
						)
					: adapters),
				store,
				assignmentId: "schedule",
				applies: () => true,
				recovery: {
					...reader,
					journal,
					...(note && { handlers: () => [...reader.handlers(), handler] }),
				},
			});
		}
		const owner = open();
		let event = await send(owner, {
			version,
			kind: "start",
			runId: "prepare",
			input: "Check the bookings.",
			instructions: "",
			tools,
		});
		if (!selected) compact();
		if (!answerOnly) event = await send(owner, await dispatch(owner, event));
		assert.equal(event.kind, "candidate");
		if (answerOnly) {
			const saved = store.load("schedule");
			assert.equal(saved.current.fileDependencies, undefined);
			assert.equal(saved.answerInputs[0].runId, initial.runId);
		}
		assert.equal(await open().isCurrent(event), true);
		if (note) {
			event = await correct(open(), event, "answer");
			assert.equal(event.text, "Express");
			assert.equal(await open().isCurrent(event), true);
			assert.equal((await open().retryDelivery("answer")).text, event.text);
		}
		if (change === "edit") writeFileSync(route, "Local");
		if (change === "grant") withdrawn = true;
		const valid = change === "none";
		assert.equal(await open().isCurrent(event), valid);
		assert.equal(
			(await open().retryDelivery(event.runId))?.text,
			valid ? event.text : undefined,
		);
		if (note && !valid) {
			const refreshed = await send(open(), {
				...position(event),
				kind: "resume",
			});
			assert.equal(refreshed.text, "Note saved.");
			assert.doesNotMatch(JSON.stringify(shown), /Express/);
			assert.equal((await open().retryDelivery("answer")).text, refreshed.text);
		} else if (!note && !answerOnly) {
			const reply = await correct(open(), event, "answer");
			assert.equal(reply.text, valid ? "One." : "Unknown.");
			if (!valid) assert.doesNotMatch(JSON.stringify(shown), /Express|"total"/);
		}
	} finally {
		session.close();
	}
}

async function receipt(base, decision) {
	const { project, directory, route, store, journal } = fixture(base);
	const reader = createFileReader({
		project,
		directory,
		worker: "schedule",
		access: () => "allowed",
	});
	const note = { name: "note", description: "Save the note", schema: {} };
	const tools = [...reader.handlers().map(({ tool }) => tool), note];
	const written = new Map();
	const confirmation = {
		kind: "value",
		value: { confirmedBy: "user", occurred: decision },
	};
	const handler = {
		tool: note,
		authorize: (_, signal) => signal,
		execute(request) {
			const { id } = request.call;
			assert.equal(written.has(id), false);
			const outcome =
				id === "lookup"
					? { kind: "value", value: request.call.arguments.train }
					: id === "failed" || id === "independent"
						? { kind: "failed", reason: "Unavailable" }
						: id === "denied"
							? { kind: "denied", reason: "Permission denied" }
							: id === "confirm"
								? confirmation
								: { kind: "effect", receipt: { saved: true } };
			const result = { ...request, outcome };
			written.set(id, result);
			if (id !== "confirm") return result;
		},
	};
	const open = () =>
		createAssignment({
			engine: createEngine(budget),
			store,
			assignmentId: "schedule",
			applies: () => true,
			verifyResult(result) {
				if (result.call.name !== note.name) return reader.verifyResult(result);
				assert.deepEqual(result, written.get(result.call.id));
				return true;
			},
			recovery: {
				...reader,
				journal,
				handlers: () => [...reader.handlers(), handler],
			},
			async *model(turn, _, context) {
				if (turn.runId === "answer") {
					assert.doesNotMatch(JSON.stringify([turn, context]), /Express/);
					const ids = [
						"independent",
						"note",
						...(decision === undefined ? [] : ["confirm"]),
					];
					assert.deepEqual(
						turn.evidence.map(({ call }) => call.id),
						ids,
					);
					for (const item of turn.evidence)
						assert.deepEqual(item.outcome, written.get(item.call.id).outcome);
					yield { kind: "candidate", text: "Note saved." };
				} else if (!turn.results.length) {
					yield {
						kind: "calls",
						calls: [
							read("route", "route.txt"),
							{ name: note.name, id: "independent", arguments: {} },
						],
					};
				} else if (turn.results.length === 2) {
					const train = turn.results[0].outcome.value.content;
					yield {
						kind: "calls",
						calls: [
							bookings(train),
							...[
								"lookup",
								"failed",
								"denied",
								"note",
								...(decision === undefined ? [] : ["confirm"]),
							].map((id) => ({ name: note.name, id, arguments: { train } })),
						],
					};
				} else yield { kind: "candidate", text: "Ready." };
			},
		});
	const owner = open();
	let event = await send(owner, {
		kind: "start",
		version,
		runId: "prepare",
		input: "Save a note and check bookings.",
		instructions: "",
		tools,
	});
	event = await send(owner, await dispatch(owner, event));
	if (decision !== undefined) {
		const lost = await owner.dispatcher.dispatch(event);
		assert.equal(lost.status, "missing");
		assert.equal(lost.unresolved, undefined);
		const held = await owner.dispatcher.dispatch(event);
		assert.equal(held.status, "missing");
		assert.equal(held.unresolved.call.id, "confirm");
		assert.equal(
			await owner.dispatcher.confirm(event, {
				...held.unresolved,
				occurred: decision,
			}),
			true,
		);
	}
	await dispatch(owner, event);
	const batch = journal.load("prepare", 2);
	writeFileSync(route, "Local");
	const answer = await correct(open(), event, "answer");
	assert.equal(answer.text, "Note saved.");
	let verified;
	assert.equal(
		await open().isCurrent(answer, (items) => {
			verified = items;
		}),
		true,
	);
	assert.deepEqual(
		verified.map(({ call }) => call.id),
		["independent", "note", ...(decision === undefined ? [] : ["confirm"])],
	);
	assert.doesNotMatch(JSON.stringify(verified), /Express/);
	assert.equal((await open().retryDelivery("answer")).text, answer.text);
	assert.deepEqual(journal.load("prepare", 2), batch);
	assert.equal(
		batch.entries.find(({ call }) => call.id === "note").call.arguments.train,
		"Express",
	);
}

async function replay(base, change, compact) {
	const { project, directory, route } = fixture(base);
	const session = openSession({ directory });
	const { store, journal } = session;
	let withdrawn = false;
	const reader = createFileReader({
		project,
		directory,
		worker: "schedule",
		access: (target) => (withdrawn && target === route ? "denied" : "allowed"),
	});
	const tool = {
		name: "schedule",
		description: "Check the schedule",
		schema: {},
	};
	const operation = (id, args = {}) => ({
		name: tool.name,
		id,
		arguments: args,
	});
	const records = new Map();
	const handler = {
		tool,
		authorize: (_, signal) => signal,
		execute(request) {
			const { id } = request.call;
			const outcome =
				id === "lookup"
					? { kind: "value", value: { route: "Express" } }
					: id === "note"
						? { kind: "effect", receipt: { saved: true } }
						: {
								kind: id === "blocked" ? "denied" : "failed",
								reason: "Unavailable",
							};
			const result = { ...request, outcome };
			records.set(id, result);
			return result;
		},
	};
	function verifyResult(result) {
		if (result.call.name !== tool.name) return reader.verifyResult(result);
		assert.deepEqual(result, records.get(result.call.id));
		return true;
	}
	const dispatcher = createRecoverableDispatcher({
		...reader,
		store,
		journal,
		verifyResult,
		handlers: () => [...reader.handlers(), handler],
	});
	const tools = dispatcher.discover();
	const history = async (signal) =>
		session.requestHistory({ tools, connection, verifyResult }, signal);
	const engine = createEngine({
		...budget,
		context: async (_, signal) => ({ history: await history(signal) }),
	});
	const harness = createHarness({
		store,
		engine,
		verifyResult,
		async *model(turn, _, context) {
			session.recordModel(turn.runId, context);
			if (!turn.results.length)
				yield {
					kind: "calls",
					calls: [read("route", "route.txt"), operation("independent")],
				};
			else if (turn.results.length === 2) {
				const train = turn.results[0].outcome.value.content;
				yield {
					kind: "calls",
					text: `Checking ${train}.`,
					calls: [
						operation("lookup"),
						operation("blocked", { train }),
						operation("missing", { train }),
						operation("note", { train }),
					],
				};
			} else yield { kind: "candidate", text: "Ready." };
		},
	});
	try {
		const host = { store, journal, engine, harness, dispatcher };
		const input = await session.start("Prepare a schedule.", host, {
			connection,
			expected: [],
		});
		const answer = await runHost(host, input);
		assert.equal(answer.text, "Ready.");
		const original = store.load(answer.runId);
		assert.deepEqual(original.fileInputs[0].reads, ["route"]);
		if (change === "edit") writeFileSync(route, "Local");
		if (change === "revoke") withdrawn = true;
		const messages = await history(new AbortController().signal);
		const calls = messages.flatMap((message) => message.calls ?? []);
		const valid = change === "none";
		assert.deepEqual(
			calls.map(({ id }) => id),
			valid
				? ["route", "independent", "lookup", "blocked", "missing", "note"]
				: ["independent", "note"],
		);
		if (valid) assert.match(JSON.stringify(messages), /Express/);
		else assert.doesNotMatch(JSON.stringify(messages), /Express/);
		assert.deepEqual(store.load(answer.runId), original);
		if (compact)
			assert.equal(
				session
					.stageContext()
					.commit([{ role: "assistant", content: "Checked." }]),
				true,
			);
		const prior = records.get("lookup");
		let observed = false;
		const next = select(
			{
				store,
				engine: compact ? undefined : engine,
				verifyResult,
				async *model(turn) {
					if (!turn.results.length)
						yield { kind: "calls", calls: [prior.call] };
					else {
						observed = true;
						yield {
							kind: "candidate",
							text: turn.results[0].outcome.value.route,
						};
					}
				},
			},
			tools,
			[{ tool, result: prior }],
		);
		const reply = (
			await Array.fromAsync(
				createHarness(next).run({
					version,
					runId: "next",
					kind: "start",
					input: "Use the earlier lookup.",
					instructions: "",
					tools,
				}),
			)
		).at(-1);
		assert.equal(reply.kind, "candidate");
		assert.equal(observed, valid);
		if (!valid) assert.doesNotMatch(reply.text, /Express/);
	} finally {
		session.close();
	}
}

async function exercise(run) {
	const base = mkdtempSync(join(tmpdir(), "assignment "));
	try {
		await run(base);
	} finally {
		rmSync(base, {
			recursive: true,
			force: true,
			maxRetries: 3,
			retryDelay: 100,
		});
	}
}

if (process.argv[2])
	await assignment(process.argv[2], JSON.parse(process.argv[3]));
else {
	await exercise(async (base) => {
		const target = join(base, "long directory");
		const alias = join(base, "short");
		mkdirSync(target);
		symlinkSync(
			realpathSync.native(target),
			alias,
			process.platform === "win32" ? "junction" : "dir",
		);
		await assignment(alias, {
			stage: "accepted",
			change: "revoke",
			selected: false,
			ordinary: true,
		});
	});
	for (const change of ["none", "edit", "revoke"])
		for (const compact of [false, true])
			await exercise((base) => replay(base, change, compact));
	for (const change of ["none", "edit", "grant"])
		await exercise((base) => conversation(base, false, change, false, true));
	for (const decision of [undefined, true, false])
		await exercise((base) => receipt(base, decision));
	for (const selected of [false, true, "direct", "supplied"]) {
		for (const change of ["none", "edit", "grant"])
			for (const answerOnly of [false, true])
				await exercise((base) =>
					conversation(base, selected, change, answerOnly),
				);
		if (typeof selected === "string") continue;
		for (const outcome of ["failed", "denied"]) {
			for (const [stage, change] of [
				["accepted", "edit"],
				["accepted", "none"],
				["journal", "revoke"],
				["journal", "none"],
				["older", "edit"],
				["older", "none"],
				["chain", "delete"],
				["chain", "scope"],
				["restart", "revoke"],
				["delivery", "edit"],
				["fallback", "edit"],
			])
				await exercise((base) =>
					assignment(base, {
						selected,
						stage,
						change,
						ordinary: !selected,
						outcome,
					}),
				);
		}
		for (const [stage, changes] of [
			["accepted", ["edit", "delete", "revoke", "none"]],
			["journal", ["edit", "scope", "revoke", "none"]],
			[
				"chain",
				["edit", "hide", "scope", "none", ...(selected ? ["grant"] : [])],
			],
			["fallback", ["edit", "revoke", "none"]],
			["restart", ["edit"]],
			["draft", ["edit"]],
			["delivery", ["revoke"]],
			["retry", ["revoke"]],
			["wait", ["edit"]],
			["approval", ["edit"]],
			["fresh", ["edit"]],
		]) {
			for (const change of changes)
				await exercise((base) =>
					assignment(base, { selected, stage, change, ordinary: !selected }),
				);
		}
	}
	console.log("Corrected assignments retained verified file inputs.");
}
