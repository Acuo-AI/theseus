import assert from "node:assert/strict";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { isDeepStrictEqual } from "node:util";
import { createHarness } from "@acuo/theseus";
import { createEngine } from "@acuo/theseus/engine";
import { openSession } from "@acuo/theseus/sessions";

const installed = import.meta.resolve("@acuo/theseus/engine");
const { createProvider } = await import(new URL("./provider.js", installed));
const { compactConversation } = await import(
	new URL("./compaction.js", installed)
);
const area = mkdtempSync(join(tmpdir(), "kept evidence "));
const seed = join(area, "seed");
const signal = new AbortController().signal;
const connection = {
	provider: "local",
	model: "scripted",
	options: { routes: [{ name: "book", port: 3000 }], language: "en" },
};
const rebuilt = {
	options: { language: "en", routes: [{ port: 3000, name: "book" }] },
	model: "scripted",
	provider: "local",
};
const different = {
	...rebuilt,
	options: { ...rebuilt.options, routes: [{ port: 4000, name: "book" }] },
};
const tools = [
	{
		name: "lookup",
		description: "Read a shipment.",
		schema: { type: "object" },
	},
];
const instruction =
	"Look up the shipment. Remember its date and say only Ready.";
const question = "What date did you find?";
const fact = "Heron ships June 18.";
const first = "Previous shipment July 2.";
const ledger = [];
const verify = (result) =>
	ledger.some((item) => isDeepStrictEqual(item, result));
const replay = { tools, connection, verifyResult: verify };
const budget = { contextTokens: 768, outputTokens: 128 };
const turn = {
	version: 1,
	runId: "followup",
	instructions: "",
	input: question,
	tools,
	results: [],
};
const requests = [];
let onSummary;
const server = createServer(async (req, res) => {
	const body = JSON.parse(await text(req));
	assert.equal(req.url, "/v1/chat/completions");
	requests.push(body);
	const summary = body.messages.at(-1).content.startsWith("Summarize facts");
	if (summary) {
		assert.doesNotMatch(
			JSON.stringify(body),
			/June 18|July 2|tool_call|lookup|reasoning/,
		);
		onSummary?.();
	}
	const found = body.messages.some(
		(m) => m.role === "tool" && m.content === fact,
	);
	const content = summary
		? "Earlier routine questions."
		: found
			? "June 18."
			: "Unknown.";
	res.writeHead(200, { "content-type": "application/json" });
	res.end(
		JSON.stringify({
			choices: [
				{
					index: 0,
					message: { role: "assistant", content },
					finish_reason: "stop",
				},
			],
		}),
	);
});

async function initialize() {
	const session = openSession({ directory: seed });
	try {
		let lookup;
		const host = createHarness({
			store: session.store,
			engine: createEngine({ contextTokens: 16384, outputTokens: 512 }),
			verifyResult: verify,
			async *model(turn) {
				if (lookup && !turn.results.length)
					yield {
						kind: "calls",
						calls: [{ id: "read", name: "lookup", arguments: {} }],
						reasoning: "private reasoning",
					};
				else
					yield {
						kind: "candidate",
						text: lookup ? "Ready." : "Previous shelf notes. ".repeat(45),
					};
			},
		});
		for (let i = 0; i < 10; i++) {
			lookup = i === 0 ? first : i === 9 ? fact : undefined;
			const start = await session.start(
				lookup ? instruction : "Where is shelf " + i + "?",
				undefined,
				{ expected: [], connection },
			);
			const result = (
				await Array.fromAsync(
					host.run({ ...start, version: 1, instructions: "", tools }),
				)
			).at(-1);
			if (!lookup) {
				assert.equal(result.kind, "candidate");
				continue;
			}
			assert.equal(result.kind, "calls");
			const { runId, calls, revision } = result;
			const record = {
				runId,
				call: calls[0],
				outcome: { kind: "value", value: lookup },
			};
			ledger.push(record);
			const answer = (
				await Array.fromAsync(
					host.run({
						kind: "results",
						version: 1,
						runId,
						revision,
						results: [record],
					}),
				)
			).at(-1);
			assert.equal(answer.text, "Ready.");
		}
		return session.id;
	} finally {
		session.close();
	}
}

