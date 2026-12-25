import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createHarness, protocolVersion } from "@acuo/theseus";
import { createEngine } from "@acuo/theseus/engine";
import { createDispatcher } from "@acuo/theseus/tools";
import { isDeepStrictEqual } from "node:util";
import { service } from "./selection-host.mjs";

const tool = (name, description, ...fields) => ({
	name,
	description,
	schema: {
		type: "object",
		properties: Object.fromEntries(
			fields.map((field) => [field, { type: "string" }]),
		),
		required: fields,
		additionalProperties: false,
	},
});
const read = tool(
	"observe",
	"Read one fact about one light.",
	"target",
	"fact",
);
const members = tool("members", "List lights in one room.", "room");
const search = tool("search", "Look up a topic now.", "query");
const research = tool(
	"research",
	"Submit the complete task for background research.",
	"task",
);
const append = tool("append", "Append a note.", "text");
const task =
	"Compare Hubble and Webb for dusty star-forming regions in the background. Under 450 words, citing NASA and ESA. No file.";

function describe(results) {
	return results
		.filter(({ call }) => call.name === read.name)
		.map(({ call, outcome }) => {
			const state =
				outcome.kind === "value"
					? outcome.value
						? "on"
						: "off"
					: outcome.kind;
			return `${call.arguments.target} is ${state}.`;
		})
		.join(" ");
}

function claims(text) {
	const parts = Array.from(
		text.matchAll(/(range|island) is (on|off|denied)\./g),
	);
	if (parts.map(([sentence]) => sentence).join(" ") !== text) return;
	return parts.map(([, label, state]) =>
		state === "denied"
			? { kind: "missing", label }
			: { kind: "value", label, value: String(state === "on") },
	);
}

async function connect(remote) {
	const handle = service();
	if (!remote)
		return {
			send: async (message) =>
				structuredClone(handle(structuredClone(message))),
			close() {},
		};
	const child = fork(new URL("./selection-host.mjs", import.meta.url));
	const exit = once(child, "exit");
	return {
		async send(message) {
			const response = once(child, "message");
			child.send(message);
			return (await response)[0];
		},
		async close() {
			child.disconnect();
			assert.equal((await exit)[0], 0);
		},
	};
}

