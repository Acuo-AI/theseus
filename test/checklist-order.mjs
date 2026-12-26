import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { protocolVersion as version } from "@acuo/theseus";
import { createAssignment } from "@acuo/theseus/assignments";
import { createEngine, modelMessages } from "@acuo/theseus/engine";
import { assignmentFactory } from "@acuo/theseus/host";
import { selectTools } from "@acuo/theseus/selection";

const tools = ["append", "read", "submit"].map((name) => ({
	name,
	description: name,
	schema: { type: "object" },
}));
const operation = (name, text) => ({ name, arguments: { text } });
const iris = operation("append", "Iris");
const fern = operation("append", "Fern");
const page = operation("read", "page");
const submit = operation("submit", "Check the page.");
const step = (id, operation, dependsOn = []) => ({
	id,
	description: id,
	operation,
	dependsOn,
	expected: operation.name === "read" ? "value" : "effect",
});
const first = step("first", iris);
const second = step("second", iris);
const before = step("before", fern);
const check = step("check", page);
const claim = "Everything ran in order.";
const calls = (...entries) => ({
	kind: "calls",
	calls: entries.map(([id, op]) => ({ id, ...op })),
});
const answer = { kind: "candidate", text: claim };
const start = {
	kind: "start",
	runId: "initial",
	version,
	instructions: "",
	input: submit.arguments.text,
	tools,
};
const correction = (event, nextRunId) => ({
	...event,
	kind: "correct",
	nextRunId,
	input: "Use the new plan.",
});
function storage() {
	const records = new Map();
	const key = (id, offset) => JSON.stringify([id, offset]);
	return {
		load: (...args) => structuredClone(records.get(key(...args))),
		commit(next, previous) {
			const id = key(next.runId ?? next.assignmentId, next.offset);
			if ((records.get(id)?.revision ?? 0) !== previous) return false;
			records.set(id, structuredClone(next));
			return true;
		},
	};
}

function fixture(placement, factory, settings = {}) {
	const store = storage();
	const journal = storage();
	const ledger = [];
	const writes = [];
	const approved = [];
	const views = [];
	const prompts = [];
	let next;
	let plan;
	let summaries = 0;
	let owner;
	const proof = (request) =>
		ledger.find(
			(entry) =>
				request.runId === entry.runId &&
				isDeepStrictEqual(request.call, entry.call),
		);
	const handlers = tools.map((tool) => ({
		tool,
		async authorize({ call }, signal) {
			approved.push(call.id);
			await settings.authorize?.(call);
			return signal;
		},
		async execute(request, context) {
			assert.ok(await context.current());
			const { call } = request;
			const result = {
				...request,
				outcome:
					call.id === settings.fail
						? { kind: "failed", reason: "Unavailable" }
						: call.name === "read"
							? { kind: "value", value: "text ".repeat(settings.size ?? 1) }
							: {
									kind: "effect",
									receipt: { line: writes.push(call.arguments.text) },
								},
			};
			ledger.push(result);
			if (settings.lost !== call.id) return result;
		},
	}));
	const saved = () => store.load("order");
	function reopen() {
		const options = {
			engine:
				settings.engine ??
				createEngine({ contextTokens: 2048, outputTokens: 256 }),
			verifyResult: (item) =>
				isDeepStrictEqual(item, proof(item)) &&
				(item.call.name !== "read" || settings.visible !== false),
			applies: () => true,
			checklist: { placement, steps: () => plan },
			recovery: { journal, handlers: () => handlers, read: proof },
			async *model(turn, _, context) {
				if (context.purpose === "compaction") {
					summaries++;
					assert.equal(turn.checklist, undefined);
					yield answer;
					return;
				}
				views.push(
					Object.fromEntries(
						turn.checklist.map(({ id, status }) => [id, status]),
					),
				);
				prompts.push(modelMessages(turn, context));
				yield next;
			},
		};
		const routes = settings.background
			? selectTools(options, () => ({
					kind: "background",
					tool: tools[2],
					argument: "text",
				}))
			: options;
		const binding = { assignmentId: "order", store };
		owner = factory
			? assignmentFactory(routes)({
					...binding,
					evidence() {},
					resuming: saved()?.current,
				})
			: createAssignment({ ...routes, ...binding });
	}
	reopen();
	const send = async (command, reply, steps) => {
		next = reply;
		plan = steps;
		return (await Array.fromAsync(owner.run(command))).at(-1);
	};
	const dispatch = (event) => owner.dispatcher.dispatch(event);
	async function complete(event, reply) {
		const report = await dispatch(event);
		assert.equal(report.status, "complete");
		return send({ ...event, kind: "results", results: report.results }, reply);
	}
	const resume = async (event) => {
		const suspended = await send({ ...event, kind: "suspend" });
		reopen();
		return send({ ...suspended, kind: "resume" });
	};
	return {
		send,
		writes,
		ledger,
		approved,
		dispatch,
		views,
		prompts,
		complete,
		reopen,
		resume,
		saved,
		seed: (state) => store.commit(state, 0),
		isCurrent: (event) => owner.isCurrent(event),
		retry: (event) => owner.retryDelivery(event.runId),
		summaries: () => summaries,
	};
}

