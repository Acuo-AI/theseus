import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { keyboard, terminal } from "./preview-terminal.mjs";
import { usageCheck } from "./preview-usage.mjs";

const executable = resolve("node_modules/@acuo/theseus/.build/cli.js");
const app = resolve("preview-orders-app.mjs");
const host = resolve("preview-orders-host.mjs");
const address = ["--host", host];
const prompt = "When does order 218 ship?";
const hold = "Put order 218 on hold";
const ships = "Order 218 ships on May 12.";
const held = "Order 218 is on hold.";
const denied = "Permission was denied.";
const idle = "Ctrl+D to exit.";
const summaries = [];
const captures = resolve(process.argv[2] ?? "verification");
mkdirSync(captures, { recursive: true });

function freshProfile(cwd) {
	return {
		cwd,
		timeout: 30000,
		killSignal: "SIGKILL",
		env: {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			ComSpec: process.env.ComSpec,
			PATHEXT: process.env.PATHEXT,
			HOME: cwd,
			USERPROFILE: cwd,
			APPDATA: cwd,
			LOCALAPPDATA: cwd,
			TMPDIR: cwd,
			TMP: cwd,
			TEMP: cwd,
		},
	};
}

function lines(output) {
	return output
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
}

function ledger(cwd) {
	const file = join(cwd, "service.jsonl");
	return existsSync(file) ? lines(readFileSync(file, "utf8")) : [];
}

function evidence(cwd) {
	const directory = join(cwd, ".theseus", "orders");
	const files = readdirSync(directory).filter((file) =>
		file.endsWith(".sqlite"),
	);
	assert.equal(files.length, 1);
	const db = new DatabaseSync(join(directory, files[0]), { readOnly: true });
	try {
		const saved = (key) => {
			const rows = db
				.prepare("SELECT body FROM records WHERE collection=?")
				.all(key);
			assert.equal(rows.length, 1);
			return JSON.parse(rows[0].body);
		};
		const receipts = db
			.prepare("SELECT result FROM receipts")
			.all()
			.map(({ result }) => JSON.parse(result));
		return { state: saved("store"), journal: saved("journal"), receipts };
	} finally {
		db.close();
	}
}

function capture(name, output) {
	assert.doesNotMatch(
		output,
		/\\u001b|runId|sessionId|checkpoint|hidden-credential|private-key|reasoning|service\.jsonl/i,
	);
	writeFileSync(join(captures, name), output);
}

function run(options, args, input, status) {
	const child = spawnSync(process.execPath, args, {
		...options,
		encoding: "utf8",
		input,
	});
	assert.ifError(child.error);
	assert.equal(child.status, status, child.stderr + child.stdout);
	assert.ok(!(child.stdout + child.stderr).includes("\x1b"));
	return child;
}

function pipe(options, scenario, format) {
	const read = scenario === "read";
	const reject = ["deny", "revoke"].includes(scenario);
	const status = reject
		? 5
		: scenario === "lost"
			? 6
			: scenario === "ask"
				? 4
				: 0;
	const { stdout, stderr } = run(
		options,
		[executable, "run", ...address, "--format", format],
		read ? prompt : hold,
		status,
	);
	const answer = read ? ships : held;
	if (format === "text") {
		assert.equal(stdout.trim(), answer);
		assert.equal(stderr.trim(), "Checking order 218.");
	} else {
		assert.equal(stderr, "");
		const records = lines(stdout);
		const result = records.pop();
		const verified = status === 0 || status === 5;
		const outcome = read ? "value" : reject ? "denied" : "effect";
		assert.deepEqual(
			records,
			format === "json"
				? []
				: [
						{ type: "started" },
						...(read
							? [{ type: "progress", message: "Checking order 218." }]
							: []),
						{ type: "requested", count: 1 },
						...(verified ? [{ type: "verified", outcome }] : []),
					],
		);
		const expected = {
			type: "result",
			effects: Number(!status && !read),
			...(!status
				? { outcome: "answered", answer }
				: reject
					? { outcome: "denied", message: denied }
					: scenario === "ask"
						? {
								outcome: "needs_approval",
								message:
									"Approval is required. Continue in an interactive session.",
							}
						: {
								outcome: "unresolved",
								message:
									"The result is unconfirmed. Check the saved work before retrying.",
							}),
		};
		assert.deepEqual(result, expected);
	}
	capture(
		`pipe-${scenario}-${format}.json`,
		JSON.stringify({ status, stdout, stderr }),
	);
}

