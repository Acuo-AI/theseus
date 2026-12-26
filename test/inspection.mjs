import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";

import { interactive } from "./terminal-client.mjs";
import { listSessions } from "@acuo/theseus/sessions";

const root = mkdtempSync(join(tmpdir(), "inspection exercise "));
const executable = resolve("node_modules/@acuo/theseus/.build/cli.js");
const host = resolve("pipeline-host.mjs");
const service = join(root, "orders.jsonl");
const canary = "private-service-phrase";
const options = {
	cwd: root,
	timeout: 20000,
	env: {
		...process.env,
		HOME: root,
		USERPROFILE: root,
		NO_COLOR: "1",
		TEST_LEDGER: service,
		TEST_ACCESS: "denied",
		INSPECTION_FIXTURE: canary,
	},
};
const forbidden = /hidden-|private-|sessionId|runId|checkpoint|\.sqlite|\.mjs/;
const last = ["inspect", "--last"];

async function command(args, expected = 0, input = "") {
	const worker = spawn(process.execPath, [executable, ...args], options);
	const done = once(worker, "close");
	const stdout = text(worker.stdout);
	const stderr = text(worker.stderr);
	worker.stdin.end(input);
	const [status] = await done;
	assert.equal(status, expected, await stderr);
	if (args[0] === "inspect") {
		assert.equal(await stderr, "");
		assert.doesNotMatch(await stdout, forbidden);
		assert.ok(!(await stdout).includes("\x1b"));
	}
	return (await stdout).trim();
}

async function askHost() {
	await command(["run", "--host", host, "hold"], 5);
	const log = readFileSync(service, "utf8");
	const events = log
		.trim()
		.split("\n")
		.map((item) => JSON.parse(item));
	assert.equal(events.filter((event) => event.type === "model").length, 2);
	assert.equal(events.at(-1).attempts, 0);
	assert.equal(events.at(-1).changes, 0);
	const declined = await command(last);
	assert.match(declined, /Permission was denied/);
	assert.match(declined, /2 model requests/);
	assert.match(declined, /0 attempts {2}0 reads {2}0 verified writes/);
	assert.equal(await command(last), declined);
	assert.equal(readFileSync(service, "utf8"), log);
	await command(["run", "--host", host, canary]);
	const direct = await command(last);
	assert.match(direct, /1 model request/);
	assert.doesNotMatch(direct, /Last tool reply/);
	await command(["run", "--host", host, "fail"], 1);
	assert.match(await command(last), /Conversation {2}failed/);
}

