import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";

const root = mkdtempSync(join(tmpdir(), "notebook exercise "));
const cli = resolve("node_modules/@acuo/theseus/.build/cli.js");
const resume = ["resume", "notebook"];
const allow = "yes\nyes\n";
const pair = ["Iris", "Moss"];
const home = () => mkdtempSync(join(root, "home "));
const directory = (user) => join(user, ".theseus", "notebook");

async function run(user, args, expected, input = "", killAt) {
	const child = spawn(process.execPath, [cli, ...args], {
		cwd: args[0] === "demo" ? user : root,
		timeout: 30000,
		env: {
			...process.env,
			HOME: user,
			USERPROFILE: user,
			NOTEBOOK_FIXTURE_KEY: "fixture-only",
		},
	});
	const closed = once(child, "close");
	const err = text(child.stderr);
	let output = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (part) => {
		output += part;
		if (killAt && output.includes(killAt)) {
			killAt = undefined;
			child.kill("SIGKILL");
		}
	});
	if (!killAt) child.stdin.end(input);
	else if (input) child.stdin.write(input);
	const [code, signal] = await closed;
	const observed = output + (await err);
	assert.equal(code, expected, observed);
	if (expected === null) assert.equal(signal, "SIGKILL", observed);
	assert.ok(!observed.includes("\x1b"));
	assert.doesNotMatch(
		observed,
		/fixture-only|\.sqlite|runId|checkpoint|sessionId/,
	);
	return observed;
}

function files(user) {
	const path = directory(user);
	return readdirSync(path)
		.filter((name) => /^[a-f0-9-]{36}\.sqlite$/.test(name))
		.map((name) => join(path, name));
}
function check(
	user,
	lines,
	verified = lines.length,
	lookups = 0,
	file = files(user)[0],
) {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const attempts = db
			.prepare("SELECT operation FROM attempts ORDER BY rowid")
			.all();
		const actual = db
			.prepare("SELECT operation,text FROM lines ORDER BY position")
			.all();
		assert.deepEqual(
			attempts.map((row) => JSON.parse(row.operation)[3].text),
			lines,
		);
		assert.deepEqual(
			actual.map((row) => row.text),
			lines,
		);
		assert.deepEqual(
			actual.map((row) => row.operation),
			attempts.map((row) => row.operation),
		);
		const saved = db
			.prepare("SELECT operation FROM receipts ORDER BY position")
			.all();
		assert.deepEqual(saved, attempts.slice(0, verified));
		const reads = db
			.prepare("SELECT operation FROM lookups ORDER BY rowid")
			.all();
		assert.deepEqual(reads, lookups ? [attempts[1]] : []);
	} finally {
		db.close();
	}
}

async function offline() {
	const clean = home();
	await run(clean, ["demo", "--recovery", "other"], 2);
	await run(clean, ["demo", "--recovery", "missing", "--recovery", "saved"], 2);
	await run(clean, ["demo", "--model", "unknown"], 3);
	assert.equal(existsSync(directory(clean)), false);
	assert.match(await run(clean, resume, 3), /theseus demo/);
	for (const index of [0, 1]) {
		const user = home();
		await run(
			user,
			["demo"],
			null,
			index ? "yes\n" : "",
			`Add "${pair[index]}"`,
		);
		check(user, pair.slice(0, index));
		await run(user, resume, 4);
		check(user, pair.slice(0, index));
		await run(user, resume, 6, allow);
		check(user, pair);
		await run(user, resume, 0);
		check(user, pair);

		const declined = home();
		await run(declined, ["demo"], 5, index ? "yes\nno\n" : "no\n");
		check(declined, pair.slice(0, index));
		await run(declined, resume, 5, allow);
		check(declined, pair.slice(0, index));
	}
	for (const mode of ["saved", "lookup", "missing"]) {
		const user = home();
		mkdirSync(join(user, ".theseus"));
		writeFileSync(join(user, ".theseus", "models.json"), "broken");
		const args = mode === "saved" ? ["demo"] : ["demo", "--recovery", mode];
		const first = await run(user, args, 6, allow);
		assert.match(first, /Scripted notebook exercise/);
		assert.match(first, /theseus resume notebook/);
		assert.match(first, /Add "Iris".*\nAdd "Moss"/);
		check(user, pair, mode === "saved" ? 2 : 1);
		if (mode === "missing") {
			const unknown = await run(user, resume, 6, "unsure\n");
			assert.match(unknown, /verified "Iris".*verify "Moss".*Was it added/);
			assert.doesNotMatch(
				unknown,
				/Add "Iris"|Add "Moss"|I added Iris and Moss/,
			);
			check(user, pair, 1);
		}
		const source =
			mode === "missing"
				? /You confirmed Moss was added/
				: mode === "lookup"
					? /checking the notebook service/
					: /saved receipt/;
		const count = mode === "missing" ? 1 : 2;
		const reads = mode === "lookup" ? 1 : 0;
		for (let delivery = 0; delivery < 2; delivery++) {
			const result = await run(user, resume, 0, delivery ? "" : "yes\n");
			assert.match(result, source);
			assert.match(result, /1\. "Iris"\n2\. "Moss"/);
			assert.match(
				result,
				new RegExp(
					`Attempts 2 +Verified changes ${count} +Repeated writes 0 +Lookups ${reads}`,
				),
			);
			check(user, pair, count, reads);
		}
		const [prior] = files(user);
		await run(user, ["demo"], 5, "no\n");
		assert.equal(files(user).length, 2);
		check(user, pair, count, reads, prior);
	}
}