export async function replay(engine, remote, select) {
	const { send, close } = await connect(remote);
	const history = [];
	const sequences = [];
	const hostCalls = [];
	const returned = [];
	const proposals = [];
	const accepted = [];
	let serial = 0;
	const operation = ({ name, arguments: args }) => ({ name, arguments: args });
	async function ask(input, settings = {}) {
		await send({ kind: "configure", ...settings });
		const runId = String(++serial);
		const priorMembers = history.findLast(
			({ result }) =>
				result.call.name === members.name && result.outcome.kind === "value",
		);
		const known = priorMembers?.result.outcome.value;
		const firstProposal = proposals.length;
		let saved;
		const store = {
			load: () => saved,
			commit(next, previous) {
				assert.equal(saved?.revision ?? 0, previous);
				saved = next;
				return true;
			},
		};
		const available = [
			members,
			append,
			read,
			search,
			...(settings.unavailable ? [] : [research]),
		];
		if (remote) available.reverse();
		const grants = new Map();
		const handlers = available.map((tool) => ({
			tool,
			async authorize(request) {
				const grant = new AbortController();
				const allowed = await send({ kind: "permission" });
				if (settings.revoke) {
					await send({ kind: "configure", access: false });
					grant.abort();
				}
				grants.set(request.call.id, allowed && !grant.signal.aborted);
				return allowed ? grant.signal : false;
			},
			async execute(request, { signal }) {
				signal.throwIfAborted();
				hostCalls.push(request);
				const result = await send({ kind: "execute", request });
				returned.push(result);
				return result;
			},
		}));
		const dispatcher = createDispatcher({ store, handlers: () => handlers });
		const handed = [];
		let id = 0;
		let repeated = false;
		async function* model({ input, tools, results, instructions }) {
			function call(description, args) {
				const name = tools.find(
					(tool) => tool.description === description,
				).name;
				return { id: `call-${++id}`, name, arguments: args };
			}
			const discover = () => call(members.description, { room: "kitchen" });
			function observe(target, reordered = false) {
				return call(
					read.description,
					reordered ? { fact: "power", target } : { target, fact: "power" },
				);
			}
			const askFor = (...calls) => {
				proposals.push(...calls);
				return { kind: "calls", calls };
			};
			const answer = (text) => ({ kind: "candidate", text });
			const latest = results.at(-1);
			if (input.includes("in the background")) {
				yield latest
					? answer("Inline report.")
					: askFor(call(search.description, { query: input }));
			} else if (input.includes("twice")) {
				const write = () => call(append.description, { text: "Iris" });
				yield latest ? answer("Added twice.") : askFor(write(), write());
			} else if (input.includes("lights")) {
				if (!input.includes("kitchen"))
					yield answer("The kitchen or the study?");
				else if (instructions.startsWith("Kitchen lights ") && !repeated) {
					const targets = JSON.parse(
						instructions.slice("Kitchen lights ".length),
					);
					if (latest) repeated = true;
					yield askFor(discover(), ...targets.map((target) => observe(target)));
				} else if (!latest) yield askFor(discover());
				else if (latest.call.name === members.name) {
					const targets = latest.outcome.value;
					yield askFor(
						...targets.map((target) => observe(target)),
						observe(targets[0], true),
					);
				} else yield answer(describe(results));
			} else {
				const target = input.includes("island") ? "island" : "range";
				if (!latest)
					yield askFor(discover(), observe(target), observe(target, true));
				else if (!repeated && latest.outcome.kind !== "denied") {
					repeated = true;
					yield askFor(observe(target, true));
				} else yield answer(describe([latest]));
			}
		}
		const choose = ({ input }) =>
			input.includes("in the background")
				? { kind: "background", tool: research, argument: "task" }
				: {
						kind: "reads",
						reads: [read],
						discovery: [members],
						resolved: Boolean(known) || !input.includes("lights"),
						previous: history,
						refresh: settings.refresh,
						async current(result) {
							if (!(await send({ kind: "current", result }))) return false;
							return new AbortController().signal;
						},
						answer: describe,
					};
		const adapters = {
			store,
			engine,
			model,
			verifyResult(result) {
				if (result.outcome.kind === "denied")
					return grants.get(result.call.id) === false;
				return send({ kind: "verify", result });
			},
		};
		const harness = createHarness(select ? select(adapters, choose) : adapters);
		let command = {
			version: protocolVersion,
			kind: "start",
			runId,
			input,
			instructions:
				known && input.includes("kitchen")
					? `Kitchen lights ${JSON.stringify(known)}`
					: "The kitchen and study have lights.",
			tools: dispatcher.discover(),
		};
		const start = hostCalls.length;
		for (;;) {
			const events = await Array.fromAsync(harness.run(command));
			for (const event of events)
				if (event.kind === "accepted") accepted.push(...event.results);
			const event = events.at(-1);
			if (event.kind === "candidate") {
				assert.deepEqual(
					saved.results.map(({ call }) => call),
					handed,
				);
				assert.deepEqual(
					accepted.filter((r) => r.runId === runId),
					saved.results,
				);
				for (const result of saved.results)
					history.push({
						result,
						tool: available.find((tool) => tool.name === result.call.name),
					});
				const attempted = hostCalls.slice(start);
				const offered = proposals.slice(firstProposal);
				for (const call of handed) {
					if (call.name !== research.name)
						assert.ok(
							offered.some((original) => isDeepStrictEqual(original, call)),
						);
				}
				sequences.push({
					handoff: handed.map(operation),
					attempts: attempted.map(({ call }) => operation(call)),
					answer: event.text,
				});
				return event.text;
			}
			assert.equal(event.kind, "calls");
			handed.push(...event.calls);
			const { status, results } = await dispatcher.dispatch(event);
			assert.equal(status, "complete");
			assert.deepEqual(
				results.map(({ call }) => call),
				event.calls,
			);
			command = {
				kind: "results",
				version: event.version,
				runId,
				revision: event.revision,
				results,
			};
		}
	}
	try {
		assert.equal(await ask("Is the range light on?"), "range is on.");
		assert.equal(await ask("And the range light?"), "range is on.");
		assert.equal(await ask("Is the island light on?"), "island is off.");
		assert.equal(
			await ask("Refresh the range light.", {
				refresh: true,
				values: { range: false },
			}),
			"range is off.",
		);
		assert.equal(
			await ask("Is the range light on?", {
				expire: "range",
				values: { range: true },
			}),
			"range is on.",
		);
		assert.equal(
			await ask("Is the range light on?", { access: false }),
			"range is denied.",
		);
		assert.equal(
			await ask("Is the range light on?", { revoke: true, expire: "range" }),
			"range is denied.",
		);
		assert.equal(
			await ask("Is the range light on?", { fail: true }),
			"range is on.",
		);
		assert.equal(await ask("Are the lights on?"), "The kitchen or the study?");
		history.length = 0;
		const kitchen = await ask("Are the kitchen lights on?");
		assert.equal(
			kitchen,
			select
				? "range is on. island is off."
				: "range is on. island is off. range is on.",
		);
		const mixed = await ask("Are the kitchen lights on?", {
			expire: "island",
			values: { island: true },
		});
		assert.equal(
			mixed,
			select
				? "range is on. island is on."
				: "range is on. island is on. range is on. island is on.",
		);
		for (const settings of [
			{},
			{ declined: true },
			{ access: false },
			{ unavailable: true },
		]) {
			const text = await ask(task, settings);
			if (select)
				assert.equal(
					text,
					Object.keys(settings).length
						? "I couldn’t start background research."
						: "I submitted the request for background research.",
				);
			else assert.equal(text, "Inline report.");
		}
		const beforeNotes = await send({ kind: "log" });
		assert.deepEqual(beforeNotes.writes, []);
		assert.deepEqual(beforeNotes.assignments, select ? [task] : []);
		assert.equal(await ask("Append Iris twice."), "Added twice.");
		const log = await send({ kind: "log" });
		assert.deepEqual(log.writes, ["Iris", "Iris"]);
		assert.deepEqual(log.attempts, hostCalls);
		assert.deepEqual(log.records, returned);
		assert.deepEqual(
			accepted.filter((result) => result.outcome.kind !== "denied"),
			returned,
		);
		assert.equal(
			log.attempts.filter(
				({ call }) =>
					call.arguments.target === "desk" || call.arguments.target === "shelf",
			).length,
			0,
		);
		return { sequences, proposals };
	} finally {
		await close();
	}
}

function checkCalls({ sequences, proposals }, selected) {
	const observe = (target) => ({
		name: "observe",
		arguments: { target, fact: "power" },
	});
	const membership = { name: "members", arguments: { room: "kitchen" } };
	const range = observe("range");
	const island = observe("island");
	const assignment = { name: "research", arguments: { task } };
	const inline = { name: "search", arguments: { query: task } };
	const note = { name: "append", arguments: { text: "Iris" } };
	const noisy = (read) => [membership, read, read, read];
	const direct = (read) => (selected ? [read] : noisy(read));
	const denied = selected ? [range] : [membership, range, range];
	const taskCall = selected ? assignment : inline;
	const expected = [
		direct(range),
		selected ? [] : noisy(range),
		direct(island),
		direct(range),
		direct(range),
		denied,
		denied,
		selected ? [range, range] : noisy(range),
		[],
		selected ? [membership, range, island] : [membership, range, island, range],
		selected
			? [island]
			: [membership, range, island, membership, range, island],
		[taskCall],
		[taskCall],
		[taskCall],
		selected ? [] : [inline],
		[note, note],
	];
	assert.deepEqual(
		sequences.map(({ handoff }) => handoff),
		expected,
	);
	assert.deepEqual(
		sequences.map(({ attempts }) => attempts),
		expected.map((batch, i) => ([5, 6, 13].includes(i) ? [] : batch)),
	);
	assert.deepEqual(
		proposals
			.slice(0, 4)
			.map(({ name, arguments: args }) => ({ name, arguments: args })),
		noisy(range),
	);
	assert.equal(new Set(proposals.slice(0, 4).map(({ id }) => id)).size, 4);
	assert.notDeepEqual(
		Object.keys(proposals[1].arguments),
		Object.keys(proposals[2].arguments),
	);
}

