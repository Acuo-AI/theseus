import assert from "node:assert/strict";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { createHarness } from "@acuo/theseus";
import { createEngine, modelMessages } from "@acuo/theseus/engine";
import { openSession } from "@acuo/theseus/sessions";

const installed = import.meta.resolve("@acuo/theseus/engine");
const { modelDriver } = await import(new URL("./connections.js", installed));
const { createProvider } = await import(new URL("./provider.js", installed));
const { clientHost } = await import(new URL("./client.js", installed));
const { describeUsage } = await import(
	new URL("./inspection-view.js", installed)
);
const { compactConversation } = await import(
	new URL("./compaction.js", installed)
);
const original = process.argv[2]
	? (
			await import(
				pathToFileURL(
					resolve(
						process.argv[2],
						"node_modules/@acuo/theseus/.build/sessions.js",
					),
				)
			)
		).openSession
	: openSession;
const root = mkdtempSync(join(tmpdir(), "preferences "));
process.env.HOME = root;
process.env.USERPROFILE = root;
const project = mkdtempSync(join(root, "project "));
const other = mkdtempSync(join(root, "other "));
const seed = join(root, "seed");
const signal = new AbortController().signal;
const identity = "Call me Dispatch.";
const saved = "Use slashes.";
const spoken = "Use commas between the fields.";
const corrected = "Use pipes between the fields.";
const memory = "The earlier label was Parcel-X.";
const reminder = "One print copy.";
const fact = "Parcel 23 goes to Oslo on May 12.";
const question = "Address me and list the city and date for parcel 23.";
const instructions = "Use the parcel record.";
const selection = {
	memories: ["format", "label", "missing"],
	reminders: [{ memory: "label" }, { memory: "dispatch" }, reminder],
};
const routes = ["local", "openai", "anthropic", "openrouter"];
const budget = { contextTokens: 1024, outputTokens: 128 };
const details = {
	openai: { prompt_tokens: 150, prompt_tokens_details: { cached_tokens: 60 } },
	anthropic: { prompt_tokens: 150 },
	openrouter: {
		prompt_tokens: 150,
		prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 30 },
	},
};
const requests = [];
let route;
let onSummary;
let onReply;
const env = { MOCK_KEY: "offline-only" };
function reply(messages) {
	const read = (label) => {
		const block = messages.find(
			(m) => m.role === "user" && m.content.startsWith(`${label}\n`),
		);
		return block ? JSON.parse(block.content.split("\n")[1]) : [];
	};
	const preferences = [
		...read("Instructions for this conversation"),
		...read("Saved user preferences"),
	];
	const name = preferences.find((p) => p.startsWith("Call me "))?.slice(8, -1);
	const separator = preferences.includes(corrected)
		? " | "
		: preferences.includes(spoken)
			? ", "
			: preferences.includes("Use colons.")
				? ": "
				: " / ";
	const known = messages.some((m) => m.content?.includes(fact));
	return [name, known ? "Oslo" : "?", known ? "May 12" : "?"].join(separator);
}
const server = createServer(async (req, res) => {
	assert.equal(req.url, "/v1/chat/completions");
	const body = JSON.parse(await text(req));
	requests.push(body);
	const summary = body.messages.at(-1).content.startsWith("Summarize facts");
	if (summary) {
		assert.doesNotMatch(
			JSON.stringify(body),
			/Call me |Use (?:commas|slashes|pipes)|Parcel-X|One print copy|dispatch slip|Retrieved notes|Reminder for this reply/,
		);
		onSummary?.();
	}
	const content = summary
		? body.messages.some((m) => m.content.includes(fact))
			? fact
			: "Older parcels."
		: (onReply?.(body.messages) ?? reply(body.messages));
	res.writeHead(200, { "content-type": "application/json" });
	res.end(
		JSON.stringify({
			choices: [
				{
					index: 0,
					finish_reason: "stop",
					message: { role: "assistant", content },
				},
			],
			usage: details[route],
		}),
	);
});

