import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import { listSessions, openSession } from "@acuo/theseus/sessions";
import { interactive } from "./terminal-client.mjs";

const project = mkdtempSync(join(tmpdir(), "compaction workspace "));
const host = realpathSync("orders.mjs");
const options = {
	cwd: project,
	env: { ...process.env, HOME: project, USERPROFILE: project, NO_COLOR: "1" },
	timeout: 20000,
};
const launch = (...args) => interactive(options, ...args);
const idle = "Ctrl+D to exit.";
const success = "Earlier messages summarized.";
const opening = "Check Iris in the June shipment.";
const manifest = `${opening} ${"Earlier order numbers. ".repeat(20)}No changes.`;
const correction = "Use Moss instead of Iris, read-only. Never email.";
const detail = "Moss ships on June 18 with Scot.";
const month = "Which month?";
const follow = "Which order? What constraints apply?";
const answer = "Moss, June 18. Read only. Never email.";
const long = `${"Earlier shipping details. ".repeat(90)}End of notes.`;
const summary = "private summary of the June shipment";
const brief = "The June shipment is with Scot. Use the corrected order.";
const read = "When does order 218 ship?";
const hold = "Hold order 218.";
const requests = [];
const summaries = [];
let started = Promise.withResolvers();
let disconnected = Promise.withResolvers();
let mode = "ready";