async function checkSelection(select, engine) {
	const observation = {
		id: "first",
		name: read.name,
		arguments: { target: "counter", fact: "power" },
	};
	const repeat = { ...observation, id: "second" };
	const result = {
		runId: "previous",
		call: observation,
		outcome: { kind: "value", value: true },
	};
	const value = { tool: read, result };
	const grant = new AbortController();
	const write = { id: "write", name: append.name, arguments: { text: "Iris" } };
	async function propose(calls, overrides = {}) {
		let state;
		const adapters = {
			engine,
			store: {
				load: () => state,
				commit(next) {
					state = next;
					return true;
				},
			},
			verifyResult: () => false,
			async *model() {
				yield { kind: "calls", calls };
			},
		};
		const harness = createHarness(
			select(adapters, () => ({
				kind: "reads",
				reads: [read],
				discovery: [members],
				resolved: true,
				previous: [value],
				current: () => grant.signal,
				answer: describe,
				...overrides,
			})),
		);
		const events = await Array.fromAsync(
			harness.run({
				version: protocolVersion,
				kind: "start",
				runId: "followup",
				input: "Check the counter.",
				instructions: "",
				tools: [read, members, append],
			}),
		);
		assert.deepEqual(state.results, []);
		return events.at(-1);
	}
	await assert.rejects(propose([repeat, repeat]));
	await assert.rejects(
		propose([
			write,
			repeat,
			{ id: "malformed", name: members.name, arguments: { room: 1 } },
		]),
	);
	const different = {
		...repeat,
		arguments: { target: "counter", fact: "brightness" },
	};
	assert.deepEqual((await propose([different])).calls, [different]);
	const changed = { ...read, description: "A replacement sensor." };
	assert.deepEqual(
		(await propose([repeat], { previous: [{ tool: changed, result }] })).calls,
		[repeat],
	);
	for (const kind of ["denied", "failed", "effect"]) {
		const outcome =
			kind === "effect"
				? { kind, receipt: { position: 1 } }
				: { kind, reason: "Unavailable" };
		const previous = [value, { tool: read, result: { ...result, outcome } }];
		assert.deepEqual((await propose([repeat], { previous })).calls, [repeat]);
	}
	assert.deepEqual(
		(await propose([observation, write, repeat], { previous: [] })).calls,
		[observation, write, repeat],
	);
	assert.deepEqual(
		(await propose([observation, repeat], { reads: [] })).calls,
		[observation, repeat],
	);
	const revoked = await propose([repeat], {
		answer(_, signal) {
			grant.abort();
			signal.throwIfAborted();
		},
	});
	assert.deepEqual(revoked.calls, [repeat]);
}

