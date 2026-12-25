import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { join, resolve } from "node:path";
import { interactive } from "./terminal-client.mjs";

const launch = mkdtempSync(resolve("first launch "));
const env = {
	...process.env,
	HOME: launch,
	USERPROFILE: launch,
	TERM: "xterm-256color",
	COLORTERM: "truecolor",
	COLORFGBG: "15;0",
};
delete env.NO_COLOR;
delete env.FORCE_COLOR;
const options = { cwd: launch, env, timeout: 15000, killSignal: "SIGKILL" };
const command = resolve("node_modules/@acuo/theseus/.build/cli.js");
const invoke = (args, input = "") =>
	spawnSync(process.execPath, [command, ...args], {
		...options,
		input,
		encoding: "utf8",
	});
const welcome = "Try Theseus without a model";
const model = "Connect a model";
const project = "Open an existing project";
const idle = "Ctrl+D to exit.";
const down = "\x1b[B";
const escapeKey = "\x1b";
const file = join(launch, ".theseus", "models.json");
const offline = invoke(["doctor"]);
assert.equal(offline.status, 0, offline.stderr);
assert.match(offline.stdout, /demo offline/);
assert.equal(existsSync(join(launch, ".theseus")), false);
for (const args of [
	[],
	["run"],
	["resume"],
	["--help"],
	["doctor", "--help"],
]) {
	const result = invoke(args, "Question");
	assert.ok([0, 2, 3].includes(result.status));
	assert.doesNotMatch(
		result.stdout + result.stderr,
		/Try Theseus without a model/,
	);
}

for (const settings of [
	{ color: true },
	{ NO_COLOR: "1" },
	{ COLORFGBG: "0;15" },
	{ TEST_TERMINAL_COLUMNS: "39", color: true },
]) {
	const { color, ...extra } = settings;
	const client = interactive({ ...options, env: { ...env, ...extra } });
	await client.see(welcome);
	await client.see(model);
	await client.see(project);
	const output = await client.leave();
	assert.equal(output.includes("_______ _"), !extra.TEST_TERMINAL_COLUMNS);
	if (extra.TEST_TERMINAL_COLUMNS) assert.match(output, /Theseus/);
	for (const code of ["48;2;9;9;9m", "38;2;255;255;255m", "38;2;255;219;34m"])
		assert.equal(output.includes(code), !!color);
}

