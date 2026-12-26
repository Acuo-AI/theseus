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
	const runs = storage();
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
							? {
									kind: "value",
									value: settings.read
										? settings.read(call, writes)
										: settings.current
											? "read:" + call.id
											: "text ".repeat(settings.size ?? 1),
								}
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
			applies: (item) => item.runId !== "source" || settings.applies !== false,
			checklist: { placement, steps: () => plan },
			recovery: { journal, handlers: () => handlers, read: proof },
			async *model(turn, _, context) {
				if (context?.purpose === "compaction") {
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
				prompts.push(context ? modelMessages(turn, context) : turn.results);
				yield typeof next === "function" ? next(turn) : next;
			},
		};
		if (settings.native === false) delete options.engine;
		const routes =
			settings.current || settings.background
				? selectTools(
						settings.previous && !settings.detached
							? { ...options, store: runs }
							: options,
						({ runId }) =>
							settings.background === true || settings.background === runId
								? {
										kind: "background",
										tool: tools[2],
										argument: "text",
									}
								: {
										kind: "reads",
										reads: [tools[1]],
										previous: settings.previous,
										refresh: settings.refresh,
										current: settings.current,
										answer:
											settings.answer ??
											((results) =>
												results.map((item) => item.outcome.value).join(" ")),
									},
					)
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
	const resume = async (event, reply) => {
		const suspended = await send({ ...event, kind: "suspend" });
		reopen();
		return send({ ...suspended, kind: "resume" }, reply);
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

async function renewal(placement, factory, targets, expired, native = true) {
	const host = fixture(placement, factory, {
		native,
		current: ({ call }, signal) => (expired.includes(call.id) ? false : signal),
	});
	const requests = targets.map((name) => [name, operation("read", name)]);
	const initial = await host.send(start, calls(...requests), [check]);
	const again = await host.complete(initial, answer);
	assert.equal(again.kind, "calls");
	assert.deepEqual(
		again.calls.map((call) => call.arguments.text),
		expired,
	);
	assert.ok(await host.isCurrent(again));
	host.reopen();
	const pending = await host.resume(again);
	assert.deepEqual(pending.pending, again.calls);
	const done = await host.complete(pending, answer);
	assert.equal(done.kind, "candidate");
	assert.deepEqual(host.views.at(-1), { check: "completed" });
	for (const id of expired) {
		assert.ok(!done.text.includes("read:" + id));
		assert.ok(!JSON.stringify(host.prompts.at(-1)).includes("read:" + id));
	}
	for (const call of again.calls)
		assert.ok(done.text.includes("read:" + call.id));
	host.reopen();
	assert.equal((await host.retry(done)).text, done.text);
	assert.equal(host.ledger.length, targets.length + expired.length);
}

async function interruptedRenewal(placement, factory) {
	const grant = new AbortController();
	const settings = {
		current: ({ call }, signal) =>
			["page", "cover"].includes(call.id) ? grant.signal : signal,
		answer: (results) => {
			grant.abort();
			return results.map(({ outcome }) => outcome.value).join(" ");
		},
	};
	const host = fixture(placement, factory, settings);
	const first = await host.send(
		start,
		calls(["page", page], ["cover", operation("read", "cover")]),
		[check],
	);
	const pending = await host.complete(first, answer);
	assert.equal(pending.kind, "calls");
	assert.deepEqual(
		pending.calls.map((call) => call.arguments.text),
		["page", "cover"],
	);
	const saved = host.saved();
	const copy = fixture(placement, factory, settings);
	assert.ok(copy.seed(saved));
	copy.ledger.push(...structuredClone(host.ledger));
	const corrected = await copy.send(
		correction(pending, "again"),
		calls(["current", page]),
	);
	assert.equal((await copy.dispatch(pending)).status, "stale");
	assert.deepEqual(copy.views.at(-1), { check: "open" });
	const changed = await copy.complete(corrected, answer);
	assert.equal(changed.text, "read:current");
	assert.doesNotMatch(JSON.stringify(copy.prompts), /read:page|read:cover/);
	assert.deepEqual(host.saved(), saved);
	const resumed = await host.resume(pending);
	const original = await host.complete(resumed, answer);
	assert.equal(original.kind, "candidate");
	assert.doesNotMatch(original.text, /read:page|read:cover/);
	assert.equal(host.ledger.length, 4);
	assert.equal(copy.ledger.length, 3);
}

async function changedRoute(placement, factory, withdraw) {
	const grant = new AbortController();
	const settings = {
		current: () => grant.signal,
		background: "background",
	};
	const host = fixture(placement, factory, settings);
	const first = await host.send(start, calls(["page", page]), [check]);
	const ready = await host.complete(first, answer);
	assert.equal(ready.text, "read:page");
	if (withdraw) grant.abort();
	host.reopen();
	assert.equal(await host.isCurrent(ready), !withdraw);
	assert.equal(
		(await host.retry(ready))?.text,
		withdraw ? undefined : ready.text,
	);
	const changed = await host.send(correction(ready, "background"), undefined, [
		check,
		step("send", submit, ["check"]),
	]);
	if (withdraw) {
		assert.equal(changed.kind, "candidate");
		assert.match(changed.text, /Still open/);
		assert.deepEqual(host.writes, []);
	} else {
		assert.deepEqual(changed.calls[0].arguments, submit.arguments);
		await host.complete(await host.resume(changed));
		assert.deepEqual(host.writes, [submit.arguments.text]);
	}
}

async function selectedApproval(placement, factory, during) {
	const access = new AbortController();
	const config = {
		current: ({ call }, signal) =>
			call.id === "page" ? access.signal : signal,
	};
	const host = fixture(placement, factory, config);
	const steps = [check, step("submit", submit, ["check"])];
	const read = await host.send(start, calls(["page", page]), steps);
	const ready = await host.complete(read, calls(["send", submit]));
	assert.equal(ready.kind, "calls");
	assert.ok(await host.isCurrent(ready));
	host.reopen();
	if (during) config.authorize = () => access.abort();
	else access.abort();
	assert.equal((await host.dispatch(ready)).status, "stale");
	assert.equal(await host.isCurrent(ready), false);
	assert.deepEqual(host.writes, []);
	const fresh = await host.resume(ready, calls(["new", page]));
	assert.equal(fresh.kind, "calls");
	assert.deepEqual(
		fresh.calls.map((call) => call.name),
		["read"],
	);
	const allowed = await host.complete(fresh, calls(["ok", submit]));
	assert.equal(allowed.kind, "calls");
	const done = await host.complete(allowed, answer);
	assert.equal(done.kind, "candidate");
	assert.deepEqual(host.writes, [submit.arguments.text]);
}

async function wording(placement, factory, prerequisite) {
	const host = fixture(placement, factory, { background: true });
	const steps = prerequisite
		? [check, step("send", submit, ["check"])]
		: [step("send", submit)];
	let prior = await host.send(start, undefined, steps);
	if (!prerequisite) prior = await host.complete(prior);
	assert.equal(prior.kind, "candidate");
	host.reopen();
	const same = await host.send({
		...correction(prior, "wording"),
		input: "Keep the task. Use one sentence.",
	});
	assert.equal(same.kind, "candidate");
	assert.deepEqual(host.writes, prerequisite ? [] : [submit.arguments.text]);
	if (prerequisite) assert.match(same.text, /Still open/);
	host.reopen();
	assert.equal((await host.retry(same)).text, same.text);
	const change = correction(same, "new-request");
	const changed = await host.send(change, undefined, [
		step("send", operation("submit", change.input)),
	]);
	assert.equal(changed.kind, "calls");
	assert.deepEqual(changed.calls[0].arguments, { text: change.input });
	const completed = await host.complete(await host.resume(changed));
	const alternate = operation("submit", "Read the cover.");
	const edited = await host.send(correction(completed, "other"), undefined, [
		step("send", alternate),
	]);
	assert.deepEqual(edited.calls[0].arguments, alternate.arguments);
	const latest = await host.complete(edited);
	host.reopen();
	const final = await host.send(correction(latest, "clarify"));
	assert.equal(final.kind, "candidate");
	assert.deepEqual(host.writes, [
		...(prerequisite ? [] : [submit.arguments.text]),
		change.input,
		alternate.arguments.text,
	]);
}

async function independent(placement, factory) {
	const host = fixture(placement, factory, { background: true });
	const call = await host.send(start, undefined, [
		step("other", operation("submit", "Independent request.")),
	]);
	assert.deepEqual(call.calls[0].arguments, submit.arguments);
	await host.complete(call);
	assert.deepEqual(host.writes, [submit.arguments.text]);
	const pair = fixture(placement, factory, { background: true });
	const initial = await pair.send(start, undefined, [
		step("one", submit),
		step("two", submit, ["one"]),
	]);
	const next = await pair.complete(initial);
	const done = await pair.complete(await pair.resume(next));
	assert.equal(done.kind, "candidate");
	assert.deepEqual(pair.writes, [submit.arguments.text, submit.arguments.text]);
}

async function readAfterWrite(placement, factory, renew) {
	const access = new AbortController();
	const settings = {
		current: ({ call }, signal) =>
			call.id === "page" ? access.signal : signal,
		read: (_, writes) => (renew ? "Guide" : writes.length ? "Iris" : "Empty"),
	};
	const host = fixture(placement, factory, settings);
	const steps = [check, step("iris", iris, ["check"])];
	if (renew) steps.push(step("fern", fern, ["iris"]));
	const initial = await host.send(start, calls(["page", page]), steps);
	const write = await host.complete(initial, calls(["iris", iris]));
	const repeat = calls(["fresh", page]);
	const last = calls(["fern", fern]);
	const pending = await host.complete(
		await host.resume(write),
		renew ? last : repeat,
	);
	assert.equal(pending.kind, "calls");
	let request = pending;
	if (renew) {
		assert.equal(pending.calls[0].name, "append");
		access.abort();
		host.reopen();
		assert.equal(await host.isCurrent(pending), false);
		assert.equal((await host.dispatch(pending)).status, "stale");
		request = await host.resume(pending, repeat);
	}
	assert.deepEqual(
		request.calls.map((call) => call.name),
		["read"],
	);
	const outcome = await host.complete(
		await host.resume(request),
		renew ? last : answer,
	);
	let done = outcome;
	if (renew) {
		assert.deepEqual(host.views.at(-1), {
			check: "completed",
			iris: "completed",
			fern: "open",
		});
		assert.deepEqual(
			outcome.calls.map((call) => call.arguments.text),
			["Fern"],
		);
		done = await host.complete(await host.resume(outcome), answer);
	} else assert.equal(done.text, "Iris");
	assert.doesNotMatch(done.text, /too early/);
	assert.deepEqual(host.writes, renew ? ["Iris", "Fern"] : ["Iris"]);
	assert.deepEqual(
		host.ledger
			.filter(({ call }) => call.name === "read")
			.map(({ outcome }) => outcome.value),
		renew ? ["Guide", "Guide"] : ["Empty", "Iris"],
	);
	host.reopen();
	assert.equal((await host.retry(done)).text, done.text);
}

async function mixedReads(placement, factory) {
	const host = fixture(placement, factory, {
		current: (_, signal) => signal,
		read: (_, writes) => writes.join(" ") || "Empty",
	});
	const pending = await host.send(
		start,
		calls(["before", page], ["iris", iris], ["after", page]),
		[check, first],
	);
	assert.deepEqual(
		pending.calls.map((call) => call.id),
		["before", "iris", "after"],
	);
	const answerNow = await host.complete(await host.resume(pending), answer);
	assert.equal(answerNow.text, "Iris");
	assert.deepEqual(
		host.ledger
			.filter((item) => item.call.name === "read")
			.map((item) => item.outcome.value),
		["Empty", "Iris"],
	);
	assert.deepEqual(host.writes, ["Iris"]);
}

async function failedRefresh(placement, factory) {
	const host = fixture(placement, factory, {
		current: (_, signal) => signal,
		fail: "refresh",
	});
	const steps = [
		check,
		step("iris", iris, ["check"]),
		step("fern", fern, ["iris"]),
	];
	const initial = await host.send(start, calls(["before", page]), steps);
	const pending = await host.complete(initial, calls(["iris", iris]));
	const again = await host.complete(pending, calls(["refresh", page]));
	const blocked = await host.complete(
		again,
		calls(["fern", fern], ["retry", page]),
	);
	assert.deepEqual(
		blocked.calls.map((c) => c.id),
		["retry"],
	);
	assert.deepEqual(host.views.at(-1), {
		check: "open",
		iris: "waiting",
		fern: "waiting",
	});
	const ready = await host.complete(
		await host.resume(blocked),
		calls(["iris-copy", iris], ["fern", fern]),
	);
	assert.deepEqual(
		ready.calls.map((c) => c.id),
		["fern"],
	);
	assert.equal((await host.complete(ready, answer)).text, "read:retry");
	assert.deepEqual(host.writes, ["Iris", "Fern"]);
}

async function rebind(placement, factory) {
	const local = new AbortController();
	const prior = new AbortController();
	const result = {
		runId: "source",
		call: { id: "prior", ...page },
		outcome: { kind: "value", value: "Current guide" },
	};
	const settings = {
		current: (item, signal) =>
			item.runId === "source"
				? prior.signal
				: item.call.id === "page"
					? local.signal
					: signal,
		previous: [],
		lost: "one",
	};
	const host = fixture(placement, factory, settings);
	const steps = [
		check,
		step("first", iris, ["check"]),
		step("second", iris, ["first"]),
	];
	const read = await host.send(start, calls(["page", page]), steps);
	const initial = await host.complete(read, calls(["first", iris]));
	local.abort();
	host.ledger.push(structuredClone(result));
	settings.previous.push({ tool: tools[1], result });
	assert.equal((await host.dispatch(initial)).status, "stale");
	const waiting = await host.resume(initial, (turn) =>
		turn.results.some((item) => item.runId === "source")
			? calls(["one", iris])
			: calls(["repeat", page]),
	);
	assert.deepEqual(
		waiting.calls.map((c) => c.id),
		["one"],
	);
	assert.equal((await host.dispatch(waiting)).status, "missing");
	const next = await host.complete(
		await host.resume(waiting),
		calls(["two", iris]),
	);
	assert.deepEqual(host.writes, ["Iris"]);
	assert.deepEqual(host.views.at(-1), {
		check: "completed",
		first: "completed",
		second: "open",
	});
	prior.abort();
	assert.equal((await host.dispatch(next)).status, "stale");
	const retry = await host.resume(next, calls(["renew", page]));
	assert.deepEqual(
		retry.calls.map((c) => c.name),
		["read"],
	);
	const last = await host.complete(
		await host.resume(retry),
		calls(["again", iris], ["extra", iris]),
	);
	assert.deepEqual(
		last.calls.map((c) => c.id),
		["again"],
	);
	const done = await host.complete(await host.resume(last), answer);
	assert.equal(done.text, "read:renew");
	assert.deepEqual(host.writes, ["Iris", "Iris"]);
	host.reopen();
	assert.equal((await host.retry(done)).text, done.text);
	const cover = operation("read", "cover");
	const corrected = await host.send(
		correction(done, "changed"),
		calls(["cover", cover], ["duplicate", iris]),
		[step("check", cover), ...steps.slice(1)],
	);
	assert.deepEqual(
		corrected.calls.map((c) => c.id),
		["cover"],
	);
	const report = await host.complete(corrected, calls(["copy", iris]));
	assert.equal(report.kind, "candidate");
	assert.match(report.text, /too early/);
	assert.deepEqual(host.writes, ["Iris", "Iris"]);
}

async function orderedReads(placement, factory, scenario) {
	const earlier = new AbortController();
	const later = new AbortController();
	const prior = {
		runId: "source",
		call: { id: "page", ...page },
		outcome: { kind: "value", value: scenario === "move" ? "Guide" : "Empty" },
	};
	const supplied = !scenario.startsWith("local");
	const settings = {
		previous: supplied ? [{ tool: tools[1], result: prior }] : [],
		current: ({ runId, call }, signal) =>
			runId === "source" || call.id === "initial"
				? earlier.signal
				: call.id === "page"
					? later.signal
					: signal,
		read: (_, writes) =>
			scenario === "move" ? "Guide" : writes.join(" ") || "Empty",
	};
	const host = fixture(placement, factory, settings);
	if (supplied) host.ledger.push(structuredClone(prior));
	const post = step("after", page, ["first"]);
	const steps = [check, step("first", iris, ["check"])];
	const changed =
		scenario === "add" || scenario === "move" || scenario === "local move";
	const repeated = scenario === "renew" || scenario === "local renew";
	if (!changed) steps.push(post);
	if (repeated) steps.push(step("last", fern, ["after"]));
	const propose = (turn) =>
		turn.results.some((result) => result.call.name === "read")
			? calls(["iris", iris])
			: calls(["initial", page]);
	let append = await host.send(start, propose, steps);
	if (!supplied) append = await host.complete(append, propose);
	assert.deepEqual(
		append.calls.map((call) => call.name),
		["append"],
	);
	const verify = calls(["page", page]);
	let request = await host.complete(
		await host.resume(append),
		changed ? answer : verify,
	);
	host.reopen();
	if (changed) {
		assert.equal((await host.retry(request)).text, request.text);
		if (scenario === "add")
			request = await host.send(correction(request, "post"), verify, [
				...steps,
				post,
			]);
		else {
			if (!supplied)
				settings.previous.push({ tool: tools[1], result: host.ledger[0] });
			const updated = await host.send(
				correction(request, "post"),
				calls(["early", fern]),
				[first, step("check", page, ["first"]), step("last", fern, ["check"])],
			);
			assert.equal(updated.kind, "candidate");
			assert.deepEqual(host.views.at(-1), {
				first: "completed",
				check: "open",
				last: "waiting",
			});
			host.reopen();
			assert.match((await host.retry(updated)).text, /Still open/);
			request = await host.send(correction(updated, "confirm"), verify);
		}
	}
	assert.equal(request.kind, "calls");
	assert.deepEqual(
		request.calls.map((call) => call.id),
		["page"],
	);
	const finalWrite = repeated || scenario.endsWith("move");
	if (scenario === "move") {
		earlier.abort();
		assert.ok(await host.isCurrent(request));
	}
	const finish = calls(["fern", fern]);
	let done = await host.complete(
		await host.resume(request),
		finalWrite ? finish : answer,
	);
	if (repeated) {
		for (const [grant, stepId] of [
			[earlier, "check"],
			[later, "after"],
		]) {
			assert.deepEqual(
				done.calls.map((call) => call.name),
				["append"],
			);
			host.reopen();
			assert.equal(await host.isCurrent(done), true);
			grant.abort();
			assert.equal((await host.dispatch(done)).status, "stale");
			const refresh = await host.resume(done, calls([stepId, page]));
			assert.deepEqual(
				refresh.calls.map((call) => call.name),
				["read"],
			);
			const binding = host
				.saved()
				.checklist.bindings.find(
					(item) =>
						item.runId === refresh.runId && item.callId === refresh.calls[0].id,
				);
			assert.equal(binding.stepId, stepId);
			done = await host.complete(await host.resume(refresh), finish);
		}
	}
	if (finalWrite) {
		assert.deepEqual(
			done.calls.map((call) => call.arguments.text),
			["Fern"],
		);
		done = await host.complete(await host.resume(done), answer);
	}
	assert.ok(
		Object.values(host.views.at(-1)).every((status) => status === "completed"),
	);
	assert.equal(done.text, scenario === "move" ? "Guide" : "Iris");
	assert.deepEqual(host.writes, finalWrite ? ["Iris", "Fern"] : ["Iris"]);
	assert.deepEqual(
		host.ledger.slice(0, 3).map(({ call }) => call.name),
		["read", "append", "read"],
	);
	assert.deepEqual(
		host.ledger
			.slice(0, 3)
			.filter(({ call }) => call.name === "read")
			.map(({ outcome }) => outcome.value),
		scenario === "move" ? ["Guide", "Guide"] : ["Empty", "Iris"],
	);
	if (scenario === "history")
		settings.previous.push({
			tool: tools[1],
			result: structuredClone(host.ledger[2]),
		});
	host.reopen();
	assert.equal((await host.retry(done)).text, done.text);
	if (scenario === "history") {
		const extra = await host.send(
			correction(done, "extra"),
			calls(["fern", fern]),
			[...steps, step("fern", fern, ["after"])],
		);
		assert.deepEqual(
			extra.calls.map((call) => call.arguments.text),
			["Fern"],
		);
		const complete = await host.complete(await host.resume(extra), answer);
		assert.equal(complete.text, claim);
		assert.deepEqual(host.writes, ["Iris", "Fern"]);
	}
	if (scenario === "prior") {
		earlier.abort();
		assert.equal(await host.retry(done), undefined);
	}
}

async function priorOrder(placement, factory, ordered) {
	const cover = operation("read", "cover");
	const pageSource = {
		runId: "source",
		call: { id: "page", ...page },
		outcome: { kind: "value", value: "Page" },
	};
	const coverSource = {
		runId: "source",
		call: { id: "cover", ...cover },
		outcome: { kind: "value", value: "Cover" },
	};
	const history = ordered
		? [coverSource, pageSource]
		: [pageSource, coverSource];
	const grant = new AbortController();
	const host = fixture(placement, factory, {
		previous: history.map((result) => ({ tool: tools[1], result })),
		current: (item, signal) =>
			item.runId === "source" && item.call.id === "cover"
				? grant.signal
				: signal,
		answer: () => "Saved.",
	});
	host.ledger.push(...structuredClone(history));
	const steps = [
		step("cover", cover),
		step("page", page, ["cover"]),
		step("first", iris, ["page"]),
	];
	const propose = (turn) =>
		turn.results.some((item) => item.call.arguments.text === "page")
			? calls(["iris", iris])
			: turn.results.some((item) => item.call.arguments.text === "cover")
				? calls(["check", page])
				: calls(["find", cover]);
	let pending = await host.send(start, propose, steps);
	if (!ordered) {
		assert.deepEqual(
			pending.calls.map((c) => c.name),
			["read"],
		);
		pending = await host.complete(await host.resume(pending), propose);
	}
	assert.deepEqual(
		pending.calls.map((c) => c.name),
		["append"],
	);
	grant.abort();
	assert.equal((await host.dispatch(pending)).status, "stale");
	const read = await host.resume(pending, calls(["fresh", cover]));
	const write = await host.complete(
		await host.resume(read),
		calls(["append", iris]),
	);
	const done = await host.complete(await host.resume(write), answer);
	assert.equal(done.text, "Saved.");
	assert.deepEqual(host.writes, ["Iris"]);
	assert.deepEqual(
		host.approved,
		ordered ? ["fresh", "append"] : ["check", "fresh", "append"],
	);
}

async function previousRead(placement, factory, stage) {
	const grant = new AbortController();
	const result = {
		runId: "source",
		call: { id: "prior", ...page },
		outcome: { kind: "value", value: "Original reading" },
	};
	const settings = {
		current: (item, signal) =>
			item.runId === "source" ? grant.signal : signal,
		previous: [{ tool: tools[1], result }],
		applies: stage !== "irrelevant",
		detached: stage === "detached",
		refresh: stage === "refresh",
		answer: () => "Submitted.",
	};
	const host = fixture(placement, factory, settings);
	if (stage !== "invalid") host.ledger.push(structuredClone(result));
	if (stage === "denied") grant.abort();
	const steps = [check, step("send", submit, ["check"])];
	const propose = (turn) =>
		turn.results.some(({ call }) => call.name === "read")
			? calls(["submit", submit])
			: calls(["page", page]);
	let pending = await host.send(start, propose, steps);
	assert.equal(pending.kind, "calls");
	if (["invalid", "denied", "refresh", "irrelevant"].includes(stage)) {
		assert.deepEqual(
			pending.calls.map((c) => c.name),
			["read"],
		);
		pending = await host.complete(pending, propose);
		assert.doesNotMatch(JSON.stringify(host.prompts), /Original reading/);
	} else {
		assert.match(JSON.stringify(host.prompts), /Original reading/);
		assert.doesNotMatch(
			JSON.stringify(host.saved().checklist),
			/Original reading/,
		);
		if (placement === "recorded") {
			const messages = host.prompts.at(-1);
			const shown = messages.findIndex(
				(message) => message.content === "Original reading",
			);
			assert.ok(shown > 0);
			assert.equal(
				messages[shown + 1].content,
				'Confirmed checklist step "check"',
			);
		}
		assert.deepEqual(host.approved, []);
	}
	assert.deepEqual(host.views.at(-1), { check: "completed", send: "open" });
	assert.deepEqual(
		pending.calls.map((call) => call.name),
		["submit"],
	);
	host.reopen();
	assert.ok(await host.isCurrent(pending));
	if (stage === "correction" || stage === "withdrawn") {
		settings.applies = stage !== "withdrawn";
		const prompts = host.prompts.length;
		pending = await host.send(correction(pending, "new"), propose);
		if (stage === "withdrawn") {
			assert.deepEqual(
				pending.calls.map((c) => c.name),
				["read"],
			);
			assert.doesNotMatch(
				JSON.stringify(host.prompts.slice(prompts)),
				/Original reading/,
			);
			pending = await host.complete(pending, propose);
		}
		assert.deepEqual(
			pending.calls.map((c) => c.name),
			["submit"],
		);
		assert.deepEqual(host.views.at(-1), { check: "completed", send: "open" });
	}
	if (stage === "approval") settings.authorize = () => grant.abort();
	if (stage === "changed")
		settings.previous[0].result = {
			...result,
			outcome: { kind: "value", value: "Changed reading" },
		};
	if (stage === "waiting") grant.abort();
	if (stage === "superseded")
		settings.previous.push({
			tool: tools[1],
			result: {
				...result,
				call: { ...result.call, id: "later" },
				outcome: { kind: "denied", reason: "Unavailable" },
			},
		});
	if (["approval", "changed", "waiting", "superseded"].includes(stage)) {
		assert.equal((await host.dispatch(pending)).status, "stale");
		assert.deepEqual(host.writes, []);
		assert.equal(await host.isCurrent(pending), false);
		const retry = await host.resume(pending, propose);
		assert.deepEqual(
			retry.calls.map((call) => call.name),
			["read"],
		);
		pending = await host.complete(retry, propose);
	}
	const done = await host.complete(await host.resume(pending), answer);
	assert.equal(done.text, "Submitted.");
	assert.deepEqual(host.writes, [submit.arguments.text]);
	host.reopen();
	assert.equal((await host.retry(done)).text, done.text);
	if (stage === "delivery") {
		grant.abort();
		assert.equal(await host.retry(done), undefined);
		assert.equal(await host.isCurrent(done), false);
	}
}

for (const placement of ["recorded", "temporary"]) {
	for (const factory of [false, true]) {
		for (const scenario of [
			"prior",
			"local",
			"add",
			"move",
			"local move",
			"history",
			"renew",
			"local renew",
		])
			await orderedReads(placement, factory, scenario);
		await mixedReads(placement, factory);
		await failedRefresh(placement, factory);
		await rebind(placement, factory);
		for (const renew of [true, false])
			await readAfterWrite(placement, factory, renew);
		for (const stage of [
			"delivery",
			"changed",
			"approval",
			"waiting",
			"invalid",
			"irrelevant",
			"detached",
			"correction",
			"withdrawn",
			"superseded",
			"denied",
			"refresh",
		])
			await previousRead(placement, factory, stage);
		await renewal(placement, factory, ["page"], ["page"]);
		await renewal(
			placement,
			factory,
			["page", "cover"],
			["page", "cover"],
			false,
		);
		await interruptedRenewal(placement, factory);
		await independent(placement, factory);
		for (const expired of [["page"], ["cover"], ["page", "cover"]])
			await renewal(placement, factory, ["page", "cover"], expired);
		for (const condition of [false, true]) {
			await priorOrder(placement, factory, condition);
			await changedRoute(placement, factory, condition);
			await selectedApproval(placement, factory, condition);
			await wording(placement, factory, condition);
		}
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
