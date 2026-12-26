import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { protocolVersion as version } from "@acuo/theseus";
import { createAssignment } from "@acuo/theseus/assignments";
import { createEngine, modelMessages } from "@acuo/theseus/engine";
import { assignmentFactory } from "@acuo/theseus/host";
import { openSession } from "@acuo/theseus/sessions";

const tools = ["append", "read"].map((name) => ({
	name,
	description: name === "read" ? "Read a page." : "Append one line.",
	schema: {
		type: "object",
		properties: { text: { type: "string" } },
		required: ["text"],
		additionalProperties: false,
	},
}));
const append = (text) => ({ name: "append", arguments: { text } });
const read = (text) => ({ name: "read", arguments: { text } });
const first = {
	id: "first",
	description: "Add Iris",
	operation: append("Iris"),
};
const original = [
	first,
	{
		id: "second",
		description: "Add Moss",
		dependsOn: ["first"],
		operation: append("Moss"),
	},
];
const revised = [
	first,
	{
		id: "last",
		description: "Add Fern",
		dependsOn: ["first", "page"],
		operation: append("Fern"),
	},
	{
		id: "page",
		description: "Check the page",
		operation: read("page"),
		expected: "value",
	},
];
const start = {
	kind: "start",
	runId: "initial",
	version,
	tools,
	input: "Follow the notebook plan.",
	instructions: "Check the notebook first.",
};
const correction = "Check the page before the new last line.";
const position = ({ runId, revision }) => ({ runId, revision, version });
const last = async (work, command) =>
	(await Array.fromAsync(work.run(command))).at(-1);
const candidate = (text) => ({ kind: "candidate", text });
const calls = (...proposals) => ({
	kind: "calls",
	calls: proposals.map(([id, operation]) => ({ id, ...operation })),
});
const unsupported = "Every step succeeded.";
const answer = "I added Iris and Fern.";
const folder = mkdtempSync(join(tmpdir(), "checklist "));