async function append(session, input, candidate) {
	const { runId } = await session.start(input);
	assert.equal(
		await session.store.commit(
			{
				version: 1,
				revision: 1,
				status: "answered",
				runId,
				input,
				candidate,
				instructions,
				tools: [],
				pending: [],
				results: [],
			},
			0,
		),
		true,
	);
}
async function initialize() {
	const session = original({ project, directory: seed });
	try {
		await append(session, `${spoken} Check parcel 23.`, `${fact} ${memory}`);
		return session.id;
	} finally {
		session.close();
	}
}
function grade(answer, style) {
	const city = Number(answer.includes("Oslo"));
	const date = Number(answer.includes("May 12"));
	return {
		preference: Number(
			answer.startsWith(`Dispatch${style}`) && answer.split(style).length === 3,
		),
		strict: city * date,
		equal: (city + date) / 2,
		weighted: (city + 2 * date) / 3,
	};
}
function cache(usage) {
	return {
		read: usage?.cachedTokens ?? null,
		written: usage?.cacheWriteTokens ?? null,
		uncached: usage?.uncachedTokens ?? null,
	};
}
function settings(provider) {
	route = provider;
	return {
		provider,
		name: "fixture",
		model: "scripted",
		url: `http://127.0.0.1:${server.address().port}/v1`,
		...budget,
		...(provider !== "local" && { keyEnv: "MOCK_KEY" }),
	};
}
function driver(session, provider) {
	const connection = settings(provider);
	let ingress;
	let counts;
	let compacted;
	const api = modelDriver(
		{ connection },
		{
			env,
			userContext: () => session.preferences.context(selection),
			requestHistory: (tools, active) =>
				session.requestHistory({ tools, verifyResult: () => false }, active),
			async compactHistory(limit, active, ...usage) {
				const outcome = await compactConversation(
					session,
					harness.compaction,
					active,
					limit,
					...usage,
				);
				if (outcome === "compacted") {
					compacted = session.modelHistory();
					return compacted;
				}
			},
			onUsage(value) {
				counts = value;
			},
		},
	);
	const harness = createHarness({
		engine: api.engine,
		store: session.store,
		verifyResult: () => false,
		async *model(turn, active, context) {
			if (context.purpose === "conversation")
				ingress = structuredClone(context);
			yield* api.model(turn, active, context);
		},
	});
	const owner = { store: session.store, engine: api.engine, harness };
	async function begin() {
		await api.preflight(question, [], signal);
		return {
			...(await session.start(question, owner)),
			version: 1,
			instructions,
			tools: [],
		};
	}
	async function ask(style, resume = false) {
		const command = resume
			? { ...(await session.resume(owner)), version: 1 }
			: await begin();
		compacted = undefined;
		const result = (await Array.fromAsync(harness.run(command))).at(-1);
		const body = requests.at(-1);
		assert.equal(result.kind, "candidate");
		assert.equal(body.model, "scripted");
		assert.equal(
			body.max_tokens ?? body.max_completion_tokens,
			budget.outputTokens,
		);
		const effective = { ...ingress, history: compacted ?? ingress.history };
		assert.deepEqual(body.messages, modelMessages({ results: [] }, effective));
		assert.deepEqual(ingress.preferences.saved, [identity]);
		assert.deepEqual(ingress.preferences.conversation, [
			style === ", " ? spoken : corrected,
		]);
		assert.equal(body.messages[0].content, instructions);
		assert.equal(
			body.messages.filter((m) => m.content === question).length,
			session.modelHistory().filter((m) => m.content === question).length,
		);
		assert.doesNotMatch(
			JSON.stringify(body),
			/Use slashes|Use colons|Receiving|foreign label|offline-only|cache_control/,
		);
		const score = grade(result.text, style);
		assert.deepEqual(score, {
			preference: 1,
			strict: 1,
			equal: 1,
			weighted: 1,
		});
		return { ingress, body, score, counts };
	}
	async function interrupt() {
		const stream = harness.run(await begin());
		assert.equal((await stream.next()).value.kind, "started");
		await stream.return();
	}
	async function placement(first) {
		const { messages } = first;
		const control = [...messages];
		control.splice(4, 0, ...control.splice(-3));
		let usage;
		const model = createProvider(connection, {
			env,
			onUsage(value) {
				usage = value;
			},
		});
		const turn = {
			version: 1,
			runId: "control",
			instructions,
			input: question,
			tools: [],
			results: [],
		};
		const result = (
			await Array.fromAsync(
				model(turn, signal, {
					...budget,
					purpose: "conversation",
					toolChoice: "auto",
					messages: control,
				}),
			)
		).at(-1);
		assert.deepEqual(requests.at(-1), { ...first, messages: control });
		assert.deepEqual(
			control.map((m) => JSON.stringify(m)).sort(),
			messages.map((m) => JSON.stringify(m)).sort(),
		);
		assert.equal(result.text, reply(messages));
		return cache(usage);
	}
	async function isolated(otherProject) {
		await append(otherProject, "Check parcel 23.", fact);
		const harness = createHarness({
			engine: createEngine({
				...budget,
				context: () => ({
					history: otherProject.modelHistory(),
					...otherProject.preferences.context(selection),
				}),
			}),
			model: createProvider(connection, { env }),
			store: otherProject.store,
			verifyResult: () => false,
		});
		const start = await otherProject.start(question);
		const answer = (
			await Array.fromAsync(
				harness.run({ ...start, version: 1, instructions, tools: [] }),
			)
		).at(-1);
		assert.equal(answer.text, "Receiving: Oslo: May 12");
		assert.doesNotMatch(
			JSON.stringify(requests.at(-1)),
			/Dispatch|commas|Parcel-X|dispatch slip/,
		);
	}
	async function builtin() {
		const host = await clientHost(
			{ project, tools: () => [], selection: { connection } },
			session,
			() => false,
		);
		try {
			const start = await session.start(question, host);
			const answer = (
				await Array.fromAsync(
					host.harness.run({ ...start, version: 1, instructions, tools: [] }),
				)
			).at(-1);
			assert.equal(answer.text, "Dispatch, Oslo, May 12");
			assert.doesNotMatch(
				JSON.stringify(requests.at(-1)),
				/Parcel-X|dispatch slip|print copy/,
			);
		} finally {
			await host.close?.();
		}
	}
	return {
		ask,
		interrupt,
		placement,
		isolated,
		builtin,
		compact: () => compactConversation(session, harness.compaction, signal),
	};
}