function embed(options, scenario, resume = false) {
	const read = scenario === "read";
	const lost = scenario === "lost" && !resume;
	const denied = scenario === "deny" || scenario === "revoke";
	const { stdout, stderr } = run(
		options,
		[app, ...(resume ? [] : [read ? prompt : hold])],
		scenario === "deny" ? "no\n" : "yes\n",
		lost ? 6 : 0,
	);
	assert.equal(stderr, "");
	const question = read || resume ? "" : "Hold order 218? [yes/no] ";
	const answer = read
		? ships
		: lost
			? "I don't have confirmation yet."
			: denied
				? "I couldn't put order 218 on hold."
				: held;
	assert.equal(stdout.trim(), question + answer);
	capture(`app-${scenario}${resume ? "-resume" : ""}.txt`, stdout);
}

function inspect(options) {
	const { stdout, stderr } = run(
		options,
		[executable, "inspect", "--last"],
		"",
		0,
	);
	assert.equal(stderr, "");
	assert.doesNotMatch(stdout, /private-|hidden-|\.sqlite|\.mjs/);
	return stdout;
}

async function checkView(see, read) {
	const report = await see("Esc to go back.", "/inspect\r");
	assert.match(report, /2 model requests/);
	assert.ok(report.includes(`1 tool call  1 attempt  ${read ? 1 : 0} read`));
	await see(idle, "\x1b");
	const usage = await see("Esc to go back.", "/usage\r");
	assert.match(usage, /2 model requests/);
	assert.match(usage, /Tokens unknown/);
	assert.match(usage, /Cost unknown/);
	await see(idle, "\x1b");
}

async function chat(options, scenario, client, resume = false, mode = "dark") {
	const output = await terminal(
		options,
		[...(resume ? ["resume", hold] : []), ...address],
		mode,
		async (see) => {
			if (resume) {
				await see("Enter to continue.");
				await see(held, "\r");
				await see(idle);
				return;
			}
			await see(idle);
			if (scenario === "read") {
				await see("/sessions", "/help\r");
				await see(idle, "\x1b");
				await see("Unknown command.", "/unavailable\r");
				await see(ships, `${prompt}\r`);
				await see(idle);
				await checkView(see, true);
				return;
			}
			const approval = await see("> Decline", `${hold}\r`);
			assert.match(approval, /Put the order on hold\./);
			assert.match(approval, /order 218/);
			if (scenario === "stop") await see("Stopped.", "\x03");
			else if (scenario === "deny") await see(denied, "\r");
			else {
				await see("> Allow once", "\x1b[B");
				if (scenario === "late") {
					await see("Ctrl+C to stop.", "\r");
					const end = Date.now() + 15000;
					while (!ledger(options.cwd).some((row) => row.completed)) {
						assert.ok(Date.now() < end);
						await delay(10);
					}
					await see("Stopped.", "\x03");
					await see("One change was confirmed.");
				} else if (scenario === "lost") {
					await see("The result is unconfirmed.", "\r");
					await see("Enter to continue.");
					return;
				} else await see(scenario === "revoke" ? denied : held, "\r");
			}
			await see(idle);
			if (scenario === "allow") await checkView(see, false);
		},
	);
	if (["late", "lost", "stop"].includes(scenario) && !resume)
		assert.ok(!output.includes(held));
	capture(
		`${client}-${scenario}-${mode}${resume ? "-resume" : ""}.ans`,
		output,
	);
}

