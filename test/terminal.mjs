import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	writeFileSync,
	readFileSync,
	realpathSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { listSessions, openSession } from "@acuo/theseus/sessions";

const project = mkdtempSync(resolve("terminal project "));
const host = realpathSync("terminal-host.mjs");
const executable = resolve("node_modules/@acuo/theseus/.build/cli.js");
const env = {
	...process.env,
	HOME: project,
	USERPROFILE: project,
	NO_COLOR: "1",
};
const options = { cwd: project, env, encoding: "utf8", timeout: 15000 };
const saved = () =>
	listSessions({
		host,
		project,
		directory: join(project, ".theseus", "sessions"),
	});
const pipe = spawnSync(process.execPath, [executable, "--host", host], {
	...options,
	input: "/new\n",
});
assert.equal(pipe.status, 2);
assert.equal(pipe.stdout, "");
assert.match(pipe.stderr, /theseus run/);
for (const args of [
	["--bogus"],
	["--host", host, "--host", host],
	["resume", "one", "two"],
]) {
	const error = spawnSync(process.execPath, [executable, ...args], options);
	assert.equal(error.status, 2);
	assert.equal(error.stdout, "");
	assert.match(error.stderr, /--help/);
}
assert.deepEqual(saved(), []);

const emulate = [
	"process.stdin.isTTY=true",
	"process.stdout.isTTY=true",
	"process.stdout.rows=24",
	"process.stdout.columns=80",
	"process.stdin.setRawMode=raw=>process.stdin.isRaw=raw",
].join(";");
function launch(...args) {
	const worker = spawn(
		process.execPath,
		[
			"--import",
			`data:text/javascript,${encodeURIComponent(emulate)}`,
			executable,
			...args,
			"--host",
			"../terminal-host.mjs",
		],
		options,
	);
	let screen = "",
		errors = "",
		from = 0;
	worker.stdout.setEncoding("utf8").on("data", (value) => (screen += value));
	worker.stderr.on("data", (value) => (errors += value));
	const done = once(worker, "close");
	const send = (value) => worker.stdin.write(value);
	async function see(value, keys) {
		if (keys) send(keys);
		while (!screen.slice(from).includes(value)) {
			assert.ok(
				worker.exitCode === null && worker.signalCode === null,
				"Missing " +
					value +
					" in " +
					stripVTControlCharacters(screen.slice(from)) +
					" " +
					errors,
			);
			await delay(10);
		}
		from = screen.indexOf(value, from) + value.length;
	}
	async function leave(status = 0) {
		if (!status) send("\x04");
		const [code] = await done;
		assert.equal(code, status, errors);
		assert.doesNotMatch(screen, /private|Obsolete reply/);
		assert.ok(!screen.includes("\x1b[33m"));
		assert.ok(screen.endsWith("\x1b[?2004l\x1b[?25h\x1b[?1049l"));
		assert.equal(errors.length > 0, status !== 0, errors);
		return screen;
	}
	return { see, leave, send };
}

const idle = "Ctrl+D to exit.";
const first = launch();
await first.see(idle);
await first.see("/sessions  Ctrl+S", "/help\r");
await first.see(idle, "\r");
await first.see("> /new", "\x1b[200~/new\r\n🐯\x1b[201~");
assert.deepEqual(saved(), []);
await first.see('Received "/new\\n🐯"', "\r");
await first.see(idle);
await first.see("Draft in flight.", "wait\r");
await first.see("Stopped.", "\x03");
await first.see(idle);
await first.see('Received "red\\nkite"', "red\nkitx\x7fe\r");
await first.see(idle);
const firstScreen = await first.leave();
assert.equal(firstScreen.split('Received "red\\nkite"').length, 2);
const session = openSession({
	host,
	project,
	directory: join(project, ".theseus", "sessions"),
	id: saved()[0].id,
});
assert.deepEqual(
	session.history().map((message) => message.content),
	["/new\n🐯", 'Received "/new\\n🐯"', "red\nkite", 'Received "red\\nkite"'],
);
session.close();

const second = launch("resume");
await second.see("Conversations, newest first");
await second.see('Received "red\\nkite"', "\r");
await second.see("First input was /new", "follow\r");
await second.see(idle);
await second.see(idle, "/new\r");
await second.see("First input was absent", "follow\r");
await second.see(idle);
await second.see("Conversations, newest first", "/sessions\r");
await second.see('Received "red\\nkite"', "\x1b[B\r");
await second.leave();
assert.equal(saved().length, 2);

const pending = launch();
await pending.see(idle);
await pending.see("Hold this order?", "notebook\r");
await pending.see("order 218");
await pending.see("> Decline");
await pending.see("Enter to continue.", "\x1b");
await pending.leave();
assert.ok(!existsSync(join(project, "receipt")));
assert.equal(saved()[0].lastAnswer, undefined);
const continued = launch("resume", "notebook");
await continued.see("Enter to continue.");
assert.ok(!existsSync(join(project, "receipt")));
await continued.see("> Decline", "\r");
await continued.see("Order held.", "\x1b[B\r");
await continued.see(idle);
await continued.leave();
assert.ok(existsSync(join(project, "receipt")));

