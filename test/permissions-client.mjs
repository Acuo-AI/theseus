import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { listSessions, previewSession } from "@acuo/theseus/sessions";
import { interactive } from "./terminal-client.mjs";

const project = mkdtempSync(resolve("permission choices "));
const home = mkdtempSync(resolve("permission profile "));
const options = {
	cwd: project,
	env: {
		...process.env,
		HOME: home,
		USERPROFILE: home,
		NO_COLOR: "1",
		MENU_KEY: "private-fixture",
	},
	timeout: 20000,
};
const host = realpathSync("permissions-host.mjs");
const scope = { project, host, directory: join(home, ".theseus", "sessions") };
const executable = resolve("node_modules/@acuo/theseus/.build/cli.js");
const terminal = (...args) => interactive(options, ...args, "--host", host);
const idle = "Ctrl+D to exit.";
const hold = "Put order 218 on hold";
const path = (name) => join(project, name);
const write = (name, body = "") => writeFileSync(path(name), body);
const policy = (choice) => write("policy", choice);
const logged = () =>
	readFileSync(path("log"), "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
const services = () => logged().filter((entry) => entry.event === "service");
const latest = () => {
	const [last] = listSessions(scope);
	const turns = previewSession(scope, last.id);
	assert.doesNotMatch(
		JSON.stringify(turns),
		/secret|private|runId|receipt|grant|revision|callId/,
	);
	return { last, turn: turns.at(-1) };
};
function pipe(status, outcome, effects = 0) {
	const result = spawnSync(
		process.execPath,
		[executable, "run", "--host", host, "--format", "jsonl", hold],
		{
			...options,
			encoding: "utf8",
			input: "/permissions\nAllow once\nprivate credential",
		},
	);
	assert.ifError(result.error);
	assert.equal(result.status, status, result.stderr + result.stdout);
	assert.doesNotMatch(
		result.stdout + result.stderr,
		/private|credential|receipt|grant|revision|runId/,
	);
	const rows = result.stdout
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	assert.equal(rows.at(-1).outcome, outcome);
	assert.equal(rows.at(-1).effects, effects);
	return rows;
}

write("log");
write("permissions.json", JSON.stringify({ hold: "allowed" }));
policy("ask");
const visibility = terminal();
await visibility.see(idle);
writeFileSync(
	join(home, ".theseus", "models.json"),
	JSON.stringify({
		selected: "orders",
		profiles: [
			{
				name: "orders",
				model: "fixture",
				provider: "local",
				url: "http://127.0.0.1:1/v1",
				keyEnv: "MENU_KEY",
				contextTokens: 8192,
				outputTokens: 512,
			},
		],
	}),
);
write(
	"labels",
	JSON.stringify(["private-fixture", "\x1b[2JHold\u202e an\torder"]),
);
await visibility.see("Shown  Check the order's ship date.", "/tools\r");
await visibility.see("Shown  Hold an order");
await visibility.see(idle, "\x1b");
unlinkSync(path("labels"));
await visibility.see("Shown  Check the ship date", "/tools\r");
await visibility.see("Shown  Hold an order");
await visibility.see("hidden from the next request.", "\r");
await visibility.see(idle);
await visibility.see("Hidden  Check the ship date", "/tools\r");
await visibility.see(idle, "\x1b");
await visibility.leave();
assert.deepEqual(logged(), []);
pipe(4, "needs_approval");
assert.deepEqual(logged(), [{ event: "request", tools: ["hold"] }]);
const pending = latest();
assert.deepEqual(pending.turn.approval, {
	description: "Put the order on hold.",
	details: ["order 218"],
});
write("unsafe-review");
const blocked = terminal("resume", pending.last.id);
await blocked.see("Enter to continue.");
await blocked.see("Enter to continue.", "\r");
const review = await blocked.leave();
assert.doesNotMatch(review, /Allow once/);
assert.deepEqual(services(), []);
unlinkSync(path("unsafe-review"));
const restart = terminal("resume", pending.last.id);
await restart.see("Enter to continue.");
await restart.see("order 218", "\r");
await restart.see("> Decline");
await restart.see("Permission was denied.", "\r");
await restart.see(idle);
await restart.leave();
assert.deepEqual(services(), []);
assert.deepEqual(logged().at(-1), { event: "stored", outcome: "denied" });
assert.equal(latest().turn.answer, "Permission was denied.");
const denied = terminal("resume", pending.last.id);
await denied.see("Permission was denied.");
await denied.see(idle);
await denied.leave();
assert.deepEqual(services(), []);

const restore = terminal();
await restore.see(idle);
await restore.see("Hidden  Check the ship date", "/tools\r");
await restore.see("available for the next request.", "\r");
await restore.see(idle);
await restore.leave();
for (const model of ["scripted", "custom"]) {
	write("model", model);
	pipe(4, "needs_approval");
	const waiting = latest();
	const resume = terminal("resume", waiting.last.id);
	await resume.see("Enter to continue.");
	await resume.see("Shown  Hold an order", "/tools\r");
	await resume.see("hidden from the next request.", "\x1b[B\r");
	await resume.see("Enter to continue.");
	await resume.see("Permission was denied.", "\r");
	await resume.see(idle);
	await resume.see("Hidden  Hold an order", "/tools\r");
	await resume.see("available for the next request.", "\x1b[B\r");
	await resume.see(idle);
	assert.doesNotMatch(await resume.leave(), /Allow once/);
	assert.deepEqual(
		logged()
			.filter(({ event }) => event === "model")
			.slice(-2),
		[
			{ event: "model", tools: ["shippingDate", "hold"], outcomes: [] },
			{ event: "model", tools: ["shippingDate"], outcomes: ["denied"] },
		],
	);
	assert.deepEqual(services(), []);
	assert.deepEqual(latest().turn.changes, []);
}
unlinkSync(path("model"));

policy("denied");
const stricter = terminal();
await stricter.see(idle);
await stricter.see("Denied by the host  Hold an order", "/permissions\r");
await stricter.see(idle, "\x1b[B\r");
await stricter.leave();
pipe(5, "denied");
assert.deepEqual(services(), []);
policy("ask");
write("pause");
const waiting = terminal();
await waiting.see(idle);
await waiting.see("order 218", `${hold}\r`);
await waiting.see("> Allow once", "\x1b[B");
waiting.send("\r");
const until = Date.now() + 10000;
while (!existsSync(path("approved"))) {
	assert.ok(Date.now() < until);
	await delay(10);
}
try {
	const review = terminal();
	await review.see(idle);
	await review.see("Needs approval  Hold an order", "/permissions\r");
	await review.see("> Revoke access", "\x1b[B\r");
	await review.see("Access revoked", "\r");
	await review.see(idle);
	await review.leave();
} finally {
	unlinkSync(path("pause"));
}
await waiting.see("Permission was denied.");
await waiting.see(idle);
await waiting.leave();
assert.deepEqual(services(), []);
assert.equal(latest().turn.answer, "Permission was denied.");
policy("allowed");
pipe(5, "denied");
assert.deepEqual(services(), []);
const enable = terminal();
await enable.see(idle);
await enable.see("Access revoked  Hold an order", "/permissions\r");
await enable.see("Use the host's permission", "\x1b[B\r");
await enable.see("Can run now  Hold an order", "\x1b[B\r");
await enable.see(idle);
await enable.leave();
pipe(0, "answered", 1);
assert.deepEqual(services(), [{ event: "service", attempts: 1, changes: 1 }]);
assert.equal(latest().turn.changes.length, 1);

write("stop-after");
pipe(130, "cancelled", 1);
assert.equal(services().length, 2);
assert.equal(latest().turn.changes.length, 1);
unlinkSync(path("stop-after"));
write("lose");
pipe(6, "unresolved");
unlinkSync(path("lose"));
assert.equal(services().length, 3);
const lost = latest();
assert.equal(lost.turn.changes.length, 0);
policy("denied");
const recover = terminal("resume", lost.last.id);
await recover.see("Enter to continue.");
await recover.see("Order 218 is on hold.", "\r");
await recover.see(idle);
await recover.leave();
assert.equal(services().length, 3);
assert.equal(latest().turn.changes.length, 1);

policy("ask");
write("unsafe-description");
pipe(4, "needs_approval");
const protectedHold = latest();
const safeLabel = { description: "Hold this order?", details: ["order 218"] };
assert.deepEqual(protectedHold.turn.approval, safeLabel);
assert.equal(services().length, 3);
const confirm = terminal("resume", protectedHold.last.id);
await confirm.see("Hold this order? (order 218)");
await confirm.see("Enter to continue.");
await confirm.see("Put order 218 on hold?", "\r");
await confirm.see("> Allow once", "\x1b[B");
await confirm.see("Order 218 is on hold.", "\r");
await confirm.see("One change was confirmed.");
await confirm.see(idle);
await confirm.leave();
assert.equal(services().length, 4);
assert.deepEqual(latest().turn.changes, [safeLabel]);
const confirmed = terminal("resume", protectedHold.last.id);
await confirmed.see("One change was confirmed.");
await confirmed.see("Hold this order?");
await confirmed.see(idle);
await confirmed.leave();

policy("allowed");
write("ordinary");
write("stop-after");
const stopped = pipe(130, "cancelled");
assert.match(
	stopped.at(-1).message,
	/Unconfirmed .*Hold this order\?.*order 218/,
);
const unconfirmed = latest();
assert.deepEqual(unconfirmed.turn.changes, []);
assert.deepEqual(unconfirmed.turn.unconfirmed, [safeLabel]);
assert.equal(services().length, 5);
const attempted = terminal("resume", unconfirmed.last.id);
await attempted.see("Unconfirmed");
await attempted.see("order 218");
await attempted.see(idle);
await attempted.leave();

unlinkSync(path("ordinary"));
unlinkSync(path("stop-after"));
unlinkSync(path("unsafe-description"));
write("legacy");
for (const mode of ["defer", "copy", "throw", "exit"]) {
	write("log");
	policy(mode);
	const first = terminal();
	await first.see(idle);
	await first.see("> Decline", `${hold}\r`);
	first.send("\r");
	if (mode === "exit") assert.deepEqual(await first.done, [73, null]);
	else {
		await first.see("Permission was denied.");
		await first.see(idle);
		await first.leave();
	}
	const { last } = latest();
	policy("allowed");
	const resumed = terminal("resume", last.id);
	if (mode === "exit") {
		await resumed.see("Enter to continue.");
		resumed.send("\r");
	}
	await resumed.see("Permission was denied.");
	await resumed.see(idle);
	assert.doesNotMatch(await resumed.leave(), /Allow once/);
	assert.deepEqual(
		logged().filter(({ event }) => event === "owner"),
		[{ event: "owner", order: 218 }],
	);
	assert.deepEqual(services(), []);
	assert.equal(latest().turn.answer, "Permission was denied.");
	assert.deepEqual(latest().turn.changes, []);
}
policy("defer");
const open = terminal();
await open.see(idle);
await open.see("> Decline", `${hold}\r`);
await open.see("Enter to continue.", "\x1b");
await open.leave();
const unanswered = latest();
assert.ok(unanswered.turn.approval);
const stop = terminal("resume", unanswered.last.id);
await stop.see("Enter to continue.");
await stop.see("> Decline", "\r");
await stop.see("Stopped.", "\x03");
await stop.see(idle);
await stop.leave();
assert.ok(latest().turn.stopped);
assert.deepEqual(services(), []);
write("log");
policy("denied");
pipe(5, "denied");
assert.deepEqual(services(), []);
policy("allowed");
pipe(0, "answered", 1);
assert.equal(services().length, 1);
write("restricted");
pipe(5, "denied");
unlinkSync(path("restricted"));
const preferences = terminal();
await preferences.see(idle);
await preferences.see("Needs approval  Hold an order", "/permissions\r");
await preferences.see("> Revoke access", "\x1b[B\r");
await preferences.see("Access revoked", "\r");
await preferences.see(idle);
pipe(5, "denied");
await preferences.see("Access revoked  Hold an order", "/permissions\r");
await preferences.see("> Ask every time", "\x1b[B\r");
await preferences.see("Needs approval  Hold an order", "\r");
await preferences.see(idle);
await preferences.leave();
pipe(4, "needs_approval");
assert.equal(services().length, 1);
for (const mode of ["veto", "defer"]) {
	policy(mode);
	const legacy = terminal();
	await legacy.see(idle);
	await legacy.see("order 218", `${hold}\r`);
	await legacy.see("> Allow once", "\x1b[B");
	if (mode === "defer") {
		await legacy.see("Enter to continue.", "\r");
		policy("ask");
		await legacy.see("order 218", "\r");
		await legacy.see("> Allow once", "\x1b[B");
	}
	await legacy.see(
		mode === "veto" ? "Permission was denied." : "Order 218 is on hold.",
		"\r",
	);
	await legacy.see(idle);
	await legacy.leave();
	assert.equal(services().length, mode === "veto" ? 1 : 2);
	assert.equal(latest().turn.changes.length, Number(mode !== "veto"));
}
assert.deepEqual(
	logged().filter(({ event }) => event === "owner"),
	Array(6).fill({ event: "owner", order: 218 }),
);
console.log(
	"Tool visibility, scoped approvals, withdrawal and independent order evidence passed.",
);