async function copies(placement, factory, sequential) {
	const host = fixture(placement, factory, { lost: "one" });
	const steps = [first, sequential ? step("second", iris, ["first"]) : second];
	const event = await host.send(
		start,
		sequential ? calls(["one", iris], ["early", iris]) : calls(["one", iris]),
		steps,
	);
	assert.deepEqual(
		event.calls?.map((c) => c.id),
		["one"],
	);
	assert.equal((await host.dispatch(event)).status, "missing");
	host.reopen();
	const recovered = await host.resume(event);
	const another = await host.complete(
		recovered,
		calls(["two", iris], ["extra", iris]),
	);
	assert.deepEqual(host.views.at(-1), { first: "completed", second: "open" });
	assert.deepEqual(
		another.calls?.map((c) => c.id),
		["two"],
	);
	host.reopen();
	const pending = await host.resume(another);
	const done = await host.complete(pending, answer);
	assert.equal(done.text, claim);
	assert.deepEqual(host.views.at(-1), {
		first: "completed",
		second: "completed",
	});
	host.reopen();
	assert.equal((await host.retry(done)).text, claim);
	assert.deepEqual(host.writes, ["Iris", "Iris"]);
	assert.deepEqual(host.approved, ["one", "two"]);
	assert.equal((await host.dispatch(another)).status, "stale");
}

async function partialClaim(placement, factory) {
	const host = fixture(placement, factory);
	const pending = await host.send(start, calls(["one", iris]), [first, second]);
	const partial = await host.complete(pending, answer);
	assert.match(partial.text, /Still open\n- second/);
	host.reopen();
	assert.equal((await host.retry(partial)).text, partial.text);
	const another = await host.send(
		correction(partial, "finish"),
		calls(["two", iris], ["extra", iris]),
		[second, first],
	);
	assert.deepEqual(host.views.at(-1), { second: "open", first: "completed" });
	assert.deepEqual(
		another.calls.map((item) => item.id),
		["two"],
	);
	assert.equal((await host.complete(another, answer)).text, claim);
	assert.deepEqual(host.writes, ["Iris", "Iris"]);

	const mismatched = fixture(placement, factory);
	const request = await mismatched.send(start, calls(["one", iris]), [
		{ ...first, expected: "value" },
	]);
	const response = await mismatched.complete(request, calls(["again", iris]));
	assert.equal(response.kind, "candidate");
	assert.deepEqual(mismatched.writes, ["Iris"]);
	assert.equal(mismatched.views.at(-1).first, "waiting");
}

async function order(placement, factory) {
	const host = fixture(placement, factory, { size: 900 });
	const call = await host.send(start, calls(["one", iris]), [first]);
	const done = await host.complete(call, answer);
	host.reopen();
	const edited = await host.send(
		correction(done, "edit"),
		calls(["again", iris], ["before", fern]),
		[step("first", iris, ["before"]), before],
	);
	assert.deepEqual(
		edited.calls.map((c) => c.id),
		["before"],
	);
	const read = await host.complete(edited, calls(["page", page]));
	host.reopen();
	const more = await host.complete(
		await host.resume(read),
		calls(["more", operation("read", "more")]),
	);
	const report = await host.complete(more, calls(["again", iris]));
	assert.ok(host.summaries() > 0);
	assert.deepEqual(host.views.at(-1), {
		first: "waiting",
		before: "completed",
	});
	assert.equal(report.kind, "candidate");
	assert.match(report.text, /before its prerequisites|out of order|too early/i);
	assert.doesNotMatch(report.text, /Everything ran/);
	assert.doesNotMatch(
		JSON.stringify(host.prompts.at(-1)),
		/Confirmed checklist step \\"first/,
	);
	host.reopen();
	assert.equal((await host.retry(report)).text, report.text);
	assert.deepEqual(host.writes, ["Iris", "Fern"]);
	const claimed = await host.send(correction(report, "repeat"), answer);
	assert.equal(claimed.text, report.text);
	const fixed = await host.send(correction(claimed, "restore"), answer, [
		before,
		first,
	]);
	assert.equal(fixed.text, claim);
	assert.deepEqual(host.views.at(-1), {
		before: "completed",
		first: "completed",
	});
}