async function compare(id, provider, automatic) {
	const directory = mkdtempSync(join(root, "copy "));
	cpSync(seed, directory, { recursive: true });
	const open = () => openSession({ project, directory, id });
	let session = open();
	const otherProject = openSession({ project: other, directory });
	const otherHost = openSession({ project, directory, host: "separate" });
	try {
		assert.deepEqual(session.preferences.context(), {});
		const initial = session.history();
		const { set } = session.preferences;
		set("saved", "identity", identity);
		set("saved", "format", saved);
		set("memory", "format", "Use colons.");
		set("memory", "label", memory);
		set("memory", "dispatch", "A dispatch slip is ready.");
		set("conversation", "format", spoken);
		otherProject.preferences.set("saved", "identity", "Call me Receiving.");
		otherProject.preferences.set("saved", "format", "Use colons.");
		otherProject.preferences.set("memory", "missing", "A foreign label.");
		assert.deepEqual(otherProject.preferences.context(selection).preferences, {
			saved: ["Use colons.", "Call me Receiving."],
			conversation: [],
			memories: ["A foreign label."],
			reminders: [reminder],
		});
		assert.deepEqual(otherHost.preferences.context(), {});
		const sibling = openSession({ project, directory });
		try {
			assert.deepEqual(sibling.preferences.context().preferences, {
				saved: [saved, identity],
				conversation: [],
				memories: [],
			});
		} finally {
			sibling.close();
		}
		const before = driver(session, provider);
		const first = await before.ask(", ");
		assert.deepEqual(first.ingress.preferences.memories, [memory]);
		assert.deepEqual(first.ingress.preferences.reminders, [
			"A dispatch slip is ready.",
			reminder,
		]);
		assert.ok(first.body.messages.at(-1).content.includes(reminder));
		assert.equal(
			first.body.messages.filter((m) => m.content.includes(spoken)).length,
			1,
		);
		assert.equal(
			first.body.messages.filter((m) => m.content.includes(memory)).length,
			1,
		);
		assert.deepEqual(session.history().slice(0, 2), initial);
		assert.doesNotMatch(
			JSON.stringify(session.modelHistory()),
			/commas|Parcel-X|dispatch slip|print copy/,
		);
		const control = await before.placement(first.body);
		await before.isolated(otherProject);
		if (provider === "local") await before.builtin();
		const observed = cache(first.counts);
		const usage = describeUsage([
			{ requests: [{ purpose: "conversation", usage: first.counts }] },
		]);
		if (observed.uncached === null) assert.doesNotMatch(usage, /uncached/);
		else assert.match(usage, /40 cached\n30 written to cache\n80 uncached/);
		assert.deepEqual(control, observed);
		assert.deepEqual(
			observed,
			provider === "openrouter"
				? { read: 40, written: 30, uncached: 80 }
				: provider === "openai"
					? { read: 60, written: null, uncached: null }
					: { read: null, written: null, uncached: null },
		);
		for (let i = 0; i < 14; i++)
			await append(
				session,
				`Check parcel ${i}.`,
				"An older printed shipping label. ".repeat(14),
			);
		const current = driver(session, provider);
		if (automatic) await current.ask(", ");
		else {
			onSummary = () => set("memory", "late", "Archive label.");
			assert.equal(await current.compact(), "stale");
			onSummary = undefined;
			assert.equal(await current.compact(), "compacted");
		}
		assert.ok(session.modelHistory().length < session.history().length);
		await current.ask(", ");
		await current.interrupt();
		session.close();
		session = open();
		const after = driver(session, provider);
		await after.ask(", ", true);
		session.preferences.set("conversation", "format", corrected);
		const changed = await after.ask(" | ");
		assert.doesNotMatch(JSON.stringify(changed.body), /Use commas/);
		const staged = session.stageContext();
		assert.ok(
			staged.commit([{ role: "assistant", content: `${fact} ${memory}` }]),
		);
		session.preferences.set("memory", "label", null);
		session.preferences.set("memory", "dispatch", null);
		session.close();
		session = open();
		const switched = routes[(routes.indexOf(provider) + 1) % routes.length];
		const next = driver(session, switched);
		const final = await next.ask(" | ");
		assert.doesNotMatch(
			JSON.stringify(final.body),
			/Parcel-X|dispatch slip|Use commas/,
		);
		assert.deepEqual(final.ingress.preferences.memories, []);
		assert.deepEqual(final.ingress.preferences.reminders, [reminder]);
		assert.deepEqual(session.history().slice(0, 2), initial);
		assert.equal(
			session.history().filter((m) => m.content.includes(spoken)).length,
			1,
		);
		console.log(
			JSON.stringify({
				fixture: true,
				provider,
				automatic,
				score: first.score,
				observed,
				control,
			}),
		);
		return first.body.messages;
	} finally {
		onSummary = undefined;
		session.close();
		otherProject.close();
		otherHost.close();
	}
}