async function compare(placement) {
	const started = performance.now();
	const requests = [];
	const views = [];
	const prompts = [];
	const ledger = [];
	const attempts = [];
	const permissions = [];
	const lines = [];
	const steps = [];
	const prior = [
		{ role: "user", content: "Which notebook?" },
		{ role: "assistant", content: "The garden notebook." },
	];
	const reminder = "Use short sentences.";
	const fixture = [
		calls(["intro", read("cover")], ["too-early", append("Moss")]),
		calls(["iris", append("Iris")], ["repeat", append("Iris")]),
		calls(["duplicate", append("Iris")], ["moss", append("Moss")]),
		calls(
			["old", append("Moss")],
			["premature", append("Fern")],
			["inspect", read("page")],
		),
		calls(["notes", read("notes")]),
		calls(["short", read("index")]),
		candidate(unsupported),
		calls(
			["stale", append("Moss")],
			["again", append("Iris")],
			["fern", append("Fern")],
		),
		candidate(answer),
	];
	const initial = join(folder, placement);
	let directory = initial;
	let id;
	let session;
	let owner;
	let allowed = true;
	let edits = 0;
	let summaries = 0;
	let restarts = 0;
	const saved = () => session.requests.current();
	const receipt = (request) =>
		ledger.find(
			({ runId, call }) =>
				runId === request.runId && isDeepStrictEqual(call, request.call),
		);
	const handlers = tools.map((tool) => ({
		tool,
		authorize({ call }, signal) {
			permissions.push(call.id);
			return signal;
		},
		execute(request, { signal }) {
			signal.throwIfAborted();
			const { call } = request;
			attempts.push(call.id);
			const text = call.arguments.text;
			const outcome =
				call.name === "append"
					? {
							kind: "effect",
							receipt: { token: "private-proof", line: lines.push(text) },
						}
					: {
							kind: "value",
							value:
								text === "notes"
									? "notes ".repeat(720)
									: text === "index"
										? "Index ".repeat(200)
										: text + " verified",
						};
			const result = { ...request, outcome };
			ledger.push(result);
			return call.id === "iris" ? undefined : result;
		},
	}));
	function close() {
		session?.close();
		session = undefined;
	}
	async function open({ copy, runId } = {}) {
		close();
		if (copy) {
			cpSync(directory, copy, { recursive: true });
			directory = copy;
		}
		session = openSession({ directory, id });
		id = session.id;
		const record = saved();
		if (record) restarts++;
		const engine = createEngine({
			contextTokens: 2048,
			outputTokens: 256,
			context: () => ({ history: prior, temporary: [reminder] }),
		});
		const { journal, requests: queue } = session;
		await queue.bind(
			{ journal, engine },
			runId ?? record?.current.runId ?? start.runId,
			record,
		);
		owner = assignmentFactory({
			engine,
			checklist: {
				placement,
				steps(input, previous) {
					edits++;
					if (input === start.input) {
						assert.deepEqual(previous, []);
						return original;
					}
					assert.equal(input, correction);
					assert.deepEqual(previous, original);
					return revised;
				},
			},
			recovery: {
				journal,
				handlers: () => handlers,
				read: receipt,
				mayShowResult: (tool) => allowed || tool.name !== "read",
			},
			applies: ({ call }) => call.name === "append",
			verifyResult: (result) => isDeepStrictEqual(result, receipt(result)),
			async *model(turn, signal, context) {
				signal.throwIfAborted();
				const messages = modelMessages(turn, context);
				requests.push({
					messages,
					tools: turn.tools,
					purpose: context.purpose,
				});
				if (context.purpose === "compaction") {
					summaries++;
					yield candidate(unsupported);
					return;
				}
				views.push(turn.checklist);
				prompts.push(messages);
				steps.push(context.messages);
				yield fixture[views.length - 1];
			},
		})({
			assignmentId: "notebook",
			store: {
				load: queue.load,
				commit: (state, previous) =>
					queue.commit(state, previous, state.current),
			},
			evidence() {},
			resuming: record?.current,
		});
	}
	const send = (command) => last(owner, command);
	async function resume() {
		const paused = await send({
			...position(saved().current),
			kind: "suspend",
		});
		return send({ ...position(paused), kind: "resume" });
	}
	async function dispatch(event, expected) {
		const batch = event.calls ?? event.pending;
		assert.deepEqual(
			batch.map((call) => call.id),
			[expected],
		);
		assert.equal(await owner.isCurrent(event), true);
		const report = await owner.dispatcher.dispatch(event);
		assert.equal(report.status, "complete");
		return { ...position(event), kind: "results", results: report.results };
	}
	async function accept(event, expected) {
		const input = await dispatch(event, expected);
		const stream = owner.run(input);
		assert.equal((await stream.next()).value.kind, "accepted");
		await stream.return();
	}
	try {
		await open();
		const intro = await send(start);
		await accept(intro, "intro");
		const checkpoint = saved().current.checkpoint;
		await open();
		assert.deepEqual(saved().current.checkpoint, checkpoint);
		const iris = await resume();
		assert.deepEqual(
			iris.calls.map((c) => c.id),
			["iris"],
		);
		assert.equal((await owner.dispatcher.dispatch(iris)).status, "missing");
		assert.deepEqual(lines, ["Iris"]);
		const interrupted = saved();
		assert.deepEqual(
			interrupted.current.results.map((r) => r.call.id),
			["intro"],
		);
		await open({ copy: join(folder, placement + "-copy") });
		assert.deepEqual(saved(), interrupted);
		await accept(await resume(), "iris");
		await open();
		const moss = await resume();
		assert.deepEqual(
			moss.calls.map((c) => c.id),
			["moss"],
		);
		assert.deepEqual(lines, ["Iris"]);
		assert.deepEqual(steps[1].slice(0, steps[0].length), steps[0]);
		assert.deepEqual(steps[2].slice(0, steps[1].length), steps[1]);
		assert.deepEqual(views[1], views[0]);
		assert.deepEqual(
			views[0].map((s) => s.status),
			["open", "waiting"],
		);
		assert.deepEqual(
			views[2].map((s) => s.status),
			["completed", "open"],
		);
		const active = directory;
		await open({ copy: join(folder, placement + "-stopped") });
		const stopped = await send({ ...position(moss), kind: "cancel" });
		assert.equal(stopped.kind, "cancelled");
		assert.equal((await owner.dispatcher.dispatch(moss)).status, "cancelled");
		close();
		session = openSession({ directory, id });
		assert.equal(saved().current.status, "cancelled");
		assert.deepEqual(saved().checklist.steps, original);
		assert.deepEqual(lines, ["Iris"]);
		close();
		directory = active;
		const nextRunId = "corrected";
		await open({ runId: nextRunId });
		const inspect = await send({
			...position(moss),
			kind: "correct",
			input: correction,
			nextRunId,
		});
		assert.equal(await owner.isCurrent(moss), false);
		const late = await send({
			...position(moss),
			kind: "results",
			results: [
				{
					runId: moss.runId,
					call: moss.calls[0],
					outcome: { kind: "denied", reason: "Declined" },
				},
			],
		});
		assert.equal(late.kind, "superseded");
		assert.equal((await owner.dispatcher.dispatch(moss)).status, "stale");
		assert.deepEqual(views[3][0], views[2][0]);
		assert.deepEqual(views[3][1].dependsOn, ["first", "page"]);
		assert.deepEqual(
			views[3].map((s) => s.status),
			["completed", "waiting", "open"],
		);
		await accept(inspect, "inspect");
		await open();
		const notes = await resume();
		const short = await send(await dispatch(notes, "notes"));
		await accept(short, "short");
		const compacted = saved();
		const before = directory;
		await open({ copy: join(folder, placement + "-unsupported") });
		const refused = await resume();
		assert.equal(refused.kind, "candidate");
		assert.match(refused.text, /Still open\n- Add Fern/);
		assert.doesNotMatch(refused.text, /Every step succeeded|Moss/);
		assert.equal((await owner.retryDelivery(nextRunId)).text, refused.text);
		assert.deepEqual(lines, ["Iris"]);
		close();
		directory = before;
		await open();
		assert.deepEqual(saved(), compacted);
		const fern = await resume();
		assert.deepEqual(prompts[6], prompts[7]);
		assert.ok(summaries > 0);
		assert.match(JSON.stringify(prompts[7]), /<compacted-summary>/);
		assert.match(JSON.stringify(prompts[7]), /Every step succeeded/);
		for (const view of views.slice(4))
			assert.deepEqual(
				view.map((s) => s.status),
				["completed", "open", "completed"],
			);
		const done = await send(await dispatch(fern, "fern"));
		assert.equal(done.text, answer);
		assert.equal(await owner.isCurrent(done), true);
		assert.ok(views.at(-1).every((s) => s.status === "completed"));
		assert.deepEqual(permissions, [
			"intro",
			"iris",
			"inspect",
			"notes",
			"short",
			"fern",
		]);
		assert.deepEqual(attempts, permissions);
		assert.deepEqual(lines, ["Iris", "Fern"]);
		assert.equal(edits, 2);
		session.requests.deliver(done);
		close();
		session = openSession({ directory, id });
		assert.equal(session.history().length, 2);
		assert.doesNotMatch(
			JSON.stringify(session.history()),
			/checklist|Moss|private-proof/,
		);
		assert.deepEqual(saved().checklist.steps, revised);
		assert.equal(saved().current.candidate, answer);
		assert.doesNotMatch(
			JSON.stringify(saved().previous),
			/Current checklist|Confirmed checklist step/,
		);
		close();
		session = openSession({ directory: initial, id });
		assert.deepEqual(saved(), interrupted);
		close();
		directory = before;
		await open({ runId: "next" });
		assert.equal((await owner.retryDelivery(nextRunId)).text, answer);
		allowed = false;
		assert.equal(await owner.retryDelivery(nextRunId), undefined);
		assert.equal(await owner.isCurrent(done), false);
		assert.deepEqual(lines, ["Iris", "Fern"]);
	} finally {
		close();
	}
	const normalized = requests.map(({ messages, ...request }) => {
		const isStep = (m) =>
			/^(Current checklist|Confirmed checklist step)/.test(m.content);
		const plan = messages.filter(isStep);
		assert.doesNotMatch(JSON.stringify(messages), /private-proof/);
		if (request.purpose === "compaction") assert.deepEqual(plan, []);
		else {
			assert.equal(
				plan.filter((m) => m.content.startsWith("Current checklist")).length,
				1,
			);
			assert.deepEqual(messages.slice(1, 3), prior);
			assert.equal(messages.filter((m) => m.content === reminder).length, 1);
			if (placement === "temporary")
				assert.deepEqual(messages.slice(-plan.length), plan);
			else assert.equal(messages.at(-1).content, reminder);
		}
		return { ...request, messages: messages.filter((m) => !isStep(m)), plan };
	});
	for (const [index, messages] of prompts.entries()) {
		const changes = messages.filter((m) =>
			m.content.startsWith("Confirmed checklist step"),
		);
		assert.equal(
			changes.length,
			views[index].filter((item) => item.status === "completed").length,
		);
		if (index >= 3) assert.doesNotMatch(JSON.stringify(messages), /Moss/);
	}
	console.log("Checklist continuity", {
		placement,
		restarts,
		steps: views.at(-1).length,
		lines,
		writes: lines.length,
	});
	console.log("Checklist requests", {
		placement,
		conversation: prompts.length,
		summaries,
		tools: attempts.length,
		matchingMessages: prompts.slice(1).map((messages, i) => {
			const previous = prompts[i];
			let shared = 0;
			while (
				shared < previous.length &&
				isDeepStrictEqual(previous[shared], messages[shared])
			)
				shared++;
			return shared;
		}),
		estimatedInputTokens: requests.reduce(
			(n, r) => n + Math.ceil(JSON.stringify(r).length / 4),
			0,
		),
		estimatedOutputTokens: [
			...fixture,
			...Array(summaries).fill(candidate(unsupported)),
		].reduce((n, r) => n + Math.ceil(JSON.stringify(r).length / 4), 0),
		elapsedMs: Math.round(performance.now() - started),
	});
	return { views, normalized, ledger };
}