async function checkCoverage(select, engine, mode) {
	const range = {
		id: "range",
		name: read.name,
		arguments: { target: "range", fact: "power" },
	};
	const island = {
		id: "island",
		name: read.name,
		arguments: { target: "island", fact: "power" },
	};
	const previous = {
		tool: read,
		result: {
			runId: "earlier",
			call: { ...range, id: island.id },
			outcome: { kind: "value", value: true },
		},
	};
	const reauthorized = mode === "reauthorized";
	const changeDuringCorrection =
		mode === "during-correction" || mode === "group-correction";
	const misread = changeDuringCorrection || mode === "corrected";
	let corrections = 0;
	const single =
		reauthorized || mode === "before-save" || mode === "during-correction";
	const fromHost = mode !== "subset";
	const grant = new AbortController();
	const islandGrant = new AbortController();
	const requests = [];
	const attempts = [];
	const replies = [];
	const verified = [];
	let revokeOnLoad = false;
	let saved;
	const store = {
		load() {
			if (revokeOnLoad) {
				revokeOnLoad = false;
				grant.abort();
			}
			return structuredClone(saved);
		},
		commit(state, expected) {
			assert.equal(saved?.revision ?? 0, expected);
			saved = structuredClone(state);
			return true;
		},
	};
	const handler = {
		tool: read,
		authorize({ call }, signal) {
			requests.push(call.arguments.target);
			return !reauthorized &&
				call.arguments.target === "range" &&
				grant.signal.aborted
				? false
				: signal;
		},
		execute(request) {
			const { target } = request.call.arguments;
			attempts.push(target);
			if (mode === "while-dispatching") grant.abort();
			const result = {
				...request,
				outcome: { kind: "value", value: target === "range" && !reauthorized },
			};
			replies.push(result);
			return result;
		},
	};
	const dispatcher = createDispatcher({ store, handlers: () => [handler] });
	const targets = single ? [range] : [range, island];
	const answers = {
		subjects({ results }) {
			return targets.map((call) => {
				const label = call.arguments.target;
				const accepted = results.findLast((r) =>
					isDeepStrictEqual(r.call, call),
				);
				if (accepted)
					return {
						kind: "fact",
						label,
						sources: [{ callId: accepted.call.id }],
					};
				assert.equal(call.name, previous.result.call.name);
				assert.deepEqual(call.arguments, previous.result.call.arguments);
				assert.ok(!grant.signal.aborted && verified.includes(label));
				return {
					kind: "fact",
					label,
					sources: [
						{
							document: "Verified reading",
							value: String(previous.result.outcome.value),
						},
					],
				};
			});
		},
		claims,
		async correct({ turn, evidence }) {
			corrections++;
			assert.deepEqual(turn.results, replies);
			assert.deepEqual(
				evidence,
				targets.map(({ arguments: { target: label } }) => ({
					kind: "value",
					label,
					value: String(label === "range"),
				})),
			);
			await Promise.resolve();
			if (changeDuringCorrection) grant.abort();
			return evidence
				.map(
					({ label, value }) =>
						`${label} is ${value === "true" ? "on" : "off"}.`,
				)
				.join(" ");
		},
	};
	const options = {
		kind: "reads",
		reads: [read],
		previous: fromHost ? [previous] : [],
		current(result) {
			assert.ok(
				[previous.result, ...replies].some((entry) =>
					isDeepStrictEqual(result, entry),
				),
			);
			verified.push(result.call.arguments.target);
			if (reauthorized && result.runId !== "earlier")
				return new AbortController().signal;
			return result.call.arguments.target === "range"
				? grant.signal
				: islandGrant.signal;
		},
		answer(observations) {
			if (
				!grant.signal.aborted &&
				(reauthorized || mode === "before-save" || mode === "group-revoke")
			)
				revokeOnLoad = true;
			if (misread && !grant.signal.aborted)
				return single ? "range is off." : "range is off. island is off.";
			return describe(observations);
		},
	};
	const adapters = {
		store,
		engine,
		async *model({ results }) {
			if (!results.length)
				yield { kind: "calls", calls: structuredClone(targets) };
			else if (mode === "subset")
				yield { kind: "calls", calls: [{ ...island, id: "again" }] };
			else yield { kind: "candidate", text: describe(results) };
		},
		verifyResult(result) {
			return result.outcome.kind === "denied"
				? grant.signal.aborted
				: replies.some((r) => isDeepStrictEqual(result, r));
		},
		answers,
	};
	const send = async (command) => {
		const harness = createHarness(select(adapters, () => options));
		return (await Array.fromAsync(harness.run(command))).at(-1);
	};
	const header = { version: protocolVersion, runId: "kitchen" };
	let event = await send({
		...header,
		kind: "start",
		input: single ? "Is the range light on?" : "Are the kitchen lights on?",
		instructions: "",
		tools: dispatcher.discover(),
	});
	const batches = [];
	while (event.kind === "calls") {
		assert.ok(batches.length < 2);
		assert.equal(saved.candidate, undefined);
		assert.deepEqual(
			event.calls,
			event.calls.map((call) =>
				call.arguments.target === "range" ? range : island,
			),
		);
		batches.push(event.calls.map(({ arguments: args }) => args.target));
		const report = await dispatcher.dispatch(event);
		assert.equal(report.status, "complete");
		const delivery = {
			...header,
			kind: "results",
			revision: event.revision,
			results: report.results,
		};
		if (mode === "mixed") {
			const original = structuredClone(saved);
			for (const [index, target] of ["desk", "shelf"].entries()) {
				saved.checkpoint.group[index].arguments.target = target;
				await assert.rejects(send(delivery), /Mismatched selection checkpoint/);
				assert.deepEqual(requests, ["island"]);
				saved = structuredClone(original);
			}
		}
		event = await send(delivery);
	}
	assert.equal(event.kind, "candidate");
	const revoked =
		single ||
		changeDuringCorrection ||
		mode === "while-dispatching" ||
		mode === "group-revoke";
	const expected = reauthorized
		? "range is off."
		: single
			? "range is denied."
			: revoked
				? "range is denied. island is off."
				: "range is on. island is off.";
	assert.equal(event.text, expected);
	assert.equal(saved.candidate, expected);
	assert.equal(corrections, Number(misread));
	assert.deepEqual(
		batches,
		single
			? [["range"]]
			: revoked
				? [["island"], ["range"]]
				: fromHost
					? [["island"]]
					: [["range", "island"]],
	);
	assert.deepEqual(requests, batches.flat());
	assert.deepEqual(
		attempts,
		reauthorized
			? ["range"]
			: single
				? []
				: fromHost
					? ["island"]
					: ["range", "island"],
	);
	assert.deepEqual(
		saved.results.map(({ call }) => call.arguments.target),
		requests,
	);
	if (!single && fromHost)
		assert.ok(verified.filter((target) => target === "range").length >= 2);
	if (!single) assert.ok(verified.includes("island"));
}