async function selectedModel() {
	const requests = [];
	let proposal;
	let failAfterConfirmation = false;
	const server = createServer(async (req, res) => {
		const body = JSON.parse(await text(req));
		requests.push({ path: req.url, auth: req.headers.authorization, body });
		if (
			failAfterConfirmation &&
			body.messages.some((message) => message.role === "tool")
		) {
			failAfterConfirmation = false;
			res.destroy();
			return;
		}
		const calls = proposal;
		proposal = undefined;
		const message = {
			role: "assistant",
			content: calls ? null : "My own model response.",
			tool_calls: calls?.map((line, index) => ({
				id: `write${index}`,
				type: "function",
				function: { name: "append", arguments: JSON.stringify({ text: line }) },
			})),
		};
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				choices: [
					{ index: 0, message, finish_reason: calls ? "tool_calls" : "stop" },
				],
			}),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		for (const [provider, lines, scenario] of [
			["local", pair, "saved"],
			["openai", pair, "missing"],
			["local", undefined, "saved"],
			["local", ["Iris", "Iris"], "saved"],
			["local", ["Iris"], "saved"],
			["local", pair, "denied"],
		]) {
			requests.length = 0;
			proposal = lines;
			const user = home();
			const profile = join(user, ".theseus", "models.json");
			mkdirSync(join(user, ".theseus"));
			const chosen = {
				name: "sample",
				provider,
				model: "custom-id",
				url: `http://127.0.0.1:${server.address().port}/v1`,
				contextTokens: 8192,
				outputTokens: 1024,
				keyEnv: provider === "openai" ? "NOTEBOOK_FIXTURE_KEY" : undefined,
			};
			writeFileSync(
				profile,
				JSON.stringify({ selected: "sample", profiles: [chosen] }),
			);
			const args = ["demo", "--model", "sample"];
			const missing = scenario === "missing";
			const denied = scenario === "denied";
			if (missing) args.push("--recovery", "missing");
			const lost = !denied && lines?.length === 2;
			const status = denied ? 5 : lines === pair ? 0 : 1;
			const first = await run(
				user,
				args,
				lost ? 6 : status,
				denied ? "no\n" : allow,
			);
			assert.doesNotMatch(first, /Scripted notebook/);
			if (lines) assert.match(first, /Add "Iris" to the notebook/);
			const expected = denied ? [] : (lines ?? []);
			const verified = missing ? 1 : expected.length;
			check(user, expected, verified);
			writeFileSync(profile, "broken");
			if (missing) {
				failAfterConfirmation = true;
				const interrupted = await run(user, resume, 1, "yes\n");
				assert.match(interrupted, /verify "Moss"/);
				check(user, expected, verified);
			}
			const answer = lost ? await run(user, resume, status) : first;
			assert.match(answer, /My own model response/);
			assert.doesNotMatch(answer, /I added Iris and Moss/);
			if (status === 1) assert.match(answer, /didn't complete/);
			if (lines && lines[0] === lines[1])
				assert.match(answer, /Repeated writes 1/);
			check(user, expected, verified);
			await run(user, resume, status, allow);
			check(user, expected, verified);
			assert.equal(requests.length, missing ? 3 : lines ? 2 : 1);
			if (missing)
				assert.deepEqual(requests[1].body.messages, requests[2].body.messages);
			for (const { path, auth, body } of requests) {
				assert.equal(path, "/v1/chat/completions");
				assert.equal(
					auth,
					provider === "openai" ? "Bearer fixture-only" : undefined,
				);
				assert.equal(body.model, "custom-id");
				assert.deepEqual(
					body.tools.map((tool) => tool.function.name),
					["append"],
				);
				assert.doesNotMatch(
					JSON.stringify(body),
					/fixture-only|\.sqlite|attempts|lookups|Repeated writes/,
				);
			}
			if (lines) {
				const results = requests[1].body.messages.filter(
					(m) => m.role === "tool",
				);
				assert.deepEqual(
					results.map((m) => m.tool_call_id),
					lines.map((_, i) => `write${i}`),
				);
				if (!denied)
					assert.deepEqual(
						results.map((m) => JSON.parse(m.content)),
						lines.map((text, index) =>
							missing && index === 1
								? { confirmedBy: "user", occurred: true }
								: { text, line: index + 1 },
						),
					);
			}
		}
	} finally {
		server.closeAllConnections();
		server.close();
	}
}
try {
	await offline();
	await selectedModel();
} finally {
	rmSync(root, { recursive: true, force: true });
}