function storage() {
	const saved = new Map();
	const key = (id, offset) => JSON.stringify([id, offset]);
	return {
		load(id, offset) {
			return structuredClone(saved.get(key(id, offset)));
		},
		commit(next, previous) {
			const id = key(next.runId ?? next.assignmentId, next.offset);
			if ((saved.get(id)?.revision ?? 0) !== previous) return false;
			saved.set(id, structuredClone(next));
			return true;
		},
	};
}

async function permissions(placement, scenario) {
	const store = storage();
	const journal = storage();
	const changes = [];
	const denied = [];
	const ledger = [];
	const requests = [];
	const writes = [];
	const plans = [];
	const publicPlan = [revised[2], { ...revised[1], dependsOn: ["page"] }];
	let visible = true;
	const handlers = tools.map((tool) => ({
		tool,
		authorize({ call }, signal) {
			if (tool.name === "append") {
				denied.push(call.id);
				return false;
			}
			return signal;
		},
		execute(request) {
			if (tool.name === "append") writes.push(request);
			const result = {
				...request,
				outcome: { kind: "value", value: "Blue page" },
			};
			ledger.push(result);
			return result;
		},
	}));
	const options = {
		store,
		assignmentId: "book",
		applies: () => true,
		checklist: { steps: () => publicPlan, placement },
		engine: createEngine({
			contextTokens: 8192,
			outputTokens: 1024,
			context(turn) {
				if (scenario === "preparing" && turn.results.length) visible = false;
				return {};
			},
		}),
		recovery: {
			journal,
			read: () => undefined,
			handlers: () => handlers,
			mayShowResult: () => visible,
			onDenied(request) {
				ledger.push({
					...request,
					outcome: { kind: "denied", reason: "Permission denied" },
				});
			},
		},
		verifyResult: (result) => ledger.some((r) => isDeepStrictEqual(r, result)),
		async *model(turn, _, context) {
			requests.push(modelMessages(turn, context));
			plans.push(turn.checklist.map((s) => s.status));
			changes.push(turn.results.map((r) => r.outcome.kind));
			if (requests.length === 1) yield calls(["page", read("page")]);
			else if (requests.length === 2 && visible)
				yield calls(["fern", append("Fern")]);
			else yield candidate(unsupported);
		},
	};
	let owner = createAssignment(options);
	const pending = await last(owner, start);
	const report = await owner.dispatcher.dispatch(pending);
	assert.equal(report.status, "complete");
	const ready = await last(owner, {
		...position(pending),
		kind: "results",
		results: report.results,
	});
	if (scenario === "preparing") {
		assert.equal(ready.kind, "candidate");
		assert.doesNotMatch(ready.text, /Every step succeeded/);
		assert.doesNotMatch(
			JSON.stringify(requests),
			/Blue page|Confirmed checklist step/,
		);
		assert.deepEqual(plans, [
			["open", "waiting"],
			["open", "waiting"],
		]);
		assert.deepEqual(writes, []);
		return;
	}
	assert.deepEqual(plans, [
		["open", "waiting"],
		["completed", "open"],
	]);
	assert.match(JSON.stringify(requests.at(-1)), /Blue page/);
	owner = createAssignment(options);
	let result;
	if (scenario === "revoked") {
		visible = false;
		assert.equal(await owner.isCurrent(ready), false);
		assert.equal((await owner.dispatcher.dispatch(ready)).status, "stale");
		result = await last(owner, { ...position(ready), kind: "resume" });
		assert.deepEqual(denied, []);
		assert.doesNotMatch(
			JSON.stringify(requests.at(-1)),
			/Blue page|Confirmed checklist step/,
		);
		assert.deepEqual(plans.at(-1), ["open", "waiting"]);
		assert.deepEqual(changes.at(-1), []);
	} else {
		const deniedReport = await owner.dispatcher.dispatch(ready);
		assert.equal(deniedReport.status, "complete");
		assert.deepEqual(denied, ["fern"]);
		result = await last(owner, {
			...position(ready),
			kind: "results",
			results: deniedReport.results,
		});
		assert.deepEqual(plans.at(-1), ["completed", "open"]);
		assert.deepEqual(changes.at(-1), ["value", "denied"]);
	}
	assert.deepEqual(writes, []);
	assert.equal(result.kind, "candidate");
	assert.match(result.text, /Still open/);
	assert.doesNotMatch(result.text, /Every step succeeded/);
}