async function checkSequence(select, engine, remote) {
	const { send, close } = await connect(remote);
	const observe = (target, id) => ({
		name: read.name,
		id,
		arguments: { target, fact: "power" },
	});
	const range = "range";
	const island = "island";
	const both = [range, island];
	const target = (call) => call.arguments.target ?? call.name;
	async function exercise(
		mode,
		prior,
		expected,
		answer = "range is on. island is off.",
	) {
		const unavailable = [
			"stale",
			"expired-grant",
			"unreachable",
			"lost-again",
			"late",
			"stale-mixed",
			"alternating",
			"discovery-cycle",
		].includes(mode);
		const alternating = mode === "alternating" || mode === "changed";
		const single =
			(unavailable && mode !== "stale-mixed" && !alternating) ||
			[
				"discover",
				"known",
				"withdrawn",
				"repeat",
				"denied-repeat",
				"failed-repeat",
			].includes(mode);
		const targets = single ? [range] : both;
		await send({ kind: "configure", values: { range: true, island: false } });
		if (mode === "denied-repeat")
			await send({ kind: "configure", blocked: range });
		const previous = [];
		for (const name of prior) {
			const request = {
				runId: "earlier",
				call: observe(name, mode === "messages" ? "request-2" : name),
			};
			const result = await send({ kind: "execute", request });
			previous.push({ tool: read, result });
		}
		const header = { version: protocolVersion, runId: mode };
		let saved;
		let revokeOnLoad = false;
		const store = {
			load() {
				if (revokeOnLoad) {
					revokeOnLoad = false;
					grant.abort();
				}
				return structuredClone(saved);
			},
			commit(state, revision) {
				assert.equal(saved?.revision ?? 0, revision);
				saved = structuredClone(state);
				return true;
			},
		};
		const authorized = [];
		const denied = [];
		const handler = {
			tool: read,
			async authorize({ call }, signal) {
				authorized.push(target(call));
				if (await send({ kind: "permission", target: target(call) }))
					return signal;
				denied.push(call);
				return false;
			},
			async execute(request) {
				if (mode === "failed-repeat")
					await send({ kind: "configure", fail: true });
				if (
					(mode === "batch" || alternating) &&
					target(request.call) === island
				)
					await send({
						kind: "configure",
						expire: range,
						values: { range: false },
					});
				if (
					alternating &&
					saved.results.length === 2 &&
					target(request.call) === range
				)
					await send({
						kind: "configure",
						expire: island,
						values: { island: mode === "changed" },
					});
				return send({ kind: "execute", request });
			},
		};
		const directory = { ...handler, tool: members };
		const dispatcher = createDispatcher({
			store,
			handlers: () => [handler, directory],
		});
		let grant = new AbortController();
		const other = new AbortController();
		let repeated = false;
		let corrections = 0;
		let count = 0;
		let harness;
		const policy = {
			kind: "reads",
			reads: [read],
			discovery: [members],
			resolved: true,
			previous,
			async current(result) {
				if (!(await send({ kind: "current", result }))) return false;
				if (
					mode === "stale" ||
					(mode === "stale-mixed" && target(result.call) === island)
				)
					return false;
				if (mode === "expired-grant") return AbortSignal.abort();
				if (mode === "unreachable")
					throw new Error("Private verification failure");
				if (mode === "lost-again" || mode === "late")
					grant = new AbortController();
				return target(result.call) === range ? grant.signal : other.signal;
			},
			answer(results) {
				if (unavailable && mode !== "lost-again" && mode !== "late")
					assert.fail("Unverified answer");
				if (mode === "lost-again") grant.abort();
				if (mode === "late") revokeOnLoad = true;
				assert.deepEqual(
					results.map(({ call }) => target(call)),
					targets,
				);
				for (const result of results)
					assert.ok(
						[...previous.map((p) => p.result), ...saved.results].some(
							(record) => isDeepStrictEqual(record, result),
						),
					);
				if (mode === "correction" && !corrections) return "range is off.";
				return describe(results);
			},
		};
		const answers = {
			subjects({ results }) {
				assert.deepEqual(results, saved.results);
				return both.map((label) => {
					const record = results.findLast(({ call }) => target(call) === label);
					if (record)
						return {
							kind: "fact",
							label,
							sources: [{ callId: record.call.id }],
						};
					const prior = previous.find(
						({ result }) => target(result.call) === label,
					);
					assert.ok(prior && !grant.signal.aborted);
					return {
						kind: "fact",
						label,
						sources: [
							{
								document: "Verified reading",
								value: String(prior.result.outcome.value),
							},
						],
					};
				});
			},
			claims,
			async correct({ evidence }) {
				assert.equal(++corrections, 1);
				assert.deepEqual(evidence, claims("range is on. island is off."));
				grant.abort();
				await send({ kind: "configure", blocked: range });
				return "range is on. island is off.";
			},
		};
		const adapters = {
			store,
			engine,
			answers: mode === "correction" || unavailable ? answers : undefined,
			verifyResult(result) {
				return result.outcome.kind === "denied"
					? denied.some((call) => isDeepStrictEqual(call, result.call))
					: send({ kind: "verify", result });
			},
			async *model({ results }, signal, context) {
				assert.ok(++count <= 5);
				if (["stale", "expired-grant", "unreachable"].includes(mode))
					assert.deepEqual(results, []);
				if (
					(["expired", "batch"].includes(mode) && saved.results.length === 3) ||
					(["paused", "withdrawn"].includes(mode) && saved.results.length === 2)
				) {
					const superseded = saved.results[0].call.id;
					assert.equal(
						results.some(({ call }) => call.id === superseded),
						false,
					);
					assert.equal(
						context?.messages.some(
							(m) =>
								m.callId === superseded ||
								m.calls?.some((c) => c.id === superseded),
						) ?? false,
						false,
					);
				}
				const ask = (name) => ({
					kind: "calls",
					calls: [observe(name, `request-${count}`)],
				});
				let seen = results.map(({ call }) => target(call));
				if (mode === "messages" && context) {
					const calls = context.messages.flatMap((m) => m.calls ?? []);
					const replies = context.messages.filter((m) => m.role === "tool");
					assert.equal(calls.length, replies.length);
					assert.equal(
						new Set(calls.map((call) => call.id)).size,
						calls.length,
					);
					seen = replies.map(({ callId, content }) => {
						const call = calls.find((entry) => entry.id === callId);
						const result = results.find((record) =>
							isDeepStrictEqual(record.call.arguments, call.arguments),
						);
						assert.equal(result.call.name, call.name);
						assert.equal(content, JSON.stringify(result.outcome.value));
						return target(call);
					});
					assert.deepEqual(
						seen,
						results.map(({ call }) => target(call)),
					);
				}
				for (const result of results)
					assert.ok(
						[...previous.map((p) => p.result), ...saved.results].some(
							(record) => isDeepStrictEqual(record, result),
						),
					);
				if (
					(["discover", "known"].includes(mode) && count === 1) ||
					mode === "discovery-cycle"
				)
					yield {
						kind: "calls",
						calls: [
							{
								name: members.name,
								id: "directory",
								arguments: { room: "kitchen" },
							},
						],
					};
				else if ((mode === "batch" || alternating) && !seen.length)
					yield {
						kind: "calls",
						calls: both.map((name) => observe(name, name)),
					};
				else if (
					!seen.length ||
					["repeat", "denied-repeat", "failed-repeat"].includes(mode)
				)
					yield ask(range);
				else if (mode === "duplicate" && !repeated) {
					repeated = true;
					yield ask(range);
				} else if (single) yield { kind: "candidate", text: describe(results) };
				else if (mode === "cancel") {
					const stopped = await Array.fromAsync(
						harness.run({
							...header,
							kind: "cancel",
							revision: saved.revision,
						}),
					);
					assert.equal(stopped.at(-1).kind, "cancelled");
					assert.ok(signal.aborted);
					yield ask(island);
				} else if (!seen.includes(island)) yield ask(island);
				else if (mode === "subset" && !repeated) {
					repeated = true;
					yield ask(island);
				} else yield { kind: "candidate", text: describe(results.slice(-1)) };
			},
		};
		async function run(command) {
			harness = createHarness(select(adapters, () => policy));
			return (await Array.fromAsync(harness.run(command))).at(-1);
		}
		let event = await run({
			...header,
			kind: "start",
			input: single ? "Is the range light on?" : "Are the kitchen lights on?",
			instructions: "Kitchen lights range and island.",
			tools: dispatcher.discover(),
		});
		const handed = [];
		const accepted = [];
		while (event.kind === "calls") {
			assert.deepEqual(
				event.calls.map(target),
				expected.slice(handed.length, handed.length + event.calls.length),
			);
			handed.push(...event.calls.map(target));
			if (mode === "resume") {
				const paused = await run({
					...header,
					kind: "suspend",
					revision: event.revision,
				});
				const resume = { ...header, kind: "resume", revision: paused.revision };
				const original = structuredClone(saved);
				saved.checkpoint.group[0].arguments.target = "desk";
				await assert.rejects(run(resume), /Mismatched selection checkpoint/);
				assert.equal(authorized.length, 0);
				saved = original;
				event = await run(resume);
				assert.equal(event.kind, "resumed");
				assert.deepEqual(event.pending.map(target), [island]);
			}
			const report = await dispatcher.dispatch(event);
			assert.equal(report.status, "complete");
			if (mode === "withdrawn" && !accepted.length)
				await send({ kind: "configure", blocked: range, expire: range });
			if (mode === "batch" && !accepted.length) {
				assert.deepEqual(event.calls.map(target), both);
				assert.equal(
					await send({ kind: "current", result: report.results[0] }),
					false,
				);
			}
			accepted.push(...report.results);
			const delivery = {
				...header,
				kind: "results",
				revision: event.revision,
				results: report.results,
			};
			if (
				["resume", "correction", "paused"].includes(mode) &&
				handed.length === 1
			) {
				const original = structuredClone(saved);
				delete saved.checkpoint.engine;
				await assert.rejects(run(delivery), /Invalid selection checkpoint/);
				saved.checkpoint.engine = "other";
				await assert.rejects(run(delivery), /Invalid selection checkpoint/);
				assert.deepEqual(saved.results, []);
				saved = structuredClone(original);
				saved.checkpoint.group[0].arguments.target = "desk";
				await assert.rejects(run(delivery), /Mismatched selection checkpoint/);
				assert.deepEqual(authorized, [island]);
				saved = original;
				const stream = harness.run(delivery);
				assert.equal((await stream.next()).value.kind, "accepted");
				await stream.return();
				const paused = await run({
					...header,
					kind: "suspend",
					revision: saved.revision,
				});
				const resume = {
					...header,
					kind: "resume",
					revision: paused.revision,
				};
				const interrupted = structuredClone(saved);
				saved.checkpoint.group.reverse();
				await assert.rejects(run(resume), /Mismatched selection checkpoint/);
				saved = interrupted;
				if (mode === "paused")
					await send({
						kind: "configure",
						expire: island,
						values: { island: true },
					});
				event = await run(resume);
				continue;
			}
			if (handed.at(-1) === island) {
				if (mode === "expired")
					await send({
						kind: "configure",
						expire: range,
						values: { range: false },
					});
				if (mode === "revoked") {
					grant.abort();
					await send({ kind: "configure", blocked: range });
				}
			}
			event = await run(delivery);
		}
		assert.equal(corrections, Number(mode === "correction"));
		assert.deepEqual(handed, expected);
		assert.deepEqual(authorized, expected);
		assert.deepEqual(saved.results, accepted);
		assert.equal(saved.candidate, answer ?? undefined);
		if (mode === "cancel") {
			assert.equal(saved.status, "cancelled");
			assert.equal(event.kind, "started");
		} else {
			assert.equal(event.kind, "candidate");
			assert.equal(event.text, answer);
		}
		const log = await send({ kind: "log" });
		assert.deepEqual(
			log.records.filter((record) => record.runId === mode),
			accepted.filter((result) => result.outcome.kind !== "denied"),
		);
		assert.deepEqual(
			log.attempts
				.filter((attempt) => attempt.runId === mode)
				.map(({ call }) => target(call)),
			mode === "denied-repeat"
				? []
				: mode === "withdrawn"
					? [range]
					: mode === "revoked" || mode === "correction"
						? [island]
						: expected,
		);
	}
	try {
		const unavailable = "I couldn’t verify the current information.";
		await exercise("stale", [], [range, range], unavailable);
		await exercise("alternating", [], [...both, ...both], unavailable);
		await exercise(
			"changed",
			[],
			[...both, ...both, range],
			"range is off. island is on.",
		);
		await exercise("stale-mixed", [range], [island, island], unavailable);
		for (const mode of ["expired-grant", "unreachable", "lost-again", "late"])
			await exercise(mode, [range], [range], unavailable);
		await exercise("discovery-cycle", [], [], unavailable);
		await exercise("denied-repeat", [], [range], "range is denied.");
		await exercise("failed-repeat", [], [range, range], "range is failed.");
		await exercise("messages", [range], [island]);
		await exercise("duplicate", [], both);
		await exercise("repeat", [], [range], "range is on.");
		await exercise("discover", [], [range], "range is on.");
		await exercise("known", [range], [], "range is on.");
		await exercise("withdrawn", [], [range, range], "range is denied.");
		await exercise(
			"batch",
			[],
			[...both, range],
			"range is off. island is off.",
		);
		await exercise("first", [range], [island]);
		await exercise("second", [island], [range]);
		await exercise("all", both, []);
		await exercise("direct", [], both);
		await exercise("subset", [], both);
		await exercise("resume", [range], [island]);
		await exercise(
			"paused",
			[range],
			[island, island],
			"range is on. island is on.",
		);
		await exercise(
			"expired",
			[],
			[...both, range],
			"range is off. island is off.",
		);
		await exercise(
			"revoked",
			[range],
			[island, range],
			"range is denied. island is off.",
		);
		await exercise(
			"correction",
			[range],
			[island, range],
			"range is denied. island is off.",
		);
		await exercise("cancel", [range], [], null);
	} finally {
		await close();
	}
}

