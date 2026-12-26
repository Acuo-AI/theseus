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
const inspect = ["inspect", "--last", "notebook"];
const allow = "yes\nyes\n";
const pair = ["Iris", "Moss"];
const home = () => mkdtempSync(join(root, "home "));
const directory = (user) => join(user, ".theseus", "notebook");

async function run(user, args, expected, input = "", { killAt, command } = {}) {
	const [program, ...prefix] = command ?? [process.execPath, cli];
	const child = spawn(program, [...prefix, ...args], {
		cwd: command ? process.cwd() : args[0] === "demo" ? user : root,
		timeout: 30000,
		env: {
			...process.env,
			npm_command: undefined,
			HOME: user,
			USERPROFILE: user,
			NOTEBOOK_FIXTURE_KEY: "fixture-only",
		},
	});
	const closed = once(child, "close");
	const err = text(child.stderr);
	let output = "";
	let interrupted = false;
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (part) => {
		output += part;
		if (killAt && output.includes(killAt)) {
			killAt = undefined;
			interrupted = child.kill("SIGKILL");
		}
	});
	if (!killAt) child.stdin.end(input);
	else if (input) child.stdin.write(input);
	const [code, signal] = await closed;
	const observed = output + (await err);
	if (expected === null) {
		assert.ok(interrupted, observed);
		assert.ok(
			signal === "SIGKILL" || (process.platform === "win32" && code !== 0),
			observed,
		);
	} else assert.equal(code, expected, observed);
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
function session(user) {
	const path = directory(user);
	const folder = readdirSync(path, { withFileTypes: true }).find((entry) =>
		entry.isDirectory(),
	);
	assert.ok(folder);
	const db = new DatabaseSync(join(path, folder.name, "sessions.sqlite"), {
		readOnly: true,
	});
	try {
		const latest = db
			.prepare("SELECT run,state FROM turns ORDER BY position DESC LIMIT 1")
			.get();
		const records = db
			.prepare("SELECT record FROM journal WHERE run=? ORDER BY offset")
			.all(latest.run);
		const settings = db
			.prepare("SELECT settings FROM requests WHERE run=?")
			.get(latest.run);
		return {
			state: JSON.parse(latest.state),
			entries: records.flatMap((row) => JSON.parse(row.record).entries),
			settings: settings && JSON.parse(settings.settings),
		};
	} finally {
		db.close();
	}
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
			lines.map((line) =>
				line.isWellFormed()
					? line
					: new Uint8Array(Buffer.from(line, "utf16le")),
			),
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
	assert.match(
		await run(clean, resume, 3),
		/Run theseus demo to start a notebook\./,
	);
	const local = home();
	const launcher = (name, ...args) => ({
		command:
			process.platform === "win32"
				? ["cmd.exe", "/d", "/c", `${name}.cmd`, ...args]
				: [name, ...args],
	});
	const bin = launcher(join("node_modules", ".bin", "theseus"));
	const npm = launcher("npm", "exec", "--offline", "--", "theseus");
	assert.match(
		await run(local, resume, 3, "", bin),
		/Run npm exec --offline -- theseus demo to start a notebook\./,
	);
	assert.match(
		await run(local, ["demo"], 6, allow, npm),
		/Run npm exec --offline -- theseus resume notebook to continue\./,
	);
	assert.match(await run(local, resume, 0, "", npm), /Verified changes 2/);
	check(local, pair);
	for (const index of [0, 1]) {
		const user = home();
		await run(user, ["demo"], null, index ? "yes\n" : "", {
			killAt: `Add "${pair[index]}"`,
		});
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
		assert.match(first, /Run theseus resume notebook to continue\./);
		const saved = mode === "saved" ? 2 : 1;
		assert.match(
			first,
			new RegExp(
				`Attempts 2 +Saved receipts ${saved} +Repeated writes 0 +Lookups 0`,
			),
		);
		assert.doesNotMatch(first, /Verified changes/);
		assert.match(first, /Add "Iris".*\nAdd "Moss"/);
		check(user, pair, saved);
		const pending = session(user);
		assert.deepEqual(
			pending.entries.map((entry) => entry.kind),
			["stored", "uncertain"],
		);
		assert.deepEqual(
			pending.state.pending.map((call) => call.arguments.text),
			pair,
		);
		if (mode === "missing") {
			const unknown = await run(user, resume, 6, "unsure\n");
			assert.match(unknown, /verified "Iris".*verify "Moss".*Was it added/);
			assert.doesNotMatch(
				unknown,
				/Add "Iris"|Add "Moss"|I added Iris and Moss/,
			);
			check(user, pair, 1);
			assert.deepEqual(
				session(user).entries.map((entry) => entry.kind),
				["stored", "waiting"],
			);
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
			assert.doesNotMatch(result, /Saved receipts/);
			assert.match(result, /1\. "Iris"\n2\. "Moss"/);
			assert.match(
				result,
				new RegExp(
					`Attempts 2 +Verified changes ${count} +Repeated writes 0 +Lookups ${reads}`,
				),
			);
			check(user, pair, count, reads);
			const completed = session(user);
			assert.equal(completed.state.status, "answered");
			assert.equal(completed.settings, undefined);
			assert.deepEqual(
				completed.entries.map((entry) => entry.kind),
				["stored", mode === "missing" ? "confirmed" : "stored"],
			);
			assert.deepEqual(
				completed.state.results.map((result) => result.outcome),
				pair.map((text, i) =>
					i === 1 && mode === "missing"
						? { kind: "value", value: { confirmedBy: "user", occurred: true } }
						: { kind: "effect", receipt: { text, line: i + 1 } },
				),
			);
			if (delivery === 0)
				console.log("Notebook", mode, result.trim().split("\n").at(-1));
		}
		const [prior] = files(user);
		await run(user, ["demo"], 5, "no\n");
		assert.equal(files(user).length, 2);
		check(user, pair, count, reads, prior);
	}
}

