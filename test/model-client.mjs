import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { listSessions, openSession } from "@acuo/theseus/sessions";
import { interactive } from "./terminal-client.mjs";

const project = mkdtempSync(join(tmpdir(), "model workspace "));
const credential = "private-fixture-value";
const host = realpathSync("orders.mjs");
const usingHost = ["--host", host];
const bin = resolve("node_modules/@acuo/theseus/.build/cli.js");
const options = {
	cwd: project,
	env: {
		...process.env,
		HOME: project,
		USERPROFILE: project,
		NO_COLOR: "1",
		MOCK_MODEL_KEY: credential,
	},
	timeout: 30000,
};
const observed = [];
let mode = "text";
const malformed = [
	"duplicate",
	"wrong",
	"rounded",
	"empty-type",
	"partial-json",
	"partial-stream",
];
const list = Array.from(
	{ length: 100 },
	(_, i) => `${String(i).padStart(3, "0")} 0123456789ab`,
).join("\n");
const stopped = Promise.withResolvers();
const checking = Promise.withResolvers();
const disconnected = Promise.withResolvers();
function respond(body, res) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	function send(type, fields) {
		res.write(
			`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`,
		);
	}
	const result = body.input.findLast(
		(item) => item.type === "function_call_output",
	);
	const output = [];
	if (!result && ["read", "hold"].includes(mode)) {
		const name = mode === "read" ? "shippingDate" : "hold";
		output.push(
			{
				id: "rs_first",
				type: "reasoning",
				encrypted_content: "sealed-context",
				summary: [],
			},
			{
				id: "fc_first",
				type: "function_call",
				call_id: "call_first",
				name,
				arguments: '{"order":218}',
				status: "completed",
			},
		);
		send("response.output_item.done", { item: output[1], output_index: 1 });
	} else {
		const answer =
			mode === "read"
				? `Ships on ${result.output}.`
				: mode === "hold"
					? "Done."
					: "Connected.";
		send("response.output_text.delta", { delta: answer.slice(0, 2) });
		send("response.output_text.delta", { delta: answer.slice(2) });
		output.push({
			id: "msg_first",
			type: "message",
			role: "assistant",
			phase: "final_answer",
			status: "completed",
			content: [{ type: "output_text", text: answer, annotations: [] }],
		});
	}
	send("response.completed", {
		response: {
			status: "completed",
			output,
			usage: {
				input_tokens: 14,
				output_tokens: 8,
				total_tokens: 22,
				output_tokens_details: { reasoning_tokens: 5 },
			},
		},
	});
	res.end();
}
const server = createServer(async (req, res) => {
	const source = req.url.split("/")[1];
	const authorized =
		source === "hosted"
			? req.headers.authorization === `Bearer ${credential}`
			: req.headers.authorization === undefined;
	if (!authorized || mode === "rejected")
		return res.writeHead(401).end(credential);
	if (req.method === "GET" && req.url.endsWith("/models")) {
		if (source === "chat-only") return res.writeHead(405).end();
		if (mode === "checking") {
			res.once("close", disconnected.resolve);
			checking.resolve();
			return;
		}
		return res.end(JSON.stringify({ data: [{ id: `${source}-id` }] }));
	}
	const body = JSON.parse(await text(req));
	observed.push({ source, path: req.url, body });
	if (mode === "bad-settings")
		return res.writeHead(400).end(
			JSON.stringify({
				error: { param: "reasoning.effort", message: credential },
			}),
		);
	if (req.url === "/hosted/v1/responses") return respond(body, res);
	if (mode === "unknown") return res.writeHead(404).end(credential);
	if (mode === "unreachable") return res.writeHead(503).end(credential);
	if (malformed.includes(mode)) {
		const call = (name, args) => ({
			id: "one",
			type: "function",
			index: 0,
			function: { name, arguments: args },
		});
		const truncated = mode.startsWith("partial-");
		const args = {
			wrong: '{"order":"218"}',
			rounded: '{"order":218.000000000000001}',
			"empty-type": '{"order":218}',
		};
		const tool_calls = [call("shippingDate", args[mode] ?? '{"or')];
		if (mode === "duplicate") tool_calls.push(call("", 'der":218}'));
		if (mode === "partial-stream" || mode === "empty-type") {
			if (mode === "empty-type") tool_calls[0].type = "";
			res.writeHead(200, { "content-type": "text/event-stream" });
			send({ tool_calls });
			send({}, truncated ? "length" : "tool_calls");
			return res.end("data: [DONE]\n\n");
		}
		res.writeHead(200, { "content-type": "application/json" });
		return res.end(
			JSON.stringify({
				choices: [
					{
						index: 0,
						finish_reason: truncated ? "length" : "tool_calls",
						message: { role: "assistant", tool_calls },
					},
				],
			}),
		);
	}
	res.writeHead(200, { "content-type": "text/event-stream" });
	function send(delta, finish_reason = null) {
		const data = JSON.stringify({
			choices: [{ index: 0, delta, finish_reason }],
		});
		res.write(`data: ${data.slice(0, 6)}`);
		res.write(`${data.slice(6)}\r\n\r\n`);
	}
	const result = body.messages.findLast((message) => message.role === "tool");
	if (mode === "ansi") {
		send({ content: `${credential.slice(0, 8)}\x1b[` });
		send({ content: `0m${credential.slice(8)}` }, "stop");
		return res.end("data: [DONE]\n\n");
	}
	if (mode === "list") {
		send({ content: list }, "stop");
		return res.end("data: [DONE]\n\n");
	}
	if (mode === "echo") {
		send({ content: credential.slice(0, 8) });
		send({ content: credential.slice(8) }, "stop");
		return res.end("data: [DONE]\n\n");
	}
	if (mode === "wait") {
		res.once("close", stopped.resolve);
		send({ content: "Waiting for Stop." });
		return;
	}
	if (["read", "hold", "invalid", "unsupported"].includes(mode) && !result) {
		const name =
			mode === "hold"
				? "hold"
				: mode === "unsupported"
					? "unknown"
					: "shippingDate";
		send({
			tool_calls: [
				{
					index: 0,
					id: "call",
					type: "function",
					function: { name, arguments: '{"order":' },
				},
			],
		});
		send(
			{
				tool_calls: [
					{
						index: 0,
						function: {
							arguments:
								mode === "invalid"
									? "}"
									: mode === "read"
										? "2.180e+2}"
										: "218}",
						},
					},
				],
			},
			"tool_calls",
		);
	} else {
		const answer =
			mode === "read"
				? `Ships on ${result.content}.`
				: mode === "fake" || mode === "hold"
					? "Done."
					: `${source} confirmed.`;
		send({
			content: answer.slice(0, 3),
			reasoning_content: "private reasoning",
		});
		send(
			{ content: answer.slice(3) },
			mode === "truncated" ? "length" : "stop",
		);
	}
	if (mode !== "interrupted") res.write("data: [DONE]\n\n");
	res.end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
const idle = "Ctrl+D to exit.";
const launch = (...args) => interactive(options, ...args);
function add(name, source = name, context = 8192, output = 512) {
	const remote = source === "hosted";
	return `${[
		"/model add",
		name,
		remote ? "openai" : "local",
		`${source}-id`,
		"--url",
		`${base}/${source}/v1`,
		`--context ${context} --output ${output}`,
		...(remote ? ["--key-env MOCK_MODEL_KEY"] : []),
	].join(" ")}\r`;
}
async function run(args, code = 0, pipe = "", command = "run") {
	const child = spawn(process.execPath, [bin, command, ...args], options);
	const done = once(child, "close");
	child.stdin.end(pipe);
	const [out, err, [status]] = await Promise.all([
		text(child.stdout),
		text(child.stderr),
		done,
	]);
	assert.doesNotMatch(out + err, /private/);
	assert.ok(!(out + err).includes("\x1b"));
	assert.equal(status, code, out + err);
	return out;
}

function latest(useHost = false) {
	const scope = {
		directory: join(project, ".theseus", "sessions"),
		project,
		host: useHost ? host : undefined,
	};
	const [last] = listSessions(scope);
	const session = openSession({ ...scope, id: last.id });
	try {
		return {
			last,
			history: session.history(),
			transcript: session.transcript(),
			pending: session.pendingSettings(),
			turn: session.lastTurn(),
		};
	} finally {
		session.close();
	}
}

try {
	const terminal = launch("--project", ".");
	await terminal.see(idle);
	await terminal.see("OpenRouter", "/model\r");
	terminal.send("\x1b");
	await terminal.see(idle);
	await terminal.see("The next request will use local.", add("local"));
	await terminal.see(idle);
	await terminal.see("local confirmed.", "Remember my phrase.\r");
	await terminal.see(idle);
	await terminal.see("The next request will use hosted.", add("hosted"));
	await terminal.see(idle);
	await terminal.see("hosted confirmed.", "Repeat it.\r");
	await terminal.see(idle);
	await terminal.see("> local (local-id)", "/model\r");
	await terminal.see("The next request will use local.", "\r");
	await terminal.see(idle);
	await terminal.leave();
	assert.equal(observed.length, 2);
	assert.deepEqual(
		observed[1].body.messages
			.filter((m) => m.role !== "system")
			.map((m) => m.content),
		["Remember my phrase.", "local confirmed.", "Repeat it."],
	);
	assert.equal(observed[0].body.max_tokens, 512);
	assert.equal(observed[1].body.max_completion_tokens, 512);
	assert.ok(!JSON.stringify(observed).includes("private"));
	assert.deepEqual(
		latest().history.map((m) => m.content),
		[
			"Remember my phrase.",
			"local confirmed.",
			"Repeat it.",
			"hosted confirmed.",
		],
	);
	assert.equal(latest().pending, undefined);
	assert.doesNotMatch(
		readFileSync(join(project, ".theseus", "models.json"), "utf8"),
		/private/,
	);

	assert.equal(
		await run(["--model", "hosted", "Explain."], 0, "Piped facts"),
		"hosted confirmed.\n",
	);
	assert.deepEqual(
		observed
			.at(-1)
			.body.messages.slice(-2)
			.map((m) => m.content),
		["Piped facts", "Explain."],
	);
	assert.equal(await run(["Use the default."]), "local confirmed.\n");
	assert.equal(
		await run([...usingHost, "When does order 218 ship?"]),
		"Order 218 ships on May 12.\n",
	);
	assert.equal(observed.length, 4);
	const settings = () =>
		readFileSync(join(project, ".theseus", "models.json"), "utf8");
	const saved = settings();
	const setup = launch();
	await setup.see(idle);
	await setup.see("Check the model name", add("local", "local", 256));
	await setup.see(idle);
	await setup.see(
		"API key",
		add("hosted").replace("MOCK_MODEL_KEY", "THESEUS_FIXTURE_MISSING_KEY"),
	);
	await setup.see(idle);
	await setup.see("doesn't list its models", add("direct", "chat-only"));
	await setup.see(idle);
	assert.equal(observed.length, 4);
	assert.equal(settings(), saved);
	await setup.see("chat-only confirmed.", "Test chat only.\r");
	await setup.see(idle);
	await setup.leave();
	assert.equal(JSON.parse(settings()).selected, "direct");
	assert.equal(
		await run(["Use the saved connection."]),
		"chat-only confirmed.\n",
	);
	for (const name of ["fresh", "restarted", "switched"]) {
		let chat = launch();
		await chat.see(idle);
		const previous = settings();
		await chat.see("doesn't list its models", add(name, "chat-only"));
		await chat.see(idle);
		mode = "unreachable";
		await chat.see("Couldn't reach the model.", "Check the setup.\r");
		await chat.see("Enter to continue.");
		assert.equal(settings(), previous);
		if (name === "restarted") {
			await chat.leave();
			chat = launch("resume", latest().last.id);
			await chat.see("Enter to continue.");
		}
		if (name === "switched") {
			await chat.see("The next request will use hosted.", "/model hosted\r");
			await chat.see("Enter to continue.");
		}
		mode = "text";
		await chat.see("chat-only confirmed.", "\r");
		await chat.see(idle);
		if (name === "switched") {
			await chat.see("hosted confirmed.", "Try the new model.\r");
			await chat.see(idle);
		}
		await chat.leave();
		assert.equal(
			JSON.parse(settings()).selected,
			name === "switched" ? "hosted" : name,
		);
		assert.equal(
			await run(["--model", name, "Test."]),
			"chat-only confirmed.\n",
		);
	}
	mode = "read";
	for (const name of ["local", "hosted"]) {
		const output = await run([
			...usingHost,
			"--model",
			name,
			"--format",
			"jsonl",
			"When does order 218 ship?",
		]);
		const events = output
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.deepEqual(
			events.filter((e) => e.type === "verified"),
			[{ type: "verified", outcome: "value" }],
		);
		assert.equal(events.at(-1).answer, "Ships on May 12.");
		const [proposal, returned] = observed.slice(-2);
		assert.equal(proposal.source, name);
		assert.equal(returned.source, name);
		assert.ok(
			proposal.body.tools.some((t) => t.function.name === "shippingDate"),
		);
		assert.equal(
			returned.body.messages.find((m) => m.role === "tool").content,
			"May 12",
		);
		assert.equal(latest(true).last.lastAnswer, events.at(-1).answer);
	}
	const controls = launch(...usingHost);
	await controls.see(idle);
	await controls.see("Shown  Hold an order", "/tools\r");
	await controls.see("hidden from the next request.", "\x1b[B\r");
	await controls.see(idle);
	await controls.leave();
	await run([...usingHost, "--model", "local", "When does order 218 ship?"]);
	assert.deepEqual(
		observed.at(-2).body.tools.map((tool) => tool.function.name),
		["shippingDate"],
	);
	const restore = launch(...usingHost);
	await restore.see(idle);
	await restore.see("Hidden  Hold an order", "/tools\r");
	await restore.see("available for the next request.", "\x1b[B\r");
	await restore.see(idle);
	await restore.leave();
	const switched = launch(...usingHost);
	await switched.see(idle);
	await switched.see("> local", "/model\r");
	await switched.see("The next request will use hosted.", "\x1b[B\r");
	await switched.see(idle);
	await switched.see("Ships on May 12.", "When does order 218 ship?\r");
	await switched.see(idle);
	assert.equal(observed.at(-1).source, "hosted");
	assert.equal(
		observed.at(-1).body.messages.find((m) => m.role === "tool").content,
		"May 12",
	);
	mode = "ansi";
	await switched.see(
		"The reply contained the connection's credential",
		"Try again.\r",
	);
	await switched.see("Enter to continue.");
	await switched.leave();
	assert.doesNotMatch(JSON.stringify(latest(true)), /private/);
	mode = "text";
	const recovered = launch(
		"resume",
		latest(true).last.id,
		...usingHost,
		"--model",
		"local",
	);
	await recovered.see("Enter to continue.");
	await recovered.see("hosted confirmed.", "\r");
	await recovered.see(idle);
	await recovered.see("local confirmed.", "Another question.\r");
	await recovered.see(idle);
	await recovered.leave();
	assert.equal(observed.at(-1).source, "local");
	assert.doesNotMatch(JSON.stringify(latest(true)), /private/);
	for (const format of ["text", "json", "jsonl"]) {
		mode = "ansi";
		await run(["--model", "hosted", "--format", format, "Respond."], 1);
		assert.doesNotMatch(JSON.stringify(latest()), /private/);
		assert.deepEqual(latest().history, []);
	}
	for (const bad of malformed) {
		mode = bad;
		const selected = bad === "partial-stream" ? "local" : "hosted";
		const before = observed.length;
		const events = await run(
			[
				...usingHost,
				"--model",
				selected,
				"--format",
				"jsonl",
				"When does order 218 ship?",
			],
			1,
		);
		assert.match(
			events,
			bad.startsWith("partial-")
				? /token limit.+output budget/
				: /invalid tool arguments/,
		);
		assert.doesNotMatch(events, /requested|verified/);
		assert.equal(observed.length, before + 1);
		const failed = latest(true);
		assert.equal(failed.turn.status, "running");
		assert.deepEqual(failed.history, []);
		mode = "read";
		const retry = launch(
			"resume",
			failed.last.id,
			...usingHost,
			"--model",
			selected === "local" ? "hosted" : "local",
		);
		await retry.see("Enter to continue.");
		await retry.see("Ships on May 12.", "\r");
		await retry.see(idle);
		await retry.leave();
		assert.equal(observed.at(-1).source, selected);
		assert.equal(latest(true).turn.status, "answered");
	}
	const hold = [
		...usingHost,
		"--model",
		"local",
		"--format",
		"jsonl",
		"Put order 218 on hold",
	];
	mode = "fake";
	const unresolved = await run(hold, 6);
	assert.ok(!unresolved.includes("Done."));
	assert.equal(
		latest(true).history.at(-1).content,
		JSON.parse(unresolved.trim().split("\n").at(-1)).message,
	);
	assert.match(latest(true).last.lastAnswer, /unconfirmed/);
	mode = "hold";
	await run(hold, 4);
	const hidden = latest(true);
	const withheld = launch(
		"resume",
		hidden.last.id,
		...usingHost,
		"--model",
		"hosted",
	);
	await withheld.see("Enter to continue.");
	await withheld.see("Shown  Hold an order", "/tools\r");
	await withheld.see("hidden from the next request.", "\x1b[B\r");
	await withheld.see("Enter to continue.");
	await withheld.see("Permission was denied.", "\r");
	await withheld.see(idle);
	await withheld.see("Hidden  Hold an order", "/tools\r");
	await withheld.see("available for the next request.", "\x1b[B\r");
	await withheld.see(idle);
	const hiddenScreen = await withheld.leave();
	assert.doesNotMatch(hiddenScreen, /Allow once/);
	assert.equal(observed.at(-1).source, "local");
	assert.deepEqual(
		observed.at(-1).body.tools.map((tool) => tool.function.name),
		["shippingDate"],
	);
	assert.deepEqual(latest(true).transcript.at(-1).changes, []);
	await run(hold, 4);
	const waiting = latest(true);
	assert.equal(waiting.turn.status, "waiting");
	assert.equal(waiting.pending.connection.model, "local-id");
	const holdLabel = {
		description: "Put the order on hold.",
		details: ["order 218"],
	};
	assert.deepEqual(waiting.transcript.at(-1).approval, holdLabel);
	assert.deepEqual(waiting.transcript.at(-1).changes, []);
	const swap = launch();
	await swap.see(idle);
	await swap.see("The next request will use local.", add("local", "moved"));
	await swap.see(idle);
	await swap.leave();
	const continued = launch(
		"resume",
		waiting.last.id,
		...usingHost,
		"--model",
		"hosted",
	);
	await continued.see("Enter to continue.");
	await continued.see("> Decline", "\r");
	await continued.see("Permission was denied.", "\r");
	await continued.see(idle);
	assert.equal(observed.at(-1).source, "local");
	assert.equal(observed.at(-1).body.model, "local-id");
	assert.match(
		observed.at(-1).body.messages.find((m) => m.role === "tool").content,
		/denied/i,
	);
	mode = "text";
	await continued.see("hosted confirmed.", "Next question.\r");
	await continued.see(idle);
	const screen = await continued.leave();
	assert.ok(!screen.includes("Done."));
	assert.equal(observed.at(-1).source, "hosted");
	assert.equal(
		observed.at(-1).body.messages.at(-2).content,
		"Permission was denied.",
	);
	assert.deepEqual(
		latest(true).history.map((m) => m.content),
		[
			"Put order 218 on hold",
			"Permission was denied.",
			"Next question.",
			"hosted confirmed.",
		],
	);
	assert.equal(latest(true).pending, undefined);

	mode = "hold";
	const yes = launch(...usingHost, "--model", "hosted");
	await yes.see(idle);
	await yes.see("> Decline", "Put order 218 on hold\r");
	await yes.see("Done.", "\x1b[B\r");
	await yes.see(idle);
	await yes.leave();
	assert.equal(latest(true).last.lastAnswer, "Done.");
	assert.deepEqual(latest(true).transcript.at(-1).changes, [holdLabel]);
	assert.deepEqual(
		JSON.parse(
			observed.at(-1).body.messages.find((m) => m.role === "tool").content,
		),
		{ kind: "effect" },
	);
	assert.equal(latest(true).transcript.at(-1).approval, undefined);
	for (const [failure, code, diagnostic] of [
		["unknown", 3, /model wasn't found/],
		["rejected", 3, /API key/],
		["invalid", 1, /invalid tool arguments/],
		["unsupported", 1, /tool support/],
		["truncated", 1, /token limit/],
		["interrupted", 1, /connection ended/],
		["echo", 1, /credential/],
	]) {
		mode = failure;
		const before = observed.length;
		const response = JSON.parse(
			await run(
				[
					...usingHost,
					"--format",
					"json",
					"--model",
					"hosted",
					"Try the model.",
				],
				code,
			),
		);
		assert.match(response.message, diagnostic);
		assert.equal(response.effects, 0);
		assert.equal(latest(true).last.lastAnswer, undefined);
		assert.deepEqual(latest(true).history, []);
		assert.equal(observed.length - before, failure === "rejected" ? 0 : 1);
	}
	mode = "hold";
	const authorized = launch(...usingHost, "--model", "hosted");
	await authorized.see(idle);
	await authorized.see("> Decline", "Put order 218 on hold\r");
	mode = "truncated";
	await authorized.see("reached its token limit", "\x1b[B\r");
	await authorized.see("Enter to continue.");
	const authorizedCount = observed.length;
	await authorized.see("Continue the unfinished request", "Replace it.\r");
	await authorized.leave();
	const interrupted = latest(true);
	assert.equal(interrupted.turn.status, "running");
	assert.deepEqual(interrupted.transcript.at(-1).changes, [holdLabel]);
	mode = "hold";
	const finish = launch(
		"resume",
		interrupted.last.id,
		...usingHost,
		"--model",
		"local",
	);
	await finish.see("Enter to continue.");
	await finish.see("Done.", "\r");
	await finish.see(idle);
	await finish.leave();
	assert.equal(observed.length, authorizedCount + 1);
	assert.equal(observed.at(-1).source, "hosted");
	assert.equal(
		observed.at(-1).body.messages.filter((m) => m.role === "tool").length,
		1,
	);
	assert.deepEqual(latest(true).transcript.at(-1).changes, [holdLabel]);
	const cancel = launch("--model", "hosted");
	await cancel.see(idle);
	const trusted = settings();
	mode = "checking";
	await cancel.see(
		"Ctrl+C to stop.",
		add("hosted").replace("hosted-id", "replacement"),
	);
	await checking.promise;
	await cancel.see(idle, "\x03");
	await disconnected.promise;
	assert.equal(settings(), trusted);
	mode = "wait";
	await cancel.see("Waiting for Stop", "Stop test.\r");
	await cancel.see("Stopped.", "\x03");
	await stopped.promise;
	await cancel.see(idle);
	await cancel.leave();
	assert.equal(latest().turn.status, "cancelled");
	assert.deepEqual(latest().history, []);
	assert.equal(latest().pending, undefined);
	assert.equal(settings(), trusted);
	mode = "text";
	assert.equal(
		await run(["--model", "hosted", "Follow up."]),
		"hosted confirmed.\n",
	);
	assert.equal(observed.at(-1).body.model, "hosted-id");
	const small = launch("--model", "hosted");
	await small.see(idle);
	mode = "list";
	await small.see("099 0123456789ab", "Remember my list.\r");
	await small.see(idle);
	const available = observed.at(-1).body.tools;
	assert.ok(available.length);
	mode = "text";
	await small.see(
		"The next request will use tiny.",
		add("tiny", "local", 128, 32),
	);
	await small.see(idle);
	const start = observed.length;
	await small.see("The request exceeds the context window", "Recall it.\r");
	await small.see(idle);
	assert.equal(observed.length, start);
	small.send("\x03");
	for (const index of available.keys()) {
		await small.see("Choose a tool to show or hide", "/tools\r");
		await small.see(idle, `${"\x1b[B".repeat(index)}\r`);
	}
	await small.see("local confirmed.", "Recall it.\r");
	await small.see(idle);
	const sent = observed.length;
	await small.see(
		"The request exceeds the context window",
		`\x1b[200~${"a".repeat(360)}\x1b[201~\r`,
	);
	await small.see("a".repeat(64));
	await small.see(idle);
	assert.equal(observed.length, sent);
	small.send("\x03");
	await small.see(
		"The request exceeds the context window",
		`\x1b[200~${"b".repeat(296)}\x1b[201~\r`,
	);
	await small.see("b".repeat(64));
	await small.see(idle);
	assert.equal(observed.length, sent);
	small.send("\x03");
	await small.see("local confirmed.", "Shorter.\r");
	await small.see(idle);
	await small.leave();
	assert.ok(observed.length > start + 1);
	for (const { body } of observed.slice(start)) {
		assert.equal(body.max_tokens, 32);
		assert.equal(body.tools, undefined);
		assert.ok(
			body.messages.reduce(
				(sum, m) => sum + 8 + Math.ceil(m.content.length / 4),
				0,
			) <= 96,
		);
	}
	assert.equal(observed[sent - 1].body.messages.at(-1).content, "Recall it.");
	assert.equal(observed.at(-1).body.messages.at(-1).content, "Shorter.");
	assert.equal(latest().transcript.length, 3);
	assert.equal(latest().history[1].content, list);
	const before = observed.length;
	const huge = await run(
		["--model", "tiny", "--format", "json", "Read this."],
		1,
		"read this line".repeat(800),
	);
	assert.match(JSON.parse(huge).message, /context window/);
	assert.doesNotMatch(huge, /read this line/);
	await run(["--model", "tiny", "Do this."], 1, credential);
	assert.equal(observed.length, before);
	const caps = launch("--model", "tiny");
	await caps.see(idle);
	mode = "truncated";
	await caps.see("reached its token limit", "Explain.\r");
	await caps.see("Enter to continue.");
	await caps.see(
		"The next request will use tiny.",
		add("tiny", "local", 128, 64),
	);
	await caps.see("Enter to continue.");
	mode = "text";
	await caps.see("local confirmed.", "\r");
	await caps.see(idle);
	assert.deepEqual(
		observed.slice(-2).map(({ body }) => body.max_tokens),
		[32, 64],
	);
	assert.equal(observed.at(-1).body.messages.at(-1).content, "Explain.");
	mode = "truncated";
	await caps.see("reached its token limit", "Longer explanation.\r");
	await caps.see("Enter to continue.");
	mode = "text";
	await caps.see("local confirmed.", "One line.\r");
	await caps.see(idle);
	await caps.leave();
	assert.deepEqual(
		latest().history.map((m) => m.content),
		["Explain.", "local confirmed.", "One line.", "local confirmed."],
	);
	assert.equal(observed.at(-1).body.messages.at(-1).content, "One line.");
	const connection = {
		name: "answers",
		model: "hosted-id",
		provider: "openai",
		api: "responses",
		reasoningEffort: "medium",
		store: false,
		url: `${base}/hosted/v1`,
		keyEnv: "MOCK_MODEL_KEY",
		contextTokens: 8192,
		outputTokens: 512,
	};
	const config = JSON.parse(settings());
	config.profiles.push(connection);
	const saveConfig = () =>
		writeFileSync(
			join(project, ".theseus", "models.json"),
			JSON.stringify(config),
		);
	saveConfig();
	const direct = [
		...usingHost,
		"--model",
		connection.name,
		"--format",
		"jsonl",
	];
	const inspect = () => run(["--last"], 0, "", "inspect");
	const firstRequest = observed.length;
	mode = "text";
	assert.equal(
		await run(["--model", connection.name, "Confirm."]),
		"Connected.\n",
	);
	mode = "read";
	const lookup = await run([...direct, "When does order 218 ship?"]);
	assert.match(lookup, /"outcome":"value"/);
	assert.match(lookup, /Ships on May 12/);
	assert.doesNotMatch(lookup, /sealed-context/);
	assert.equal(observed.length, firstRequest + 3);
	const report = await inspect();
	assert.match(report, /44 tokens/);
	assert.match(report, /10 reasoning/);
	assert.doesNotMatch(report, /sealed-context/);
	assert.ok(observed.at(-2).body.tools.some((t) => t.name === "shippingDate"));
	assert.equal(
		observed
			.at(-1)
			.body.input.find((item) => item.type === "function_call_output").output,
		"May 12",
	);
	mode = "hold";
	await run([...direct, "Put order 218 on hold"], 4);
	const paused = latest(true);
	assert.deepEqual(paused.pending.connection, connection);
	connection.reasoningEffort = "high";
	connection.store = true;
	saveConfig();
	const session = launch(
		"resume",
		paused.last.id,
		...usingHost,
		"--model",
		"direct",
	);
	await session.see("Enter to continue.");
	await session.see("> Decline", "\r");
	await session.see("Done.", "\x1b[B\r");
	await session.see(idle);
	assert.equal(observed.length, firstRequest + 5);
	for (const { path, body } of observed.slice(firstRequest)) {
		assert.equal(path, "/hosted/v1/responses");
		assert.equal(body.model, "hosted-id");
		assert.deepEqual(body.reasoning, { effort: "medium" });
		assert.equal(body.store, false);
		assert.equal(body.stream, true);
		assert.equal(body.max_output_tokens, 512);
	}
	for (const { body } of [observed.at(-3), observed.at(-1)]) {
		assert.deepEqual(
			body.input.filter((item) => item.type).map((item) => item.type),
			["reasoning", "function_call", "function_call_output"],
		);
		assert.equal(
			body.input.find((item) => item.type === "reasoning").encrypted_content,
			"sealed-context",
		);
		assert.equal(
			body.input.find((item) => item.type === "function_call_output").call_id,
			"call_first",
		);
	}
	assert.equal(
		observed
			.at(-1)
			.body.input.find((item) => item.type === "function_call_output").output,
		'{"kind":"effect"}',
	);
	mode = "text";
	await session.see("chat-only confirmed.", "Check again.\r");
	await session.see(idle);
	assert.doesNotMatch(await session.leave(), /sealed-context|private/);
	assert.deepEqual(latest(true).transcript.at(-2).changes, [holdLabel]);
	assert.equal(observed.at(-1).path, "/chat-only/v1/chat/completions");
	assert.equal(observed.at(-1).body.model, "chat-only-id");
	assert.doesNotMatch(
		JSON.stringify(observed.at(-1).body),
		/"reasoning"|"store"|sealed-context|max_output_tokens/,
	);
	assert.match(await inspect(), /Tokens unknown/);
	mode = "bad-settings";
	for (const name of ["answers", "direct"]) {
		const count = observed.length;
		const reply = await run(["--model", name, "--format", "json", "Check."], 1);
		assert.match(JSON.parse(reply).message, /supported settings/);
		assert.equal(observed.length, count + 1);
	}
	assert.doesNotMatch(JSON.stringify(observed), /private|MOCK_MODEL_KEY/);
	console.log(
		"Local and hosted model fixtures, switching, tool results and Stop passed.",
	);
} finally {
	server.closeAllConnections();
	server.close();
	rmSync(project, { recursive: true, force: true });
}