async function check(id, config, mode) {
	const directory = join(area, mode);
	cpSync(seed, directory, { recursive: true });
	let session = openSession({ directory, id });
	let allowed = true;
	const requestHistory = (available, active) =>
		session.requestHistory(
			{
				tools: available,
				connection: rebuilt,
				verifyResult: (result) => allowed && verify(result),
			},
			active,
		);
	const verified = () => requestHistory(tools, signal);
	const source = createEngine(budget).compaction(createProvider(config));
	const preferences = mode === "preferences";
	const userContext = () =>
		session.preferences.context({ reminders: [{ memory: "label" }] });
	async function ask(options) {
		const model = createProvider(config, {
			...options,
			...(preferences && { userContext }),
		});
		return (await Array.fromAsync(model(turn, signal))).at(-1).text;
	}
	try {
		const original = session.history();
		if (preferences) {
			session.preferences.set("saved", "style", "Use short answers.");
			session.preferences.set(
				"conversation",
				"format",
				"Remember its date and say only Ready.",
			);
			session.preferences.set("memory", "label", "Use the printed copy.");
		}
		const projected = session.modelHistory();
		const prior = await session.requestHistory(replay, signal);
		assert.deepEqual(
			prior.filter((item) => item.role === "tool").map((item) => item.content),
			[first, fact],
		);
		assert.deepEqual(await verified(), prior);
		assert.deepEqual(
			await session.requestHistory(
				{ ...replay, connection: different },
				signal,
			),
			projected,
		);
		requests.length = 0;
		if (mode === "manual")
			assert.equal(
				await compactConversation(session, source, signal),
				"compacted",
			);
		const automatic =
			preferences || mode === "automatic" || mode === "automatic revoked";
		const revoked = mode.endsWith("revoked");
		const options = {
			history: await verified(),
			...(mode !== "fallback" && { requestHistory }),
			...(automatic && {
				async compactHistory(limit, active, ...usage) {
					const outcome = await compactConversation(
						session,
						source,
						active,
						limit,
						...usage,
					);
					if (outcome === "compacted") return session.modelHistory();
				},
			}),
		};
		if (revoked)
			onSummary = () => {
				allowed = false;
			};
		assert.equal(await ask(options), revoked ? "Unknown." : "June 18.", mode);
		onSummary = undefined;
		assert.ok(requests.length > 1);
		const body = requests.at(-1);
		if (preferences) {
			assert.match(body.messages.at(-1).content, /Use the printed copy/);
			assert.equal(
				body.messages.filter((message) =>
					message.content?.includes("Remember its date"),
				).length,
				1,
			);
			session.preferences.set("conversation", "format", "Include the date.");
			session.preferences.set("memory", "label", null);
		}
		const values = body.messages.filter((m) => m.role === "tool");
		assert.deepEqual(
			values.map((m) => m.content),
			revoked ? [] : [fact],
		);
		assert.equal(body.messages.at(preferences ? -2 : -1).content, question);
		assert.equal(body.messages.at(preferences ? -3 : -2).content, "Ready.");
		assert.doesNotMatch(JSON.stringify(body), /July 2|reasoning/);
		assert.deepEqual(session.history(), original);
		session.close();
		session = openSession({ directory, id });
		if (mode === "manual" || automatic) {
			const compacted = session.modelHistory();
			assert.deepEqual(compacted.slice(-2), projected.slice(-2));
			assert.ok(compacted.length < original.length);
			assert.doesNotMatch(JSON.stringify(compacted), /June 18|July 2|lookup/);
			if (revoked) assert.deepEqual(await verified(), compacted);
			allowed = true;
			const after = await verified();
			assert.deepEqual(after.slice(-5), prior.slice(-5));
			assert.equal(await ask({ history: after }), "June 18.");
			if (preferences) {
				const sent = JSON.stringify(requests.at(-1));
				assert.match(sent, /Use short answers/);
				assert.match(sent, /Include the date/);
				assert.doesNotMatch(sent, /Remember its date|printed copy/);
			}
			for (const change of [
				{ tools: [] },
				{ tools: [{ ...tools[0], description: "Read another record." }] },
				{ connection: different },
				{ verifyResult: () => false },
			])
				assert.deepEqual(
					await session.requestHistory({ ...replay, ...change }, signal),
					compacted,
				);
		} else {
			assert.deepEqual(session.modelHistory(), original);
			allowed = true;
			assert.equal(await ask({ history: await verified() }), "June 18.");
			assert.deepEqual(
				requests
					.at(-1)
					.messages.filter((m) => m.role === "tool")
					.map((m) => m.content),
				[fact],
			);
		}
		allowed = false;
		assert.equal(await ask({ history: await verified() }), "Unknown.");
		assert.doesNotMatch(
			JSON.stringify(requests.at(-1)),
			/June 18|July 2|tool_call/,
		);
		assert.equal(ledger.length, 2);
	} finally {
		onSummary = undefined;
		session.close();
	}
}

try {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const config = {
		name: "fixture",
		provider: "local",
		model: "scripted",
		url: "http://127.0.0.1:" + server.address().port + "/v1",
		...budget,
	};
	const id = await initialize();
	for (const mode of [
		"manual",
		"automatic",
		"fallback",
		"automatic revoked",
		"fallback revoked",
		"preferences",
	])
		await check(id, config, mode);
	console.log(
		"Retained shipment evidence passed compaction, restart and access changes.",
	);
} finally {
	server.closeAllConnections();
	server.close();
	rmSync(area, { recursive: true, force: true });
}
