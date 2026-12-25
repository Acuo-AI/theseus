import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { listSessions, previewSession } from "@acuo/theseus/sessions";
import { interactive } from "./terminal-client.mjs";

const root = mkdtempSync(resolve("studio project "));
const host = realpathSync("mcp-cli-host.mjs");
const profile = join(root, ".theseus");
const scope = { project: root, host, directory: join(profile, "sessions") };
const env = { ...process.env, HOME: root, USERPROFILE: root, NO_COLOR: "1" };
delete env.STUDIO_ALLOW_TEAL;
delete env.STUDIO_LOSE_REPLY;
const options = { cwd: root, env, timeout: 30000 };
const bin = resolve("node_modules/@acuo/theseus/.build/cli.js");
const launch = (...args) =>
	interactive(options, ...args, "--project", ".", "--host", host);
const idle = "Ctrl+D to exit.";
const down = "\x1b[B";
const yes = `${down}\r`;
const blocked =
	/Private|mark":|structuredContent|stderr|STUDIO_ALLOW_TEAL|STUDIO_LOSE_REPLY/;
const rows = (name) =>
	readFileSync(join(root, name), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
const calls = (file = "studio.log") =>
	rows(file).filter((row) => row.method === "tools/call");
const modelStarted = () => existsSync(join(root, "model.log"));
function last() {
	const [{ id }] = listSessions(scope);
	return { id, ...previewSession(scope, id).at(-1) };
}

async function connect(shell, label, mode, log) {
	const command = JSON.stringify(["node", "mcp-cli-server.mjs", mode, log]);
	await shell.see(
		`Connected to ${label}`,
		`/mcp add ${label} stdio ${command}\r`,
	);
	await shell.see("stamp");
	await shell.see("Inspect argument schema", yes);
}

async function enable(shell) {
	await shell.see("Added to /tools.", down + yes);
	await shell.see(idle);
}

function run(prompt, status, effects) {
	const job = spawnSync(
		process.execPath,
		[bin, "run", "--format", "json", "--host", host, prompt],
		{
			...options,
			input: "",
			encoding: "utf8",
		},
	);
	assert.ifError(job.error);
	assert.equal(job.status, status, job.stdout + job.stderr);
	assert.equal(job.stderr, "");
	assert.doesNotMatch(job.stdout, blocked);
	const result = JSON.parse(job.stdout);
	assert.equal(result.effects, effects);
	return result;
}

try {
	for (const file of ["mcp-cli-server.mjs", "mcp-server.mjs"])
		copyFileSync(file, join(root, file));
	const first = interactive(options, "--project", ".");
	await first.see(idle);
	await connect(first, "art", "success", "direct.log");
	await first.see('"color"', "\r");
	await first.see(idle, "\x1b");
	await first.see(
		'Run art / stamp with {"color":"teal"}?',
		'/mcp test art stamp {"color":"teal"}\r',
	);
	await first.see("The server replied.", yes);
	await first.see(idle);
	await first.see("MCP servers", "/mcp\r");
	await first.see("Reconnect and list tools", "\r");
	await first.see("Connected to art", "\r");
	await first.see("Inspect argument schema", yes);
	await enable(first);
	await first.see("art / stamp", "/tools\r");
	await first.see(idle, "\x1b");
	assert.equal(calls("direct.log").length, 1);
	assert.equal(rows("direct.log").at(-1).closed, true);
	assert.equal(existsSync(join(profile, "models.json")), false);
	assert.doesNotMatch(await first.leave(), blocked);

	const shell = launch();
	await shell.see(idle);
	await connect(shell, "art", "success", "studio.log");
	await enable(shell);
	await shell.see("art / stamp", "/tools\r");
	await shell.see(idle, "\x1b");
	await shell.see("Check the arguments", '/mcp test art stamp {"color":1}\r');
	await shell.see(idle);
	await shell.see(
		"Permission denied",
		'/mcp test art stamp {"color":"black"}\r',
	);
	await shell.see(idle);
	const direct = '/mcp test art stamp {"color":"teal"}\r';
	await shell.see("Allow once", direct);
	await shell.see("Permission denied", "\r");
	await shell.see(idle);
	assert.equal(calls().length, 0);
	await shell.see('Run art / stamp with {"color":"teal"}?', direct);
	await shell.see("The server change was verified.", yes);
	await shell.see(idle);
	assert.equal(calls().length, 1);
	assert.equal(modelStarted(), false);
	await shell.see('Run art / stamp with {"color":"gold"}?', "Stamp gold.\r");
	await shell.see("> Allow once", down);
	await shell.see('Run art / stamp with {"color":"teal"}?', "Stamp teal.\r");
	await shell.see("> Decline");
	assert.equal(calls().length, 1);
	await shell.see("Stamped teal.", yes);
	await shell.see("One change was confirmed.");
	await shell.see(idle);
	assert.equal(calls().length, 2);
	assert.doesNotMatch(await shell.leave(), blocked);

	assert.equal(run("Stamp teal.", 4, 0).outcome, "needs_approval");
	assert.equal(calls().length, 2);
	const pending = last();
	assert.match(pending.approval.description, /art.*stamp/);
	const resume = launch("resume", pending.id);
	await resume.see("Enter to continue.");
	await resume.see('Run art / stamp with {"color":"teal"}?', "\r");
	await resume.see("Stamped teal.", yes);
	await resume.see(idle);
	assert.doesNotMatch(await resume.leave(), blocked);
	assert.equal(calls().length, 3);

	env.STUDIO_ALLOW_TEAL = "1";
	assert.equal(run("Stamp teal.", 0, 1).answer, "Stamped teal.");
	assert.equal(run("Stamp gold.", 4, 0).outcome, "needs_approval");
	assert.equal(calls().length, 4);
	env.STUDIO_LOSE_REPLY = "1";
	assert.equal(run("Stamp teal.", 6, 0).outcome, "unresolved");
	delete env.STUDIO_LOSE_REPLY;
	assert.equal(calls().length, 5);
	const recovery = launch("resume", last().id);
	await recovery.see("Enter to continue.");
	await recovery.see("Stamped teal.", "\r");
	await recovery.see(idle);
	assert.doesNotMatch(await recovery.leave(), blocked);
	assert.equal(calls().length, 5);

	env.STUDIO_LOSE_REPLY = "1";
	assert.equal(run("Stamp teal.", 6, 0).outcome, "unresolved");
	delete env.STUDIO_LOSE_REPLY;
	const interrupted = last().id;
	assert.equal(calls().length, 6);

	const stop = launch();
	await stop.see(idle);
	await connect(stop, "slow", "cancel", "slow.log");
	await enable(stop);
	await stop.see("Allow once", "Stamp teal on slow.\r");
	stop.send(yes);
	const limit = AbortSignal.timeout(options.timeout);
	while (!calls("slow.log").length) {
		limit.throwIfAborted();
		await delay(10);
	}
	await stop.see("Stopped.", "\x03");
	await stop.see(idle);
	assert.equal(calls("slow.log").length, 1);
	assert.equal(rows("slow.log").at(-1).closed, true);
	await stop.see("art / stamp", "/permissions\r");
	await stop.see("Revoke access", "\r");
	await stop.see("Access revoked", "\r");
	await stop.see(idle);
	assert.doesNotMatch(await stop.leave(), blocked);
	assert.equal(run("Stamp teal.", 5, 0).outcome, "denied");
	const remove = launch();
	await remove.see(idle);
	await remove.see("MCP servers", "/mcp\r");
	await remove.see("Remove connection", "\r");
	await remove.see("Removed art.", yes);
	await remove.see(idle);
	assert.doesNotMatch(await remove.leave(), blocked);
	const before = rows("studio.log");
	const disconnected = launch("resume", interrupted);
	await disconnected.see("Enter to continue.");
	await disconnected.see("Stamped teal.", "\r");
	await disconnected.see("One change was confirmed.");
	await disconnected.see(idle);
	assert.doesNotMatch(await disconnected.leave(), blocked);
	assert.equal(run("Stamp teal.", 0, 0).answer, "The stamp is unavailable.");
	assert.deepEqual(rows("studio.log"), before);
	assert.equal(calls().length, 6);
	for (const call of calls()) {
		assert.equal(call.params.name, "stamp");
		assert.deepEqual(call.params.arguments, { color: "teal" });
	}
	const marks = rows("studio.log").filter((row) => row.stamps);
	assert.equal(marks.length, 6);
	assert.equal(new Set(marks.map((row) => row.stamps[0].mark)).size, 6);
	assert.equal(rows("studio.log").at(-1).closed, true);
	assert.doesNotMatch(JSON.stringify(rows("model.log")), blocked);
	assert.equal(existsSync(join(profile, "models.json")), false);
	console.log("MCP discovery, approval, script, recovery and Stop passed.");
} finally {
	rmSync(root, { recursive: true, force: true });
}