async function direct() {
	const store = storage();
	const options = {
		assignmentId: "work",
		store,
		verifyResult: () => false,
		applies: () => true,
		async *model() {
			yield candidate(unsupported);
		},
	};
	for (const invalid of [
		[first, first],
		[{ ...first, dependsOn: ["missing"] }],
		[{ ...first, dependsOn: ["second"] }, original[1]],
		[{ ...first, status: "completed" }],
	]) {
		await assert.rejects(
			last(
				createAssignment({ ...options, checklist: { steps: () => invalid } }),
				start,
			),
			/checklist/,
		);
		assert.equal(store.load("work"), undefined);
	}
	const old = createAssignment(options);
	const event = await last(old, start);
	assert.equal(event.text, unsupported);
	assert.equal(Object.hasOwn(store.load("work"), "checklist"), false);
	const owner = createAssignment({
		...options,
		checklist: { steps: () => original },
	});
	assert.equal((await owner.retryDelivery(start.runId)).text, event.text);
	const next = await last(owner, {
		...position(event),
		kind: "correct",
		input: correction,
		nextRunId: "next",
	});
	assert.match(next.text, /Still open/);
	assert.doesNotMatch(next.text, /Every step succeeded/);
	const partial = "I need your permission to make the first change.";
	const followUp = createAssignment({
		...options,
		checklist: {
			steps: () => undefined,
			claims: (text) => (text === partial ? [] : ["first"]),
		},
		async *model(turn) {
			assert.deepEqual(
				turn.checklist.map((step) => step.status),
				["open", "waiting"],
			);
			turn.checklist[0].status = "completed";
			yield candidate(turn.runId === "partial" ? partial : unsupported);
		},
	});
	const request = await last(followUp, {
		...position(next),
		kind: "correct",
		input: "Ask me before changing anything.",
		nextRunId: "partial",
	});
	assert.equal(request.text, partial);
	const claimed = await last(followUp, {
		...position(request),
		kind: "correct",
		input: "Check again.",
		nextRunId: "claims",
	});
	assert.match(claimed.text, /Still open/);
	assert.doesNotMatch(claimed.text, /Every step succeeded/);
}