async function pending(provider, upgrade) {
	const directory = mkdtempSync(join(root, "pending "));
	const connection = settings(provider);
	const tools = [
		{
			name: "lookup",
			description: "Check a parcel.",
			schema: { type: "object" },
		},
	];
	const call = { name: "lookup", id: "lookup", arguments: {} };
	const label = "Print a blue label.";
	const late = "Keep the packing slip.";
	const input = `${spoken} ${question}`;
	const lookup = { reminders: [{ memory: "label" }, { memory: "slip" }] };
	let session = (upgrade ? original : openSession)({ directory, project });
	const { id } = session;
	const sibling = openSession({ directory, project });
	function reopen() {
		session.close();
		session = openSession({ directory, project, id });
	}
	function set() {
		session.preferences.set("saved", "identity", identity);
		session.preferences.set("conversation", "format", spoken);
		session.preferences.set("memory", "label", label);
		session.preferences.set("memory", "slip", late);
	}
	function connect() {
		const api = modelDriver(
			{ connection },
			{
				env,
				userContext: () => session.preferences?.context(lookup) ?? {},
				requestHistory: async () => session.modelHistory(),
			},
		);
		const harness = createHarness({
			engine: api.engine,
			store: session.store,
			verifyResult: () => true,
			async *model(turn, active, context) {
				if (!turn.results.length) {
					if (!upgrade)
						assert.deepEqual(context.preferences.reminders, [label, late]);
					yield {
						kind: "calls",
						calls: [call],
						text: `Checking. ${label}`,
						reasoning: label,
					};
					return;
				}
				assert.equal(turn.input.trim(), question);
				assert.doesNotMatch(
					JSON.stringify({ turn, context }),
					/Use commas|blue label/,
				);
				assert.deepEqual(context.preferences.conversation, [corrected]);
				assert.deepEqual(context.preferences.reminders, [late]);
				yield* api.model(turn, active, context);
			},
		});
		return { engine: api.engine, harness, store: session.store };
	}
	try {
		if (!upgrade) set();
		const owner = connect();
		const start = await session.start(input, owner, {
			expected: [],
			connection,
		});
		const first = (
			await Array.fromAsync(
				owner.harness.run({ ...start, version: 1, instructions, tools }),
			)
		).at(-1);
		assert.equal(first.kind, "calls");
		if (upgrade) {
			reopen();
			set();
		}
		session.preferences.set("conversation", "format", corrected);
		sibling.preferences.set("memory", "label", null);
		reopen();
		const after = connect();
		const resumed = (
			await Array.fromAsync(
				after.harness.run({ ...(await session.resume(after)), version: 1 }),
			)
		).at(-1);
		assert.deepEqual(resumed.pending, [call]);
		const runId = start.runId;
		const record = { runId, call, outcome: { kind: "value", value: fact } };
		onReply = (messages) => {
			sibling.preferences.set("memory", "slip", null);
			sibling.preferences.set("saved", "identity", "Call me Receiving.");
			return `${reply(messages)} ${late} ${identity}`;
		};
		const answer = (
			await Array.fromAsync(
				after.harness.run({
					kind: "results",
					version: 1,
					revision: resumed.revision,
					runId,
					results: [record],
				}),
			)
		).at(-1);
		onReply = undefined;
		assert.equal(answer.text, `Dispatch | Oslo | May 12 ${late} ${identity}`);
		const sent = JSON.stringify(requests.at(-1));
		assert.doesNotMatch(sent, /Use commas|blue label/);
		assert.match(sent, /Use pipes/);
		assert.match(sent, /Keep the packing slip/);
		reopen();
		assert.deepEqual(
			session.history().map((message) => message.content),
			[input, answer.text],
		);
		const replay = {
			tools,
			connection,
			verifyResult: (result) => {
				assert.deepEqual(result, record);
				return true;
			},
		};
		const history = await session.requestHistory(replay, signal);
		assert.ok(
			history.some((message) => message.content.trim() === "Checking."),
		);
		assert.ok(
			history.some(
				(message) => message.role === "tool" && message.content === fact,
			),
		);
		assert.deepEqual(
			await session.requestHistory(
				{ ...replay, verifyResult: () => false },
				signal,
			),
			session.modelHistory(),
		);
		for (const view of [
			history,
			session.modelHistory(),
			session.stageContext().messages,
		]) {
			assert.equal(view[0].content.trim(), question);
			assert.doesNotMatch(
				JSON.stringify(view),
				/Use commas|blue label|Keep the packing slip|Call me Dispatch/,
			);
		}
		assert.deepEqual(session.preferences.context(lookup).preferences, {
			saved: ["Call me Receiving."],
			conversation: [corrected],
			memories: [],
		});
		sibling.preferences.set("memory", "label", label);
		assert.deepEqual(
			session.preferences.context(lookup).preferences.reminders,
			[label],
		);
		assert.doesNotMatch(
			JSON.stringify(await session.requestHistory(replay, signal)),
			/blue label/,
		);
		sibling.preferences.set("memory", "label", null);
		await append(session, "A new request.", label);
		assert.equal(session.modelHistory().at(-1).content, label);
	} finally {
		onReply = undefined;
		session.close();
		sibling.close();
	}
}

try {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	assert.deepEqual(grade("Oslo, May 12", ", "), {
		preference: 0,
		strict: 1,
		equal: 1,
		weighted: 1,
	});
	assert.deepEqual(grade("Dispatch, Oslo, ?", ", "), {
		preference: 1,
		strict: 0,
		equal: 0.5,
		weighted: 1 / 3,
	});
	const id = await initialize();
	let baseline;
	for (const provider of routes) {
		await pending(provider, false);
		await pending(provider, true);
		for (const automatic of [false, true]) {
			const messages = await compare(id, provider, automatic);
			baseline ??= messages;
			assert.deepEqual(messages, baseline);
		}
	}
} finally {
	server.closeAllConnections();
	server.close();
	rmSync(root, { recursive: true, force: true });
}
