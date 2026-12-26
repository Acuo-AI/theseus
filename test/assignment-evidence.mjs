import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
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
	const route = join(project, "route.txt");
	const ledger = join(project, "bookings.txt");
	if (!resume) {
		mkdirSync(project);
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

async function assignment(base, { selected, stage, change, ordinary, resume }) {
	const { project, directory, route, ledger, store, journal } = fixture(
		base,
		resume,
	);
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
							: total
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
				JSON.stringify({ selected, stage, change, ordinary, resume: true }),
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

async function conversation(base, selected, change, answerOnly) {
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
				verifyResult: reader.verifyResult,
				model: reader.model(async function* (turn, _, context) {
					if (turn.runId === "answer") {
						shown = { data: turn.evidence, messages: context?.messages };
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
							text: String(total.outcome.value.count),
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
				recovery: { ...reader, journal },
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
		if (change === "edit") writeFileSync(route, "Local");
		if (change === "grant") withdrawn = true;
		const valid = change === "none";
		assert.equal(await open().isCurrent(event), valid);
		assert.equal(
			(await open().retryDelivery("prepare"))?.text,
			valid ? event.text : undefined,
		);
		if (!answerOnly) {
			const reply = await correct(open(), event, "answer");
			assert.equal(reply.text, valid ? "One." : "Unknown.");
			if (!valid) assert.doesNotMatch(JSON.stringify(shown), /Express|"total"/);
		}
	} finally {
		session.close();
	}
}

async function receipt(base) {
	const { project, directory, route, store, journal } = fixture(base);
	const reader = createFileReader({
		project,
		directory,
		worker: "schedule",
		access: () => "allowed",
	});
	const note = { name: "note", description: "Save the note", schema: {} };
	const tools = [...reader.handlers().map(({ tool }) => tool), note];
	let written;
	const handler = {
		tool: note,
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
	const open = () =>
		createAssignment({
			store,
			assignmentId: "schedule",
			applies: () => true,
			verifyResult(result) {
				if (result.call.name !== note.name) return reader.verifyResult(result);
				assert.deepEqual(result, written);
				return true;
			},
			recovery: {
				...reader,
				journal,
				handlers: () => [...reader.handlers(), handler],
			},
			async *model(turn) {
				if (turn.runId === "answer") {
					assert.deepEqual(turn.evidence, [written]);
					yield { kind: "candidate", text: "Note saved." };
				} else if (!turn.results.length) {
					yield { kind: "calls", calls: [read("route", "route.txt")] };
				} else if (turn.results.length === 1) {
					yield {
						kind: "calls",
						calls: [
							bookings(turn.results[0].outcome.value.content),
							{ name: note.name, id: "note", arguments: {} },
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
	await dispatch(owner, event);
	writeFileSync(route, "Local");
	assert.equal((await correct(open(), event, "answer")).text, "Note saved.");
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
	await exercise(receipt);
	for (const selected of [false, true, "direct", "supplied"]) {
		for (const change of ["none", "edit", "grant"])
			for (const answerOnly of [false, true])
				await exercise((base) =>
					conversation(base, selected, change, answerOnly),
				);
		if (typeof selected === "string") continue;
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