async function exercise(client, scenario, option) {
	const cwd = mkdtempSync(join(tmpdir(), "order project "));
	const options = freshProfile(cwd);
	try {
		writeFileSync(
			join(cwd, "scenario.json"),
			JSON.stringify({ script: client === "script", scenario }),
		);
		if (client === "app") embed(options, scenario);
		else if (client === "script") pipe(options, scenario, option);
		else await chat(options, scenario, client, false, option);
		if (scenario === "lost") {
			const initial = evidence(cwd);
			assert.equal(initial.state.status, "waiting");
			assert.deepEqual(initial.state.results, []);
			assert.equal(initial.receipts.length, 1);
			assert.equal(initial.receipts[0].outcome.kind, "effect");
			assert.equal(initial.state.runId, initial.receipts[0].runId);
			const service = ledger(cwd);
			if (client === "app") embed(options, scenario, true);
			else await chat(options, scenario, client, true);
			assert.deepEqual(ledger(cwd), service);
			assert.deepEqual(evidence(cwd).receipts, initial.receipts);
		}
		const { state, journal, receipts } = evidence(cwd);
		const read = scenario === "read";
		const blocked = scenario === "deny" || scenario === "revoke";
		const stopped = scenario === "stop" || scenario === "late";
		const waiting = scenario === "ask";
		const changed = ["allow", "lost", "late"].includes(scenario);
		assert.equal(state.input, read ? prompt : hold);
		assert.equal(
			state.status,
			stopped ? "cancelled" : waiting ? "waiting" : "answered",
		);
		assert.equal(journal.runId, state.runId);
		const call = {
			id: "order",
			name: read ? "shippingDate" : "hold",
			arguments: { order: 218 },
		};
		const request = { runId: state.runId, call };
		assert.deepEqual(
			journal.entries.map((entry) => entry.call),
			[call],
		);
		const events = ledger(cwd);
		if (read || changed) {
			assert.equal(receipts.length, 1);
			const outcome = read
				? { kind: "value", value: "May 12" }
				: { kind: "effect", receipt: { order: 218, hold: 1 } };
			assert.deepEqual(receipts[0], { ...request, outcome });
			assert.deepEqual(events, [
				{ attempted: request },
				{ completed: receipts[0], changes: Number(changed) },
			]);
		} else {
			assert.deepEqual(
				events,
				scenario === "revoke" ? [{ revoked: call }] : [],
			);
			assert.deepEqual(
				receipts,
				blocked
					? [
							{
								...request,
								outcome: { kind: "denied", reason: "Permission denied" },
							},
						]
					: [],
			);
		}
		if (receipts.length) {
			assert.equal(journal.entries[0].kind, "stored");
			assert.deepEqual(journal.entries[0].result, receipts[0]);
		}
		if (stopped || waiting) {
			assert.equal(state.candidate, undefined);
			assert.deepEqual(state.results, []);
		} else {
			assert.deepEqual(state.results, receipts);
			assert.equal(
				state.candidate,
				read ? ships : blocked ? "I couldn't put order 218 on hold." : held,
			);
		}
		const attempts = events.filter((event) => event.attempted).length;
		const changes = events.find((event) => event.completed)?.changes ?? 0;
		if (client !== "app") {
			const report = inspect(options);
			const counts =
				/1 tool call {2}(\d+) attempts? {2}(\d+) reads? {2}(\d+) verified writes?/.exec(
					report,
				);
			assert.ok(counts, report);
			assert.deepEqual(counts.slice(1).map(Number), [
				attempts,
				Number(read),
				changes,
			]);
			assert.match(
				report,
				stopped || waiting ? /1 model request\n/ : /2 model requests\n/,
			);
			if (scenario === "lost")
				assert.match(report, /recovered from a saved receipt/);
			if (scenario === "revoke") assert.match(report, /permission withdrawn/);
			capture(`inspect-${client}-${scenario}-${option}.txt`, report);
			assert.deepEqual(ledger(cwd), events);
		}
		summaries.push({
			client,
			scenario,
			option,
			attempts,
			changes,
			accepted: state.results.map(({ outcome }) => outcome.kind),
		});
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

async function launch(mode) {
	const cwd = mkdtempSync(join(tmpdir(), "clean start "));
	const options = freshProfile(cwd);
	try {
		const { stdout, stderr } = run(options, [executable, "doctor"], "", 0);
		assert.equal(stderr, "");
		assert.match(stdout, /demo offline/);
		assert.deepEqual(readdirSync(cwd), []);
		capture("doctor.txt", stdout);
		const output = await terminal(options, [], mode, async (see) => {
			const initial = "> Try Theseus without a model";
			const down = "\x1b[B";
			await see(initial);
			await see("> Connect a model", down);
			await see("OpenRouter", "\r");
			await see(initial, "\x1b");
			await see("> Open an existing project", down + down);
			await see("trusted host file", "\r");
			await see("couldn't open", "missing.mjs\r");
			await see(initial, "\x1b");
		});
		capture(`startup-${mode}.ans`, output);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

async function usage() {
	const cwd = mkdtempSync(join(tmpdir(), "usage project "));
	try {
		return await usageCheck(freshProfile(cwd), capture, inspect);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}
const totals = await usage();
for (const mode of ["dark", "light", "plain", "narrow"]) await launch(mode);
for (const scenario of ["read", "allow", "deny", "revoke", "lost"]) {
	await exercise("app", scenario);
	await exercise(
		"script",
		scenario,
		scenario === "read" ? "text" : scenario === "allow" ? "json" : "jsonl",
	);
	await exercise("terminal", scenario, "dark");
}
await exercise("script", "read", "jsonl");
await exercise("script", "ask", "jsonl");
for (const mode of ["light", "plain", "narrow"]) {
	await exercise("terminal", "read", mode);
	await exercise("terminal", "allow", mode);
}
for (const scenario of ["stop", "late"])
	await exercise("terminal", scenario, "dark");
const { original } = JSON.parse(readFileSync("preview.json", "utf8"));
const record = {
	platform: process.platform,
	keyboard,
	version: original.version,
	integrity: original.integrity,
	orders: summaries,
	usage: totals,
};
writeFileSync(join(captures, "orders.json"), JSON.stringify(record, null, 2));
console.log(
	keyboard,
	summaries.length,
	"orders checks passed for the terminal, script and app",
);