const damaged = join(
	mkdtempSync(resolve("incomplete installation ")),
	"node_modules",
	"@acuo",
	"theseus",
);
const executable = join(damaged, ".build", "cli.js");
mkdirSync(join(damaged, ".build"), { recursive: true });
for (const name of ["cli", "commands", "doctor", "first-launch"]) {
	copyFileSync(
		resolve("node_modules/@acuo/theseus/.build", `${name}.js`),
		join(damaged, ".build", `${name}.js`),
	);
}
function checkDamage(expected) {
	const result = spawnSync(process.execPath, [executable, "doctor"], {
		...options,
		encoding: "utf8",
	});
	assert.equal(result.status, 3);
	assert.match(result.stderr, expected);
	assert.doesNotMatch(result.stderr, /stack|node:|private/);
}
checkDamage(/missing or incomplete.*npm ci/);
const manifest = join(damaged, "package.json");
writeFileSync(
	manifest,
	JSON.stringify({ type: "module", name: "private", version: "1" }),
);
checkDamage(/doesn't match.*npm ci/);
copyFileSync(resolve("node_modules/@acuo/theseus/package.json"), manifest);
checkDamage(/missing or incomplete.*npm ci/);

const client = interactive(options);
await client.see(welcome);
await client.see("> Connect a model", down);
await client.see("OpenRouter", "\r");
await client.see(welcome, escapeKey);
assert.equal(existsSync(file), false);
await client.see("> Open an existing project", down + down);
await client.see("trusted host file", "\r");
await client.see("couldn't open", "missing.mjs\r");
for (const stop of ["\x03", escapeKey]) {
	await client.see("Enter to continue. Esc to go back.");
	const name = stop === escapeKey ? "escape" : "interrupt";
	const marker = join(launch, name);
	writeFileSync(
		join(launch, name + ".mjs"),
		`import { writeFileSync } from "node:fs";
export function createHost() {
  writeFileSync(${JSON.stringify(marker)}, String(process.pid));
  setInterval(() => {}, 1000);
  return new Promise(() => {});
}`,
	);
	await client.see("Ctrl+C to stop.", name + ".mjs\r");
	const deadline = AbortSignal.timeout(options.timeout);
	while (!existsSync(marker) || !readFileSync(marker, "utf8"))
		await delay(10, undefined, { signal: deadline });
	const worker = Number(readFileSync(marker, "utf8"));
	await client.see("Stopped. Choose a host file", stop);
	assert.ok(worker > 0);
	assert.throws(() => process.kill(worker, 0), { code: "ESRCH" });
}
await client.see(welcome, escapeKey);
await client.leave();
assert.equal(existsSync(join(launch, ".theseus", "projects")), false);

const chosen = join(launch, "orders project");
mkdirSync(chosen);
const host = join(chosen, "my orders.mjs");
copyFileSync(resolve("orders.mjs"), host);
const prompt = "When does order 218 ship?";
const answer = "Order 218 ships on May 12.";
const keyboardHome = mkdtempSync(resolve("fast input "));
const keyboard = interactive(
	{
		...options,
		env: { ...env, HOME: keyboardHome, USERPROFILE: keyboardHome },
	},
	"--host",
	host,
);
await keyboard.see(idle);
await keyboard.see("Choose a tool to show or hide", "/tools\r");
await keyboard.see("Tool permissions", "\x1b/permissions\r");
await keyboard.see(idle, escapeKey);
await keyboard.see("> Decline", "Hold order 218\r");
await keyboard.see("Waiting for permission.", "\x1b/inspect\r");
await keyboard.see("0 attempts");
await keyboard.see("Enter to continue.", escapeKey);
await keyboard.see("> Decline", "\r");
await keyboard.see("Permission was denied.", "\r");
await keyboard.see(idle);
await keyboard.leave();

const first = interactive(options);
await first.see(welcome);
await first.see("trusted host file", `${down + down}\r`);
await first.see(idle, "orders project/my orders.mjs\r");
await first.see(answer, `${prompt}\r`);
await first.see(idle);
await first.leave();
const next = interactive(options);
await next.see(idle);
await next.see(answer, `${prompt}\r`);
await next.see(idle);
assert.ok(!(await next.leave()).includes(welcome));
const resumed = interactive(options, "resume");
await resumed.see(prompt);
await resumed.see(answer, "\r");
await resumed.see(idle);
await resumed.leave();
renameSync(host, join(chosen, "moved.mjs"));
assert.equal(invoke(["doctor"]).status, 3);
const moved = interactive(options);
await moved.see("saved project");
await moved.see(welcome);
await moved.see("OpenRouter", down + "\r");
await moved.see(welcome, escapeKey);
await moved.leave();
renameSync(join(chosen, "moved.mjs"), host);
assert.equal(invoke(["doctor"]).status, 0);

const scratch = mkdtempSync(resolve("other project "));
const standalone = { ...options, cwd: scratch };
const calls = [];
const server = createServer((request, reply) => {
	calls.push([request.method, request.url]);
	reply.end(JSON.stringify({ data: [{ id: "local" }] }));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
	const link = interactive(standalone);
	await link.see(welcome);
	await link.see("OpenRouter", `${down}\r`);
	const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
	await link.see(
		"will use lamp",
		`/model add lamp local local --url ${endpoint}\r`,
	);
	await link.see(idle);
	await link.leave();
	const saved = readFileSync(file);
	const configured = interactive(standalone);
	await configured.see(idle);
	assert.ok(!(await configured.leave()).includes(welcome));
	assert.deepEqual(calls, [["GET", "/v1/models"]]);
	assert.deepEqual(readFileSync(file), saved);
	const delegated = invoke(["doctor", "--host", host, "--model", "lamp"]);
	assert.equal(delegated.status, 0, delegated.stderr);
	assert.match(delegated.stdout, /host controls model/);
	assert.deepEqual(calls, [["GET", "/v1/models"]]);
	renameSync(host, join(chosen, "moved.mjs"));
	const replace = interactive(options);
	await replace.see("saved project");
	await replace.see(welcome);
	await replace.see("Choose a model", down + "\r");
	await replace.see("will use lamp", "\r");
	await replace.see(idle);
	await replace.leave();
	const back = interactive(options);
	await back.see(idle);
	assert.ok(!(await back.leave()).includes(welcome));
	assert.deepEqual(calls, [
		["GET", "/v1/models"],
		["GET", "/v1/models"],
	]);
} finally {
	server.close();
}
writeFileSync(file, "broken");
const demo = interactive(standalone);
await demo.see(welcome);
await demo.see("Scripted notebook", "\r");
await demo.see("> Decline");
await demo.see("Permission was denied.", "\r");
await demo.finish(5);
assert.equal(readFileSync(file, "utf8"), "broken");
console.log(
	"First launch, saved choices, offline access and diagnostics passed.",
);