async function batch(placement, factory, partial) {
	const host = fixture(placement, factory, {
		lost: "two",
		fail: partial ? "one" : undefined,
	});
	const pending = await host.send(
		start,
		calls(["one", iris], ["two", iris], ["extra", iris], ["page", page]),
		[first, second, check],
	);
	assert.deepEqual(
		pending.calls.map((c) => c.id),
		["one", "two", "page"],
	);
	assert.equal((await host.dispatch(pending)).status, "missing");
	const resumed = await host.resume(pending);
	const done = await host.complete(resumed, answer);
	assert.deepEqual(host.views.at(-1), {
		first: partial ? "open" : "completed",
		second: "completed",
		check: "completed",
	});
	assert.equal(done.text === claim, !partial);
	assert.deepEqual(host.approved, ["one", "two", "page"]);
	host.reopen();
	const reordered = await host.send(correction(done, "reordered"), answer, [
		second,
		first,
	]);
	assert.deepEqual(host.views.at(-1), {
		second: "completed",
		first: partial ? "open" : "completed",
	});
	const removed = await host.send(
		correction(reordered, "removed"),
		calls(["again", iris], ["extra", iris]),
		[first],
	);
	if (partial) {
		assert.deepEqual(
			removed.calls.map((c) => c.id),
			["again"],
		);
		assert.equal((await host.complete(removed, answer)).text, claim);
	} else assert.equal(removed.kind, "candidate");
	assert.deepEqual(host.writes, ["Iris", "Iris"]);
}

async function generated(placement, factory) {
	const host = fixture(placement, factory, {
		async *engine(turn) {
			if (!turn.results.length)
				yield calls(["early", submit], ["read", page], ["other", fern]);
			else if (turn.results.length === 2)
				yield calls(["again", fern], ["send", submit], ["extra", submit]);
			else yield answer;
		},
	});
	const first = await host.send(start, undefined, [
		check,
		before,
		step("submit", submit, ["check"]),
	]);
	assert.deepEqual(
		first.calls.map((c) => c.id),
		["read", "other"],
	);
	host.reopen();
	const send = await host.complete(await host.resume(first));
	assert.deepEqual(
		send.calls.map((c) => c.id),
		["send"],
	);
	assert.equal((await host.complete(send)).text, claim);
	assert.deepEqual(host.writes, ["Fern", submit.arguments.text]);
	assert.deepEqual(host.approved, ["read", "other", "send"]);
}

async function approval(placement, factory, stage) {
	const config = {};
	const host = fixture(placement, factory, config);
	const steps = [check, step("submit", submit, ["check"])];
	const read = await host.send(start, calls(["page", page]), steps);
	config.background = true;
	host.reopen();
	const waiting = await host.complete(read);
	assert.equal(waiting.calls[0].name, "submit");
	assert.ok(await host.isCurrent(waiting));
	assert.equal(
		await host.isCurrent({
			...waiting,
			calls: [{ ...waiting.calls[0], arguments: {} }],
		}),
		false,
	);
	host.reopen();
	if (stage === "allowed") {
		const done = await host.complete(await host.resume(waiting));
		assert.equal(done.kind, "candidate");
		assert.deepEqual(host.writes, [submit.arguments.text]);
		return;
	}
	if (stage === "waiting") config.visible = false;
	else
		config.authorize = () => {
			config.visible = false;
		};
	const report = await host.dispatch(waiting);
	assert.equal(report.status, "stale");
	assert.equal(await host.isCurrent(waiting), false);
	const blocked = await host.resume(waiting);
	assert.equal(blocked.kind, "candidate");
	assert.match(blocked.text, /Still open/);
	assert.deepEqual(host.writes, []);
	assert.equal(host.approved.length, stage === "waiting" ? 1 : 2);
}

async function background(placement, factory) {
	const config = { background: true };
	const host = fixture(placement, factory, config);
	const steps = [check, step("submit", submit, ["check"])];
	const blocked = await host.send(start, undefined, steps);
	assert.equal(blocked.kind, "candidate");
	assert.match(blocked.text, /Still open/);
	assert.deepEqual(host.approved, []);
	assert.deepEqual(host.writes, []);
	const older = fixture(placement, factory, config);
	const pending = [{ id: "background", ...submit }];
	const event = {
		kind: "calls",
		version,
		assignmentId: "order",
		runId: start.runId,
		revision: 2,
		calls: pending,
	};
	assert.ok(
		older.seed({
			assignmentId: "order",
			revision: 2,
			previous: [],
			current: {
				version,
				runId: start.runId,
				input: start.input,
				instructions: "",
				tools,
				revision: 2,
				status: "waiting",
				pending,
				results: [],
			},
			checklist: { steps, placement, retired: [] },
		}),
	);
	assert.equal(await older.isCurrent(event), false);
	assert.equal((await older.dispatch(event)).status, "stale");
	assert.deepEqual(older.approved, []);
	assert.deepEqual(older.writes, []);
}

for (const placement of ["recorded", "temporary"]) {
	for (const factory of [false, true]) {
		await copies(placement, factory, false);
		await copies(placement, factory, true);
		await partialClaim(placement, factory);
		await batch(placement, factory, false);
		await batch(placement, factory, true);
		await order(placement, factory);
		await background(placement, factory);
		await generated(placement, factory);
		for (const stage of ["allowed", "waiting", "approval"])
			await approval(placement, factory, stage);
	}
}
