import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { listSessions, openSession } from "@acuo/theseus/sessions";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as wait } from "node:timers/promises";

const home = mkdtempSync(join(tmpdir(), "shell user "));
const bin = resolve("node_modules/@acuo/theseus/.build/cli.js");
const ledger = join(home, "log");
const host = ["--host", "./pipeline-host.mjs"];
const env = {
	...process.env,
	TEST_LEDGER: ledger,
	HOME: home,
	USERPROFILE: home,
	NO_COLOR: undefined,
	FORCE_COLOR: "3",
	COLORTERM: "truecolor",
};
const read = () =>
	readFileSync(ledger, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
const clean = (value) => {
	assert.ok(!value.includes("\x1b"));
	assert.doesNotMatch(
		value,
		/hidden-|receipt|checkpoint|\bTheseus\b|order":218|hold":1/,
	);
};
function invoke(args, code, input = "", extra = {}) {
	writeFileSync(ledger, "");
	const result = spawnSync(process.execPath, [bin, "run", ...args], {
		encoding: "utf8",
		input,
		env: { ...env, ...extra },
		timeout: 30000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, code, result.stderr + result.stdout);
	clean(result.stdout);
	clean(result.stderr);
	return result;
}

function parse(output) {
	const consumer = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { text } from "node:stream/consumers"; const lines=(await text(process.stdin)).trimEnd().split("\\n");console.log(JSON.stringify(lines.map(line=>JSON.parse(line))));`,
		],
		{ encoding: "utf8", input: output },
	);
	assert.equal(consumer.status, 0, consumer.stderr);
	const items = JSON.parse(consumer.stdout);
	assert.equal(items.filter((item) => item.type === "result").length, 1);
	assert.equal(items.at(-1).type, "result");
	return items;
}

try {
	const orders = ["--host", "./orders.mjs"];
	const input = "When does order 218 ship?";
	const answer = "Order 218 ships on May 12.";
	const plain = invoke([...orders, input], 0);
	assert.equal(plain.stdout.trim(), answer);
	assert.match(plain.stderr, /Checking order/);
	assert.equal(invoke(orders, 0, input).stdout.trim(), answer);
	const context = "/approve\n--host ./orders.mjs\n東京\n";
	assert.equal(invoke(host, 0, context).stdout.trimEnd(), context.trimEnd());
	const data = invoke(
		[...host, "--model", "sample", "--format", "json", "echo"],
		0,
		context,
	);
	assert.equal(data.stderr, "");
	assert.deepEqual(JSON.parse(data.stdout), {
		type: "result",
		outcome: "answered",
		effects: 0,
		answer: context,
	});
	assert.deepEqual(read()[0], { type: "open", context, modelName: "sample" });
	assert.equal(read()[1].input, "echo");
	const lines = parse(
		invoke([...orders, "--format", "jsonl", input], 0).stdout,
	);
	assert.deepEqual(
		lines.map((item) => item.type),
		["started", "progress", "requested", "verified", "result"],
	);
	assert.equal(lines.at(-1).answer, answer);
	assert.equal(lines.at(-1).effects, 0);
	assert.equal(
		JSON.parse(
			invoke([...orders, "--format", "json", "Hold order 218"], 4).stdout,
		).outcome,
		"needs_approval",
	);
	for (const [access, outcome, code] of [
		["ask", "needs_approval", 4],
		["denied", "denied", 5],
		["invented", "unresolved", 6],
		["allowed", "answered", 0],
	]) {
		const result = invoke(
			[...host, "--format", "jsonl", "hold"],
			code,
			"allow",
			{ TEST_ACCESS: access },
		);
		const last = parse(result.stdout).at(-1);
		assert.equal(last.outcome, outcome);
		assert.equal(last.effects, access === "allowed" ? 1 : 0);
		assert.equal(read().at(-1).attempts, last.effects);
		assert.equal(read().at(-1).changes, last.effects);
		assert.equal(last.answer, access === "allowed" ? "Done." : undefined);
		const scope = {
			directory: join(home, ".theseus", "sessions"),
			host: realpathSync("./pipeline-host.mjs"),
		};
		const [latest] = listSessions(scope);
		const saved = openSession({ ...scope, id: latest.id });
		try {
			const messages = saved.history();
			if (access === "ask") assert.deepEqual(messages, []);
			else {
				assert.deepEqual(messages, [
					{ role: "user", content: "hold" },
					{ role: "assistant", content: last.answer ?? last.message },
				]);
				if (access !== "allowed")
					assert.ok(!JSON.stringify(messages).includes("Done."));
			}
		} finally {
			saved.close();
		}
	}
	for (const [flag, code, effects] of [
		["TEST_LOST", 6, 0],
		["TEST_LATE", 130, 1],
	]) {
		const result = invoke([...host, "--format", "json", "hold"], code, "", {
			TEST_ACCESS: "allowed",
			[flag]: "yes",
		});
		assert.equal(JSON.parse(result.stdout).effects, effects);
		assert.equal(read().at(-1).changes, 1);
	}
	const partial = invoke([...host, "--format", "jsonl", "hold"], 6, "", {
		TEST_ACCESS: "allowed",
		TEST_PAIR: "yes",
	});
	const records = parse(partial.stdout);
	assert.equal(read().at(-1).changes, 2);
	assert.equal(records.at(-1).effects, 1);
	assert.equal(records.filter((r) => r.type === "verified").length, 1);
	for (const [flag, code, changes] of [
		["TEST_LATE", 130, 1],
		["TEST_PAIR", 6, 2],
		["TEST_NORMAL", 1, 1],
	]) {
		const output = invoke([...host, "--format", "jsonl", "hold"], code, "", {
			TEST_ACCESS: "allowed",
			TEST_CLOSE: "yes",
			[flag]: "yes",
		});
		const lines = parse(output.stdout);
		assert.equal(lines.at(-1).effects, 1);
		assert.equal(lines.filter((r) => r.type === "verified").length, 1);
		assert.equal(read().at(-1).changes, changes);
	}
	for (const [access, outcome, code] of [
		["denied", "denied", 5],
		["invented", "unresolved", 6],
		["ask", "needs_approval", 4],
	]) {
		const result = invoke([...host, "--format", "json", "hold"], code, "", {
			TEST_ACCESS: access,
			TEST_CLOSE: "yes",
		});
		const last = JSON.parse(result.stdout);
		assert.equal(last.outcome, outcome);
		assert.equal(last.effects, 0);
		assert.equal(last.answer, undefined);
		assert.equal(read().at(-1).attempts, 0);
	}
	for (const [access, outcome, code, changes] of [
		["ask", "needs_approval", 4, 0],
		["allowed", "unresolved", 6, 1],
	]) {
		for (const close of [undefined, "yes"]) {
			const mixed = invoke([...host, "--format", "jsonl", "hold"], code, "", {
				TEST_ACCESS: access,
				TEST_MIX: "yes",
				TEST_LOST: "yes",
				TEST_CLOSE: close,
			});
			const items = parse(mixed.stdout);
			assert.equal(items.at(-1).outcome, outcome);
			assert.equal(items.at(-1).effects, 0);
			assert.deepEqual(
				items
					.filter((item) => item.type === "verified")
					.map((item) => item.outcome),
				["denied"],
			);
			assert.equal(read().at(-1).changes, changes);
		}
	}
	for (const late of [false, true]) {
		const result = invoke(
			[...host, "--format", "jsonl", "hold"],
			late ? 130 : 1,
			"",
			{
				TEST_ACCESS: "allowed",
				TEST_STORE: "yes",
				TEST_LATE: late ? "yes" : undefined,
			},
		);
		assert.deepEqual(read().at(-2), { type: "stored", kind: "stored" });
		assert.equal(read().at(-1).changes, 1);
		const lines = parse(result.stdout);
		assert.equal(lines.at(-1).effects, 1);
		assert.equal(lines.filter((r) => r.type === "verified").length, 1);
	}
	for (const args of [
		["--unknown", "hold"],
		["--format", "xml", "hold"],
		[],
		["hold", "twice"],
	]) {
		invoke([...host, ...args], 2);
		assert.deepEqual(read(), []);
	}
	assert.equal(
		JSON.parse(invoke([...host, "--format", "json", "fail"], 1).stdout).outcome,
		"failed",
	);
	invoke(["--host", "./missing.mjs", "check"], 3);
	invoke([...host, "--model", "unknown", "check"], 3);
	assert.equal(read().at(-1).type, "close");

	writeFileSync(ledger, "");
	const child = spawn(
		process.execPath,
		[bin, "run", ...host, "--format", "jsonl", "interrupt"],
		{ env, stdio: ["ignore", "pipe", "pipe"], timeout: 30000 },
	);
	const done = once(child, "close");
	const stdout = text(child.stdout);
	const stderr = text(child.stderr);
	if (process.platform !== "win32") {
		while (
			child.exitCode === null &&
			!child.signalCode &&
			!readFileSync(ledger, "utf8").includes('"waiting"')
		)
			await wait(10);
		child.kill("SIGINT");
	}
	const [status] = await done;
	assert.equal(status, 130, await stderr);
	const output = await stdout;
	assert.ok(!output.includes("late-answer"));
	assert.equal(parse(output).at(-1).outcome, "cancelled");
	assert.ok(read().some((event) => event.type === "stopped"));
	assert.equal(read().at(-1).type, "close");
	if (process.platform !== "win32") {
		const result = spawnSync(
			"python3",
			[
				"-c",
				`import os, pty, subprocess, sys
master, slave = pty.openpty()
try:
    sys.exit(subprocess.run(sys.argv[1:], stdin=slave, timeout=25).returncode)
finally:
    os.close(slave)
    os.close(master)`,
				process.execPath,
				bin,
				"run",
				...orders,
				input,
			],
			{
				encoding: "utf8",
				env,
				timeout: 30000,
			},
		);
		assert.ifError(result.error);
		assert.equal(result.status, 0, result.stderr);
		assert.ok(result.stdout.includes(answer), result.stdout);
	}
	console.log("Command input, outputs, decisions and interruption passed.");
} finally {
	rmSync(home, { recursive: true, force: true });
}