async function checkEvidence() {
	const target = resolve("inspection-host.mjs");
	const log = () =>
		readFileSync(service, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	const expected = [
		{ name: "select", time: 7 },
		{ name: "read", time: 18 },
		{ name: "verify", time: 20 },
		{ name: "answer", time: 27 },
		{ name: "correct", time: 32 },
	];
	assert.equal(await command(["run", "--host", target, "departure"]), "08:45");
	const answer = await command(last);
	assert.deepEqual(log().slice(-5), expected);
	assert.match(answer, /revised answer matched the same evidence/);
	assert.match(answer, /2 model requests/);
	assert.match(answer, /Correction {2}answer {2}5 ms/);
	assert.match(answer, /Last tool reply 18 ms/);
	assert.match(answer, /Results accepted 20 ms/);
	assert.match(answer, /After the last reply 14 ms/);
	assert.match(answer, /Total 32 ms/);
	assert.match(
		answer,
		/Model wait 14 ms {2}Tool wait 11 ms {2}Verification 2 ms {2}Host time 5 ms/,
	);
	await command(["run", "--host", target, "unsupported"], 6);
	const unresolved = await command(last);
	assert.deepEqual(log().slice(-5), expected);
	assert.match(unresolved, /result is still unconfirmed/);
	assert.match(unresolved, /Correction {2}failed/);
	assert.match(unresolved, /0 verified writes/);
}

async function inspectChat() {
	const terminal = [
		"process.stdin.isTTY=true",
		"process.stdout.isTTY=true",
		"process.stdout.rows=80",
		"process.stdout.columns=160",
		"process.stdin.setRawMode=value=>process.stdin.isRaw=value",
	].join(";");
	const worker = spawn(
		process.execPath,
		[
			"--import",
			`data:text/javascript,${encodeURIComponent(terminal)}`,
			executable,
			"--host",
			resolve("orders.mjs"),
		],
		options,
	);
	const done = once(worker, "close");
	const errors = text(worker.stderr);
	let screen = "";
	worker.stdout.setEncoding("utf8").on("data", (value) => {
		screen += stripVTControlCharacters(value);
	});
	async function until(value, keys) {
		if (keys) worker.stdin.write(keys);
		while (!screen.includes(value)) {
			assert.ok(worker.exitCode === null && worker.signalCode === null, screen);
			await delay(10);
		}
		const at = screen.indexOf(value) + value.length;
		const result = screen.slice(0, at);
		screen = screen.slice(at);
		return result;
	}
	const idle = "Ctrl+D to exit.";
	try {
		await until(idle);
		const answer = await until(idle, "When does order 218 ship?\r");
		assert.match(answer, /Order 218 ships on May 12/);
		assert.doesNotMatch(answer, /model request|Last tool reply|Tokens unknown/);
		const summary = await command(last);
		assert.match(summary, /2 model requests/);
		assert.match(summary, /1 tool call {2}1 attempt {2}1 read/);
		const viewed = await until("Esc to go back.", "/inspect\r");
		for (const row of summary.split("\n")) assert.ok(viewed.includes(row), row);
		await until(idle, "\r");
		const usage = await until("Esc to go back.", "/usage\r");
		assert.match(usage, /2 model requests/);
		assert.match(usage, /Cost unknown/);
		assert.equal(await command(last), summary);
	} finally {
		worker.stdin.end("\x04");
		assert.equal((await done)[0], 0, await errors);
	}
}

async function recover() {
	const previous = await command(last);
	for (const mode of ["saved", "lookup", "missing"]) {
		const folder = join(root, ".theseus", "notebook");
		const prior = new Set(mode === "saved" ? [] : readdirSync(folder));
		await command(["demo", "--recovery", mode], 6, "yes\nyes\n");
		const path = readdirSync(folder).find(
			(name) => name.endsWith(".sqlite") && !prior.has(name),
		);
		const inspect = [...last, "notebook"];
		const before = await command(inspect);
		assert.match(before, /^A requested result is still unconfirmed\./);
		assert.doesNotMatch(before, /First useful answer|Stable answer/);
		assert.match(before, /2 attempts {2}0 reads {2}1 verified write/);
		assert.match(before, /reply missing/);
		await command(["resume", "notebook"], 0, mode === "saved" ? "" : "yes\n");
		const after = await command(inspect);
		assert.match(
			after,
			/^Answered\.[\s\S]*First useful answer[\s\S]*Stable answer/,
		);
		assert.match(after, /2 attempts/);
		assert.match(after, /2 lines {2}0 repeated writes/);
		assert.match(after, /first failure, reply missing/);
		if (mode === "missing") {
			assert.match(after, /you confirmed it happened/);
			assert.match(after, /1 verified write/);
		} else assert.match(after, /2 verified writes/);
		assert.equal(await command(inspect), after);
		assert.equal(await command(last), previous);
		const db = new DatabaseSync(join(folder, path), { readOnly: true });
		try {
			assert.equal(db.prepare("SELECT COUNT(*) AS n FROM attempts").get().n, 2);
			assert.equal(
				db.prepare("SELECT COUNT(*) AS n FROM receipts").get().n,
				mode === "missing" ? 1 : 2,
			);
			assert.deepEqual(
				db
					.prepare("SELECT text FROM lines ORDER BY position")
					.all()
					.map((item) => item.text),
				["Iris", "Moss"],
			);
		} finally {
			db.close();
		}
	}
}

async function checkSteering() {
	const target = resolve("steering-host.mjs");
	const worker = interactive(options, "--host", target);
	const guide = "Write a 200-word hiking guide for beginners.\r";
	const change = "For experienced hikers instead.\r";
	const answer = "Follow the seven-mile ridge trail.";
	const idle = "Ctrl+D to exit.";
	await worker.see(idle);
	await worker.see("Reading the map.", guide);
	await worker.see(answer, change);
	await worker.see(idle);
	const corrected = await command(last);
	assert.match(corrected, /1 user correction/);
	assert.match(corrected, /2 model requests/);
	assert.match(corrected, /Conversation {2}interrupted/);
	assert.match(corrected, /Correction {2}answer/);
	await worker.see("1 user correction", "/inspect\r");
	await worker.see(idle, "\x1b");
	await worker.see("Reading the map.", guide);
	await worker.see("Waiting  Family guide", "/queue Family guide\r");
	await worker.see(answer, change);
	await worker.see("Take the lakeside trail.");
	await worker.see(idle);
	const queued = await command(last);
	assert.match(queued, /Sent from the queue/);
	assert.match(queued, /1 model request/);
	async function totals(shell) {
		await shell.see("5 model requests", "/usage\r");
		await shell.see("1 queued request");
		await shell.see("2 user corrections");
		await shell.see(idle, "\x1b");
		assert.equal(await command(last), queued);
		await shell.leave();
	}
	await totals(worker);
	const [conversation] = listSessions({
		project: root,
		directory: join(root, ".theseus", "sessions"),
		host: target,
	});
	const restored = interactive(
		options,
		"resume",
		conversation.id,
		"--host",
		target,
	);
	await restored.see(idle);
	await totals(restored);
}

async function checkSummaries(requests) {
	const idle = "Ctrl+D to exit.";
	for (const automatic of [false, true]) {
		const start = requests.length;
		const worker = interactive(options, "--model", "hosted");
		await worker.see(idle);
		await worker.see("End of notes.", "History please.\r");
		await worker.see(idle);
		const prior = await command(last);
		assert.match(prior, /14 tokens/);
		if (automatic) {
			await worker.see("The next request will use small.", "/model small\r");
			await worker.see(idle);
			for (const index of requests[start].tools.keys()) {
				await worker.see("Choose a tool to show or hide", "/tools\r");
				await worker.see(idle, `${"\x1b[B".repeat(index)}\r`);
			}
			await worker.see("Earlier messages summarized.", "Continue.\r");
			await worker.see("Confirmed");
		} else {
			await worker.see("Earlier messages summarized.", "/compact\r");
		}
		await worker.see(idle);
		const report = await command(last);
		const turns = requests.slice(start);
		const summaries = turns.filter((item) => item.summary);
		assert.ok(summaries.length > 0);
		assert.equal(turns.length, summaries.length + (automatic ? 2 : 1));
		if (automatic) {
			assert.match(report, /Summary {2}completed/);
			assert.match(report, /Conversation {2}answer/);
			assert.ok(report.includes(`${(turns.length - 1) * 14} tokens`));
		} else assert.equal(report, prior);
		await worker.see(`${turns.length} model requests`, "/usage\r");
		await worker.see(`${summaries.length} summary request`);
		await worker.see(`${turns.length * 14} tokens`);
		await worker.see(`Cost ${Number((turns.length * 0.03).toFixed(2))}`);
		await worker.see(idle, "\x1b");
		assert.equal(requests.length, start + turns.length);
		assert.equal(await command(last), report);
		if (!automatic) {
			await worker.see("usage limit", "Try again.\r");
			await worker.see("Enter to continue.");
			await worker.see(`${turns.length + 1} model requests`, "/usage\r");
			await worker.see(`${turns.length * 14 + 17} tokens`);
			await worker.see(
				`input (partial, ${turns.length} of ${turns.length + 1}`,
			);
			await worker.see(
				`Cost ${Number((turns.length * 0.03 + 0.08).toFixed(2))}`,
			);
			await worker.see("Enter to continue.", "\x1b");
			assert.equal(requests.length, start + turns.length + 1);
		}
		await worker.leave();
	}
}

async function checkConnectedHost() {
	const requests = [];
	const server = createServer(async (req, res) => {
		const { messages, tools } = JSON.parse(await text(req));
		const input = messages.find((item) => item.role === "user").content;
		const correction = messages.some(
			(item) => item.content === "Check the evidence.",
		);
		const read = messages.at(-1).role === "tool";
		const greeting = input.startsWith("Greet me");
		const retry = greeting
			? input !== "Greet me." && requests.length === 0
			: correction && input === "Retry." && requests.length === 2;
		const missing =
			(correction && input === "Missing usage.") ||
			input === "Greet me after a retry without usage.";
		const usage = retry
			? { total_tokens: 4, cost: 0.02 }
			: missing
				? undefined
				: { total_tokens: 10, cost: 0.05 };
		const status = retry ? 429 : 200;
		requests.push({ input, status, correction, usage });
		res.writeHead(status, { "Content-Type": "application/json" });
		if (retry) {
			res.end(JSON.stringify({ error: { message: canary }, usage }));
			return;
		}
		const answer = greeting ? "Hello friend." : correction ? "08:45" : "09:45";
		const message =
			read || greeting
				? { content: answer }
				: {
						tool_calls: [
							{
								id: canary,
								type: "function",
								function: { name: tools[0].function.name, arguments: "{}" },
							},
						],
					};
		res.end(
			JSON.stringify({
				choices: [
					{ message, finish_reason: read || greeting ? "stop" : "tool_calls" },
				],
				usage,
			}),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const local = {
			name: "local",
			model: "local",
			provider: "local",
			url: `http://127.0.0.1:${server.address().port}/v1`,
			contextTokens: 8192,
			outputTokens: 1024,
		};
		writeFileSync(
			join(root, ".theseus", "models.json"),
			JSON.stringify({ selected: local.name, profiles: [local] }),
		);
		const target = resolve("inspection-host.mjs");
		const idle = "Ctrl+D to exit.";
		async function ask(input, calls, tokens, cost, greeting = false) {
			requests.length = 0;
			const env = {
				...options.env,
				TEST_INSPECTION_RETRY: greeting ? "1" : "0",
			};
			const chat = interactive(
				{ ...options, env },
				"--host",
				target,
				"--model",
				"local",
			);
			await chat.see(idle);
			await chat.see(greeting ? "Hello friend." : "08:45", `${input}\r`);
			await chat.see(idle);
			const report = await command(last);
			await chat.see("Esc to go back.", "/usage\r");
			await chat.see(idle, "\x1b");
			const usage = stripVTControlCharacters(await chat.leave());
			assert.equal(requests.length, calls);
			assert.ok(requests.every((entry) => entry.input === input));
			const supplied = requests.filter((entry) => entry.usage).length;
			const partial =
				supplied < calls
					? ` (partial, ${supplied} of ${calls} recorded requests)`
					: "";
			for (const line of [
				`${calls} model request${calls === 1 ? "" : "s"}`,
				`${tokens} tokens${partial}`,
				`Cost ${cost}${partial}`,
			]) {
				assert.ok(report.split("\n").includes(line), report);
				assert.ok(usage.includes(line), usage);
			}
			if (!partial) assert.doesNotMatch(usage, /partial/);
			return report;
		}
		for (const [input, calls, tokens, cost] of [
			["Greet me.", 1, 10, 0.05],
			["Greet me after a retry.", 2, 14, 0.07],
			["Greet me after a retry without usage.", 2, 4, 0.02],
		]) {
			const report = await ask(input, calls, tokens, cost, true);
			assert.deepEqual(
				requests.map((entry) => entry.status),
				calls === 1 ? [200] : [429, 200],
			);
			assert.equal((report.match(/Conversation {2}/g) ?? []).length, calls);
			assert.doesNotMatch(report, /Correction/);
			assert.match(report, /Conversation {2}answer/);
			if (calls === 2)
				assert.match(
					report,
					/Conversation {2}failed.*\nConversation {2}answer/,
				);
		}
		for (const [input, calls, tokens, cost] of [
			["Correct locally.", 2, 20, 0.1],
			["Check the time.", 3, 30, 0.15],
			["Missing usage.", 3, 20, 0.1],
			["Retry.", 4, 34, 0.17],
		]) {
			const report = await ask(input, calls, tokens, cost);
			assert.deepEqual(
				requests.map((item) => item.correction),
				requests.map((_, i) => i >= 2),
			);
			assert.equal((report.match(/Conversation {2}/g) ?? []).length, 2);
			assert.equal(
				(report.match(/Correction {2}/g) ?? []).length,
				Math.max(1, calls - 2),
			);
			assert.match(report, /Correction {2}answer/);
			if (calls === 4)
				assert.match(report, /Correction {2}failed.*\nCorrection {2}answer/);
		}
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

async function adapters() {
	const requests = [];
	const server = createServer(async (req, res) => {
		const payload = await text(req);
		if (!payload) {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ data: [{ id: "local" }, { id: "hosted" }] }));
			return;
		}
		const { model, messages, tools = [] } = JSON.parse(payload);
		const prompt = messages.at(-1).content;
		const summary = prompt.startsWith("Summarize facts");
		requests.push({ model, auth: req.headers.authorization, tools, summary });
		if (requests.length === 3 || prompt === "Try again.") {
			res.writeHead(429, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					error: { message: canary },
					usage: { total_tokens: 17, cost: 0.08 },
				}),
			);
			return;
		}
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const stream = (body) => res.write(`data: ${JSON.stringify(body)}\n\n`);
		const output = summary
			? ["Earlier notes"]
			: prompt === "History please."
				? ["Earlier shipping details. ".repeat(90), "End of notes."]
				: ["Con", "firm", "ed"];
		for (const content of output) {
			stream({ choices: [{ index: 0, delta: { content } }] });
		}
		stream({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
		stream({
			choices: [],
			usage: {
				prompt_tokens: 11,
				completion_tokens: 3,
				total_tokens: 14,
				other: canary,
				...(model === "hosted" ? { cost: 0.03 } : {}),
			},
		});
		res.end("data: [DONE]\n\n");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const directory = join(root, ".theseus");
		mkdirSync(directory, { recursive: true });
		const url = `http://127.0.0.1:${server.address().port}/v1`;
		const profiles = ["local", "hosted"].map((name) => ({
			name,
			model: name,
			url,
			contextTokens: 8192,
			outputTokens: 1024,
			...(name === "local"
				? { provider: "local" }
				: { provider: "openai", keyEnv: "INSPECTION_FIXTURE" }),
		}));
		profiles.push({
			...profiles[1],
			name: "small",
			contextTokens: 512,
			outputTokens: 96,
		});
		writeFileSync(
			join(directory, "models.json"),
			JSON.stringify({ selected: "local", profiles }),
		);
		for (const name of ["local", "hosted"]) {
			assert.equal(
				await command(["run", "--model", name, "private-prompt"]),
				"Confirmed",
			);
			const data = await command(last);
			assert.match(data, /1 model request/);
			assert.match(data, /14 tokens/);
			assert.match(data, name === "local" ? /Cost unknown/ : /Cost 0\.03/);
			assert.equal(await command(last), data);
		}
		await command(["run", "--model", "hosted", "private-prompt"], 1);
		const failed = await command(last);
		assert.match(failed, /Conversation {2}failed/);
		assert.match(failed, /17 tokens/);
		assert.match(failed, /Cost 0\.08/);
		assert.deepEqual(
			requests.map((entry) => entry.model),
			["local", "hosted", "hosted"],
		);
		assert.equal(requests[0].auth, undefined);
		assert.equal(requests[1].auth, `Bearer ${canary}`);
		await checkSummaries(requests);
		await command(["demo", "--model", "hosted"], 1);
		const notebook = await command([...last, "notebook"]);
		assert.match(notebook, /result is still unconfirmed/);
		assert.match(notebook, /0 lines {2}0 repeated writes/);
		assert.match(notebook, /14 tokens/);
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

try {
	assert.equal(
		await command([...last, "notebook"]),
		"No measurements are available for this request.",
	);
	assert.deepEqual(readdirSync(root), []);
	await askHost();
	await checkEvidence();
	await inspectChat();
	await recover();
	await checkSteering();
	await checkConnectedHost();
	await adapters();
} finally {
	rmSync(root, { recursive: true, force: true });
}