const server = createServer(async (req, res) => {
	if (req.method === "GET")
		return res.end(JSON.stringify({ data: [{ id: "sample" }] }));
	const body = JSON.parse(await text(req));
	const last = body.messages.at(-1);
	const prompt = last.content;
	const compact = prompt.startsWith("Summarize facts");
	(compact ? summaries : requests).push(body);
	function reply(fields, finish_reason = "stop") {
		const message = {
			role: "assistant",
			reasoning_content: "private reasoning",
			...fields,
		};
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({ choices: [{ index: 0, message, finish_reason }] }),
		);
	}
	function call(name) {
		reply(
			{
				tool_calls: [
					{
						id: "call",
						type: "function",
						function: { name, arguments: '{"order":218}' },
					},
				],
			},
			"tool_calls",
		);
	}
	if (compact) {
		if (mode === "wait") {
			res.once("close", disconnected.resolve);
			started.resolve();
			return;
		}
		if (mode === "tool") return call("hold");
		if (mode === "truncated")
			return reply({ content: "private draft" }, "length");
		return reply({ content: mode === "brief" ? brief : summary });
	}
	const tool = body.messages.findLast((item) => item.role === "tool");
	if (tool) {
		if (tool.content === "May 12")
			return reply({ content: `${long} Ships on May 12.` });
		return reply({
			content: /denied/i.test(tool.content)
				? "Permission was denied."
				: "Done.",
		});
	}
	if (prompt === read) return call("shippingDate");
	if (prompt === hold) return call("hold");
	if (prompt === opening || prompt === manifest)
		return reply({ content: long });
	if (prompt === correction) return reply({ content: detail });
	if (prompt === month) return reply({ content: "June." });
	if (prompt === follow) {
		const context = body.messages.map((item) => item.content);
		const preserved =
			context.includes(mode === "brief" ? month : opening) &&
			context.includes(correction) &&
			context.includes(detail) &&
			context.some((value) =>
				value.includes(mode === "brief" ? brief : summary),
			) &&
			!context.includes(long);
		return reply({ content: preserved ? answer : "Missing shipping details." });
	}
	reply({ content: "Ready to continue." });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}/v1`;
function add(name, window, output) {
	return `${[
		"/model add",
		name,
		"local sample --url",
		url,
		"--context",
		window,
		"--output",
		output,
	].join(" ")}\r`;
}
function inputSize({ messages }) {
	return messages.reduce(
		(sum, item) => sum + 8 + Math.ceil(item.content.length / 4),
		0,
	);
}
function saved(orders = false) {
	const scope = {
		project,
		directory: join(project, ".theseus", "sessions"),
		host: orders ? host : undefined,
	};
	const [last] = listSessions(scope);
	const session = openSession({ ...scope, id: last.id });
	try {
		return {
			id: session.id,
			history: session.history().map((item) => item.content),
			model: session.modelHistory().map((item) => item.content),
			transcript: session.transcript(),
		};
	} finally {
		session.close();
	}
}
function outcomes() {
	const directory = join(project, ".theseus", "orders");
	const [file] = readdirSync(directory);
	const db = new DatabaseSync(join(directory, file), { readOnly: true });
	try {
		return db
			.prepare("SELECT result FROM receipts ORDER BY rowid")
			.all()
			.map(({ result }) => JSON.parse(result).outcome);
	} finally {
		db.close();
	}
}

try {
	const setup = launch("--project", ".");
	await setup.see(idle);
	await setup.see("/compact  Summarize", "/help\r");
	await setup.see(idle, "\x1b");
	await setup.see("Nothing to compact yet.", "/compact\r");
	await setup.see(idle);
	await setup.see("The next request will use wide.", add("wide", 8192, 768));
	await setup.see(idle);
	await setup.leave();
	for (const [name, output, automatic, intervening] of [
		["wide", 768, false],
		["small", 96, true],
		["manual", 256, false],
		["automatic", 256, true],
		["recent", 256, false, true],
		["recent-auto", 256, true, true],
	]) {
		mode = intervening ? "brief" : "ready";
		const firstPrompt = intervening ? manifest : opening;
		const recent = [
			correction,
			detail,
			...(intervening ? [month, "June."] : []),
		];
		const shell = launch("--model", "wide");
		await shell.see(idle);
		await shell.see("End of notes.", `\x1b[200~${firstPrompt}\x1b[201~\r`);
		await shell.see(idle);
		await shell.see(detail, `${correction}\r`);
		await shell.see(idle);
		if (intervening) {
			await shell.see("June.", `${month}\r`);
			await shell.see(idle);
		}
		const count = summaries.length;
		const window = name === "wide" ? 8192 : 512;
		if (name !== "wide") {
			await shell.see(
				`The next request will use ${name}.`,
				add(name, window, output),
			);
			await shell.see(idle);
			for (const index of (requests.at(-1).tools ?? []).keys()) {
				await shell.see("Choose a tool to show or hide", "/tools\r");
				await shell.see(idle, `${"\x1b[B".repeat(index)}\r`);
			}
		}
		if (automatic) {
			await shell.see(success, `${follow}\r`);
			await shell.see(answer);
			assert.deepEqual(
				requests
					.at(-1)
					.messages.slice(-recent.length - 1)
					.map((item) => item.content),
				[...recent, follow],
			);
		} else {
			await shell.see(success, "/compact\r");
		}
		await shell.see(idle);
		await shell.leave();
		assert.ok(summaries.length > count);
		const calls = summaries.slice(count);
		if (automatic) calls.push(requests.at(-1));
		for (const call of calls) {
			assert.equal(call.max_tokens, output);
			assert.ok(inputSize(call) + output <= window);
		}
		if (intervening && automatic) assert.equal(inputSize(requests.at(-1)), 244);
		const first = saved();
		assert.deepEqual(first.history, [
			firstPrompt,
			long,
			...recent,
			...(automatic ? [follow, answer] : []),
		]);
		assert.ok(
			first.model.some((content) =>
				content.includes(intervening ? brief : summary),
			),
		);
		assert.deepEqual(first.model.slice(-recent.length - (automatic ? 2 : 0)), [
			...recent,
			...(automatic ? [follow, answer] : []),
		]);
		assert.ok(!first.model.includes(long));
		const resumed = launch(
			"resume",
			first.id,
			"--model",
			intervening ? name : "wide",
		);
		await resumed.see("End of notes.");
		await resumed.see(idle);
		const beforeResume = summaries.length;
		await resumed.see(answer, `${follow}\r`);
		await resumed.see(idle);
		await resumed.leave();
		const received = requests.at(-1).messages.map((item) => item.content);
		const start = received.indexOf(correction);
		assert.deepEqual(received.slice(start, start + recent.length), recent);
		assert.equal(received.at(-1), follow);
		if (intervening && !automatic) {
			assert.equal(summaries.length, beforeResume);
			assert.equal(inputSize(requests.at(-1)), 244);
			assert.equal(requests.at(-1).max_tokens, output);
			assert.deepEqual(received, [...first.model, follow]);
		}
		assert.deepEqual(saved().history, [...first.history, follow, answer]);
	}

	mode = "ready";
	const interrupted = launch("--model", "wide");
	await interrupted.see(idle);
	await interrupted.see("End of notes.", `${opening}\r`);
	await interrupted.see(idle);
	mode = "wait";
	interrupted.send("/compact\r");
	await started.promise;
	await interrupted.see("Compaction stopped.", "\x03");
	await disconnected.promise;
	await interrupted.see(idle);
	for (mode of ["truncated", "tool"]) {
		await interrupted.see("Couldn't compact", "/compact\r");
		await interrupted.see(idle);
	}
	started = Promise.withResolvers();
	disconnected = Promise.withResolvers();
	mode = "wait";
	interrupted.send("/compact\r");
	await started.promise;
	await interrupted.see("Ready to continue.", "Continue.\r");
	await disconnected.promise;
	mode = "ready";
	await interrupted.see(idle);
	await interrupted.leave();
	assert.equal(requests.at(-1).messages.at(-2).content, long);
	assert.deepEqual(saved().history, saved().model);
	assert.deepEqual(saved().history, [
		opening,
		long,
		"Continue.",
		"Ready to continue.",
	]);

	const orders = ["--host", host, "--model", "wide"];
	const pending = launch(...orders);
	await pending.see(idle);
	await pending.see("Ships on May 12.", `${read}\r`);
	await pending.see(idle);
	await pending.see("> Decline", `${hold}\r`);
	await pending.see("> Decline", "/compact\r");
	await pending.see(success, "\x1b");
	await pending.see("Enter to continue.");
	await pending.leave();
	const paused = saved(true);
	assert.ok(paused.transcript.at(-1).approval);
	assert.doesNotMatch(JSON.stringify(summaries.at(-1)), /Hold order/);
	assert.deepEqual(outcomes(), [{ kind: "value", value: "May 12" }]);
	const resume = launch("resume", paused.id, ...orders);
	await resume.see("Enter to continue.");
	await resume.see("> Decline", "\r");
	await resume.see("Permission was denied.", "\r");
	await resume.see(idle);
	assert.equal(
		requests.filter(({ messages }) => messages.at(-1).content === hold).length,
		1,
	);
	await resume.see("> Decline", `${hold}\r`);
	await resume.see("Done.", "\x1b[B\r");
	await resume.see(idle);
	await resume.see("End of notes.", `${opening}\r`);
	await resume.see(idle);
	await resume.see(success, "/compact\r");
	await resume.see(idle);
	await resume.leave();
	const before = outcomes();
	const after = launch("resume", paused.id, "--host", host, "--model", "small");
	await after.see(idle);
	await after.see(success, "Continue.\r");
	await after.see("Ready to continue.");
	await after.see(idle);
	await after.leave();
	assert.deepEqual(outcomes(), before);
	assert.equal(
		requests.filter(({ messages }) => messages.at(-1).content === hold).length,
		2,
	);
	assert.deepEqual(outcomes(), [
		{ kind: "value", value: "May 12" },
		{ kind: "denied", reason: "Permission denied" },
		{ kind: "effect", receipt: { order: 218, hold: 1 } },
	]);
	const log = saved(true);
	assert.equal(log.history[3], "Permission was denied.");
	assert.deepEqual(log.transcript[1].changes, []);
	assert.equal(log.transcript[2].changes.length, 1);
	assert.doesNotMatch(JSON.stringify(log.transcript), /private/);
	for (const body of summaries) {
		assert.equal(body.tools, undefined);
		assert.equal(body.tool_choice, undefined);
		assert.doesNotMatch(
			JSON.stringify(body),
			/receipt|runId|private reasoning/,
		);
	}
} finally {
	server.closeAllConnections();
	server.close();
	rmSync(project, { recursive: true, force: true });
}