const denied = launch();
await denied.see(idle);
await denied.see("> Decline", "notebook\r");
await denied.see("Permission was denied.", "\r");
await denied.see(idle);
await denied.leave();
const ambiguous = launch("resume", "notebook");
await ambiguous.see("Conversations, newest first");
await ambiguous.see("> notebook / Permission was denied.");
await ambiguous.see("notebook / Order held.");
await ambiguous.see("> notebook / Order held.", "\x1b[B");
await ambiguous.see("Order held.", "\r");
await ambiguous.see(idle);
await ambiguous.leave();
assert.equal(saved().length, 4);
const failure = launch();
await failure.see(idle);
await failure.see("The request failed.", "broken\r");
await failure.see("Enter to continue.");
await failure.leave();
const other = join(project, "other project");
mkdirSync(other);
const missing = launch("resume", "notebook", "--project", other);
await missing.leave(3);
const isolated = launch("--project", "./other project");
await isolated.see(idle);
await isolated.see("First input was absent", "follow\r");
await isolated.see(idle);
await isolated.leave();
assert.equal(saved().length, 5);

const missingProject = launch("--project", "./unknown project");
await missingProject.leave(3);
const unavailableModel = launch("--model", "missing");
await unavailableModel.see(idle);
await unavailableModel.see("Choose a model supported by this host.", "hello\r");
await unavailableModel.see(idle);
await unavailableModel.leave();
assert.equal(saved().length, 5);

const cancelled = launch();
await cancelled.see(idle);
await cancelled.see("> Decline", "notebook\r");
await cancelled.see("Stopped.", "\x03");
await cancelled.see(idle);
await cancelled.leave();
function latest() {
	const { id } = saved()[0];
	const record = JSON.parse(
		readFileSync(join(project, `${id}.journal`), "utf8"),
	);
	const conversation = openSession({
		host,
		project,
		directory: join(project, ".theseus", "sessions"),
		id,
	});
	try {
		return {
			entries: record.entries,
			history: conversation.history(),
			turn: conversation.lastTurn(),
		};
	} finally {
		conversation.close();
	}
}
const mixed = launch();
await mixed.see(idle);
await mixed.see("order 219", "pair\r");
await mixed.see("order 220", "\x1b[B\r");
await mixed.see("Permission was denied.", "\r");
await mixed.see("One change was confirmed.");
await mixed.see(idle);
await mixed.leave();
const decisions = latest();
assert.deepEqual(
	decisions.entries.map((entry) => entry.result.outcome.kind),
	["effect", "denied"],
);
assert.deepEqual(
	decisions.history.map((message) => message.content),
	["pair", "Permission was denied."],
);
assert.equal(decisions.turn.status, "answered");
const undecided = launch();
await undecided.see(idle);
await undecided.see("order 219", "pair\r");
await undecided.see("order 220", "\r");
await undecided.see("Approval is still needed.", "\x1b");
await undecided.see("Enter to continue.");
await undecided.leave();
assert.deepEqual(latest().history, []);
const decide = launch("resume", saved()[0].id);
await decide.see("Enter to continue.");
await decide.see("order 220", "\r");
await decide.see("Permission was denied.", "\x1b[B\r");
await decide.see("One change was confirmed.");
await decide.see(idle);
const continuedScreen = await decide.leave();
assert.ok(!continuedScreen.includes("order 219"));
assert.deepEqual(
	latest().entries.map((entry) => entry.result.outcome.kind),
	["denied", "effect"],
);
const partial = launch();
await partial.see(idle);
await partial.see("order 219", "pair\r");
await partial.see("order 220", "\x1b[B\r");
await partial.see("Stopped.", "\x03");
await partial.see("One change was confirmed.");
await partial.see(idle);
await partial.leave();
const evidence = latest();
assert.deepEqual(
	evidence.entries.map((entry) => entry.kind),
	["stored", "ready"],
);
assert.equal(evidence.entries[0].result.outcome.kind, "effect");
assert.equal(evidence.turn.status, "cancelled");
assert.deepEqual(evidence.history, []);
assert.equal(saved()[0].lastAnswer, undefined);
writeFileSync(join(project, "delay"), "");
const stopped = launch();
await stopped.see(idle);
await stopped.see("> Decline", "notebook\r");
stopped.send("\x1b[B\r");
const effect = join(project, "late-effect");
for (let i = 0; i < 500 && !existsSync(effect); i++) await delay(10);
assert.ok(existsSync(effect));
await stopped.see("Stopped.", "\x03");
await stopped.see("One change was confirmed.");
await stopped.see(idle);
const afterStop = await stopped.leave();
assert.ok(existsSync(effect));
assert.ok(!afterStop.includes("Order held."));
const reopened = launch("resume", saved()[0].id);
await reopened.see("Stopped.");
await reopened.see(idle);
await reopened.leave();

if (process.platform !== "win32")
	execFileSync("python3", ["terminal.py"], {
		stdio: "inherit",
		timeout: 60000,
	});
console.log(
	"Interactive editing, Stop, approvals and session selection passed.",
);