async function checkMixed(select, engine, remote) {
	const { send, close } = await connect(remote);
	const room = members.name;
	const write = append.name;
	const lookup = search.name;
	const range = "range";
	const island = "island";
	const name = ({ name, arguments: args }) => args.target ?? name;
	let run = 0;
	async function exercise(steps, expected = steps, options = {}) {
		const runId = String(++run);
		const header = { runId, version: protocolVersion };
		let id = 0;
		const serial = () => String(++id);
		const before = (await send({ kind: "log" })).writes.length;
		const observe = (target) => ({
			name: read.name,
			id: serial(),
			arguments: id % 2 ? { target, fact: "power" } : { fact: "power", target },
		});
		const call = (tool) => {
			if (tool === room)
				return { name: room, id: serial(), arguments: { room: "kitchen" } };
			if (tool === write)
				return { name: write, id: serial(), arguments: { text: "Iris" } };
			if (tool === lookup)
				return {
					name: lookup,
					id: serial(),
					arguments: { query: "Kitchen lighting" },
				};
			return observe(tool);
		};
		await send({ kind: "configure", values: { range: true, island: false } });
		const previous = [];
		for (const target of options.prior ?? []) {
			const result = await send({
				kind: "execute",
				request: { runId: "earlier", call: observe(target) },
			});
			previous.push({ tool: read, result });
		}
		if (options.expirePrior) await send({ kind: "configure", expire: range });
		let saved;
		const store = {
			load: () => structuredClone(saved),
			commit(next, revision) {
				assert.equal(saved?.revision ?? 0, revision);
				saved = structuredClone(next);
				return true;
			},
		};
		const denied = [];
		const authorized = [];
		const verified = [];
		let approved = !options.pause;
		const handlers = [read, members, append, search].map((tool) => ({
			tool,
			async authorize({ call }, signal) {
				if (name(call) === write && !approved) return;
				authorized.push(call);
				if (
					(name(call) !== write || !options.denyWrite) &&
					(await send({ kind: "permission", target: name(call) }))
				)
					return signal;
				denied.push(call);
				return false;
			},
			async execute(request) {
				const result = await send({ kind: "execute", request });
				if (options.expire === name(request.call))
					await send({
						kind: "configure",
						expire: range,
						values: { range: false },
					});
				else if (options.revoke === name(request.call))
					await send({ kind: "configure", blocked: range });
				else if (options.change && name(request.call) === write)
					await send({ kind: "configure", values: { range: false } });
				return result;
			},
		}));
		const dispatcher = createDispatcher({ store, handlers: () => handlers });
		const checked = [];
		const answered = [];
		const choose = () => ({
			kind: "reads",
			reads: [read],
			discovery: [members],
			previous,
			resolved: saved.results.some(
				({ call, outcome }) => name(call) === room && outcome.kind === "value",
			),
			async current(result) {
				assert.equal(result.call.name, read.name);
				const valid = await send({ kind: "current", result });
				if (!valid) return false;
				checked.push(result);
				return new AbortController().signal;
			},
			answer(results) {
				answered.push(results);
				const parts = [describe(results)];
				const receipts = saved.results.filter(
					({ call }) => name(call) === write,
				);
				if (receipts.some(({ outcome }) => outcome.kind === "denied"))
					parts.push("Permission to append Iris was denied.");
				else if (receipts.length) {
					for (const [index, { outcome }] of receipts.entries()) {
						assert.equal(outcome.kind, "effect");
						assert.equal(outcome.receipt.line, before + index + 1);
					}
					parts.push(`Added Iris ${receipts.length === 1 ? "once" : "twice"}.`);
				}
				for (const { call, outcome } of saved.results)
					if (name(call) === lookup && outcome.kind === "value")
						parts.push(outcome.value);
				return parts.join(" ");
			},
		});
		let step = 0;
		const adapters = {
			store,
			engine,
			verifyResult(result) {
				verified.push(result);
				return result.outcome.kind === "denied"
					? denied.some((call) => isDeepStrictEqual(call, result.call))
					: send({ kind: "verify", result });
			},
			async *model({ results }, _, context) {
				const active = saved.results.filter(
					({ call }, i, list) =>
						call.name !== read.name ||
						i ===
							list.findLastIndex((entry) => name(entry.call) === name(call)),
				);
				assert.deepEqual(
					results.filter((r) => r.runId === runId),
					active,
				);
				for (const result of results)
					if (result.call.name === read.name && result.outcome.kind === "value")
						assert.ok(
							checked.some((value) => isDeepStrictEqual(value, result)),
						);
				if (context) {
					const visible = context.messages.filter(
						(m) =>
							m.role === "tool" &&
							saved.results.some((r) => r.call.id === m.callId),
					);
					assert.deepEqual(
						visible.map((m) => m.callId),
						active.map((r) => r.call.id),
					);
				}
				const batch = steps[step++];
				if (batch) yield { kind: "calls", calls: batch.map(call) };
				else yield { kind: "candidate", text: describe(results.slice(-1)) };
			},
		};
		const issue = async (command) =>
			(
				await Array.fromAsync(
					createHarness(select(adapters, choose)).run({
						...header,
						...command,
					}),
				)
			).at(-1);
		const notes = steps.flat().filter((item) => item === write).length;
		const input = [
			notes ? `Append Iris to my notes ${notes === 1 ? "once" : "twice"}.` : "",
			steps.flat().includes(lookup) ? "Look up kitchen lighting." : "",
			"Are the kitchen lights on?",
		]
			.filter(Boolean)
			.join(" ");
		let event = await issue({
			kind: "start",
			input,
			instructions:
				"The range is in the kitchen. Check which other lights are there.",
			tools: dispatcher.discover(),
		});
		const accepted = [];
		const batches = [];
		while (event.kind === "calls") {
			const calls = event.calls;
			assert.deepEqual(calls.map(name), expected[batches.length]);
			batches.push(calls.map(name));
			let report = await dispatcher.dispatch(event);
			if (!approved) {
				assert.equal(report.status, "needs_approval");
				assert.deepEqual(report.results, []);
				const paused = await issue({
					kind: "suspend",
					revision: event.revision,
				});
				event = await issue({ kind: "resume", revision: paused.revision });
				assert.deepEqual(event.pending, calls);
				approved = true;
				report = await dispatcher.dispatch(event);
			}
			assert.equal(report.status, "complete");
			assert.deepEqual(
				report.results.map((result) => result.call),
				calls,
			);
			const delivery = {
				kind: "results",
				revision: event.revision,
				results: report.results,
			};
			if (options.damage && batches.length === 1) {
				const original = structuredClone(saved);
				saved.checkpoint.group[0].arguments.target = "desk";
				await assert.rejects(
					issue(delivery),
					/Mismatched selection checkpoint/,
				);
				saved = structuredClone(original);
				saved.pending.find((call) => name(call) === room).arguments.room =
					"study";
				await assert.rejects(
					issue(delivery),
					/Mismatched selection checkpoint/,
				);
				assert.deepEqual(verified, []);
				saved = original;
			}
			accepted.push(...report.results);
			event = await issue(delivery);
		}
		assert.equal(event.kind, "candidate");
		assert.deepEqual(batches, expected);
		assert.deepEqual(
			authorized,
			accepted.map((entry) => entry.call),
		);
		assert.deepEqual(saved.results, accepted);
		assert.deepEqual(verified, accepted);
		const log = await send({ kind: "log" });
		assert.deepEqual(
			log.writes.slice(before),
			expected
				.flat()
				.filter((item) => item === write && !options.denyWrite)
				.map(() => "Iris"),
		);
		assert.deepEqual(
			log.records.filter((r) => r.runId === runId),
			accepted.filter((r) => r.outcome.kind !== "denied"),
		);
		assert.deepEqual(
			log.attempts.filter((r) => r.runId === runId).map((r) => r.call),
			accepted.filter((r) => r.outcome.kind !== "denied").map((r) => r.call),
		);
		assert.equal(answered.length, 1);
		assert.deepEqual(
			answered[0].map(({ call }) => name(call)),
			[range, island],
		);
		const state = options.revoke
			? "denied"
			: options.expire || options.change
				? "off"
				: "on";
		const answer = [`range is ${state}. island is off.`];
		if (options.denyWrite) answer.push("Permission to append Iris was denied.");
		else if (notes === 1) answer.push("Added Iris once.");
		else if (notes === 2) answer.push("Added Iris twice.");
		if (steps.flat().includes(lookup)) answer.push("Inline findings");
		assert.equal(event.text, answer.join(" "));
		assert.equal(saved.candidate, event.text);
	}
	try {
		const pair = [range, island];
		const full = [room, ...pair];
		for (const batch of [
			[room, range],
			[range, room],
		]) {
			await exercise([batch, [island]]);
			await exercise([batch, pair], [[room], [island]], {
				prior: [range],
				damage: true,
			});
		}
		await exercise([[range, room, ...pair]], [[range, room, island]]);
		await exercise([[range], [room], pair], [[range], [room], [island]]);
		await exercise([full], [[room]], { prior: pair });
		await exercise([full, [island, range]], [full]);
		await exercise([full], [full, [range]], { expire: island });
		await exercise([full], [full, [range]], { revoke: island });
		await exercise(
			[[range], [room], [island]],
			[[range], [room], [range], [island]],
			{ expire: room },
		);
		await exercise([[room, range], [island]], [[room], [range], [island]], {
			prior: [range],
			revoke: room,
		});
		await exercise([[range, write, ...pair]], undefined, { change: true });
		await exercise([[range], [write], pair], undefined, { change: true });
		await exercise([[range], [write, ...pair]], undefined, { change: true });
		await exercise(
			[[range], [write], [island]],
			[[range], [write], [range], [island]],
			{ prior: [range], expirePrior: true, expire: write },
		);
		await exercise(
			[[range, write, island]],
			[[range, write, island], [range]],
			{ revoke: write },
		);
		await exercise(
			[[range, room, write, island]],
			[[range, room, write, island], [range]],
			{ expire: write },
		);
		await exercise([[range, write, island]], undefined, { denyWrite: true });
		await exercise([[range, lookup, island]]);
		await exercise(
			[[range, room], [lookup], [island]],
			[[range, room], [lookup], [range], [island]],
			{ expire: lookup },
		);
		await exercise([[write, room, ...pair]], undefined, {
			prior: [range],
			pause: true,
			change: true,
		});
		await exercise([[range, write, range, write, ...pair]], undefined, {
			change: true,
		});
	} finally {
		await close();
	}
}

if (import.meta.main) {
	const { selectTools } = await import("@acuo/theseus/selection");
	const theseus = createEngine({ contextTokens: 8192, outputTokens: 1024 });
	for (const engine of [undefined, theseus]) {
		await checkSelection(selectTools, engine);
		for (const remote of [false, true]) {
			await checkMixed(selectTools, engine, remote);
			await checkSequence(selectTools, engine, remote);
		}
		for (const mode of [
			"before-save",
			"during-correction",
			"reauthorized",
			"subset",
			"mixed",
			"while-dispatching",
			"group-revoke",
			"corrected",
			"group-correction",
		])
			await checkCoverage(selectTools, engine, mode);
	}
	for (const select of [undefined, selectTools]) {
		const result = await replay(undefined, false, select);
		checkCalls(result, Boolean(select));
		for (const [engine, remote] of [
			[undefined, true],
			[theseus, false],
			[theseus, true],
		])
			assert.deepEqual(await replay(engine, remote, select), result);
		console.log(
			select ? "With selection" : "Without selection",
			result.proposals.length,
			"tool calls proposed",
			result.sequences.flatMap(({ attempts }) => attempts).length,
			"attempts",
		);
	}
}