function checkAnswer(report, status) {
	if (status !== 0) {
		assert.match(
			report,
			status === 5
				? /^Permission was denied\./
				: /^A requested result is still unconfirmed\./,
		);
		assert.doesNotMatch(report, /Answered\.|First useful answer|Stable answer/);
		return;
	}
	assert.match(report, /^Answered\./);
	if (process.argv.includes("--previous")) return;
	const times = [
		"Last tool reply",
		"Results accepted",
		"First useful answer",
		"Stable answer",
		"Total",
	].map((label) => {
		const match = report.match(
			new RegExp(`^${label} ([0-9]+(?:[.][0-9]+)?) ms$`, "m"),
		);
		assert.ok(match, report);
		return Number(match[1]);
	});
	assert.deepEqual(
		times,
		times.toSorted((a, b) => a - b),
	);
	assert.equal(times[3], times[4]);
}

async function selectedModel() {
	const requests = [];
	let proposals;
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
		const calls = proposals.shift();
		const previous = body.messages.filter(
			(message) => message.role === "tool",
		).length;
		const message = {
			role: "assistant",
			content: calls ? null : "My own model response.",
			tool_calls: calls?.map((line, index) => ({
				id: `write${index + previous}`,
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
		for (const [provider, lines, scenario, sequential = false] of [
			["local", pair, "saved"],
			["openai", pair, "missing"],
			["local", pair, "negative"],
			["openai", pair, "lookup", true],
			["local", pair, "missing", true],
			["local", pair, "negative", true],
			["local", undefined, "saved"],
			["local", ["Iris", "Iris"], "saved"],
			["local", ["Iris", "Iris"], "missing"],
			["local", ["Iris", "Moss\ud800"], "saved"],
			["local", ["Iris"], "saved"],
			["local", pair, "denied"],
		]) {
			requests.length = 0;
			const lookup = scenario === "lookup";
			proposals = sequential ? lines.map((line) => [line]) : [lines];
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
			const negative = scenario === "negative";
			const missing = scenario === "missing" || negative;
			const denied = scenario === "denied";
			if (missing) args.push("--recovery", "missing");
			if (lookup) args.push("--recovery", "lookup");
			const lost = !denied && lines?.length === 2;
			const status = denied ? 5 : lines === pair && !negative ? 0 : 1;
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
			check(user, expected, lookup ? 1 : verified);
			const before = session(user);
			if (sequential) {
				assert.deepEqual(
					before.state.results.map(({ outcome }) => outcome),
					[{ kind: "effect", receipt: { text: "Iris", line: 1 } }],
				);
				assert.deepEqual(
					before.state.pending.map(({ arguments: args }) => args.text),
					["Moss"],
				);
				const pending = await run(user, inspect, 0);
				checkAnswer(pending, 6);
				assert.match(pending, /2 attempts {2}0 reads {2}1 verified write/);
			}
			if (lost) {
				assert.equal(before.settings.connection.model, chosen.model);
				assert.equal(before.settings.connection.url, chosen.url);
				assert.equal(before.settings.connection.provider, chosen.provider);
			}
			assert.doesNotMatch(JSON.stringify(before), /fixture-only/);
			writeFileSync(profile, "broken");
			if (missing) {
				failAfterConfirmation = true;
				const interrupted = await run(
					user,
					resume,
					1,
					negative ? "no\n" : "yes\n",
				);
				if (lines[0] === lines[1])
					assert.match(
						interrupted,
						/verified the first "Iris".*Was "Iris" added a second time\?/,
					);
				else {
					assert.match(interrupted, /verify "Moss"/);
					assert.equal(interrupted.match(/verified "Iris"/g)?.length, 1);
				}
				check(user, expected, verified);
				assert.equal(session(user).entries[1].kind, "confirmed");
				assert.equal(session(user).entries[1].occurred, !negative);
			}
			const answer = lost ? await run(user, resume, status) : first;
			assert.match(answer, /My own model response/);
			assert.doesNotMatch(answer, /I added Iris and Moss/);
			if (status === 1) assert.match(answer, /didn't complete/);
			if (lines && lines[0] === lines[1])
				assert.match(answer, /Repeated writes 1/);
			check(user, expected, verified, lookup ? 1 : 0);
			assert.equal(session(user).settings, undefined);
			const report = await run(user, inspect, 0);
			checkAnswer(report, status);
			if (sequential) {
				assert.match(report, /2 tool calls {2}2 attempts {2}0 reads/);
				assert.match(report, /Notebook {2}2 lines {2}0 repeated writes/);
				if (lookup) {
					assert.match(report, /2 verified writes/);
					assert.match(report, /recovered by checking the service/);
					assert.deepEqual(
						session(user).state.results.map(({ outcome }) => outcome),
						pair.map((text, i) => ({
							kind: "effect",
							receipt: { text, line: i + 1 },
						})),
					);
				} else assert.match(report, /1 verified write/);
			}
			const reopened = await run(user, resume, status, allow);
			if (sequential) assert.equal(await run(user, inspect, 0), report);
			for (const output of [answer, reopened]) {
				if (lookup)
					assert.match(
						output,
						/Attempts 2 +Verified changes 2 +Repeated writes 0 +Lookups 1/,
					);
				if (missing) {
					assert.match(output, /Verified changes 1/);
					assert.ok(
						output.includes(
							`You confirmed "${lines[1]}" ${negative ? "wasn't" : "was"} added${lines[0] === lines[1] ? " a second time" : ""}.`,
						),
						output,
					);
				}
				if (lost)
					assert.ok(output.includes(`2. ${JSON.stringify(lines[1])}`), output);
			}
			check(user, expected, verified, lookup ? 1 : 0);
			assert.equal(
				requests.length,
				lines ? 2 + Number(sequential) + Number(missing) : 1,
			);
			if (missing)
				assert.deepEqual(
					requests.at(-2).body.messages,
					requests.at(-1).body.messages,
				);
			for (const { path, auth, body } of requests) {
				assert.equal(path, "/v1/chat/completions");
				assert.equal(
					auth,
					provider === "openai" ? "Bearer fixture-only" : undefined,
				);
				assert.equal(body.model, "custom-id");
				assert.equal(
					body[provider === "local" ? "max_tokens" : "max_completion_tokens"],
					1024,
				);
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
				const results = requests
					.at(-1)
					.body.messages.filter((m) => m.role === "tool");
				assert.deepEqual(
					results.map((m) => m.tool_call_id),
					lines.map((_, i) => `write${i}`),
				);
				if (denied)
					assert.ok(results.every((m) => m.content === "Permission denied"));
				else
					assert.deepEqual(
						results.map((m) => JSON.parse(m.content)),
						lines.map((_, index) =>
							missing && index === 1
								? { confirmedBy: "user", occurred: !negative }
								: { kind: "effect" },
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