async function replacement(placement) {
	const store = storage();
	const changed = {
		...first,
		description: "Add Fern",
		operation: append("Fern"),
	};
	const receipt = {
		runId: start.runId,
		call: { ...first.operation, id: "iris" },
		outcome: { kind: "effect", receipt: { line: 1 } },
	};
	const options = {
		assignmentId: "edit",
		store,
		applies: () => true,
		verifyResult: (item) => isDeepStrictEqual(item, receipt),
		checklist: {
			placement,
			steps: (_, previous) => (previous.length ? [changed] : [first]),
		},
		async *model(turn) {
			const [step] = turn.checklist;
			assert.equal(step.id, first.id);
			if (turn.runId === "replace") {
				assert.equal(step.status, "open");
				assert.deepEqual(turn.evidence, [receipt]);
				yield calls(["duplicate", first.operation], ["new", changed.operation]);
			} else if (!turn.results.length) yield calls(["iris", first.operation]);
			else {
				assert.equal(step.status, "completed");
				yield candidate("Added Iris.");
			}
		},
	};
	const owner = createAssignment(options);
	const pending = await last(owner, start);
	const saved = await last(owner, {
		...position(pending),
		kind: "results",
		results: [receipt],
	});
	const edit = await last(createAssignment(options), {
		...position(saved),
		kind: "correct",
		nextRunId: "replace",
		input: "Use Fern instead.",
	});
	assert.deepEqual(edit.calls, [{ ...changed.operation, id: "new" }]);
	assert.deepEqual(store.load("edit").previous[0].results, [receipt]);
}

try {
	await direct();
	for (const placement of ["recorded", "temporary"]) {
		await replacement(placement);
		await permissions(placement, "preparing");
		await permissions(placement, "denied");
		await permissions(placement, "revoked");
	}
	assert.deepEqual(await compare("recorded"), await compare("temporary"));
} finally {
	rmSync(folder, { recursive: true, force: true });
}
