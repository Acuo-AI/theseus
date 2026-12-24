import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	writeFileSync,
	readFileSync,
	readdirSync,
	statSync,
	realpathSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import {
	listSessions,
	openSession,
	previewSession,
} from "@acuo/theseus/sessions";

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
const launch = (...args) => start("../terminal-host.mjs", ...args);
function start(modulePath, ...args) {
	return startIn(options, modulePath, ...args);
}
function startIn(location, modulePath, ...args) {
	const worker = spawn(
		process.execPath,
		[
			"--import",
			`data:text/javascript,${encodeURIComponent(emulate)}`,
			executable,
			...args,
			"--host",
			modulePath,
		],
		location,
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
		assert.doesNotMatch(screen, /private|786501|Obsolete reply/);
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
			transcript: conversation.transcript(),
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
const waiting = launch();
await waiting.see(idle);
await waiting.see("order 219", "pair\r");
await waiting.see("Enter to continue.", "\x1b");
await waiting.leave();
const pair = launch("resume", "pair");
await pair.see("> pair / Needs approval (order 219)");
await pair.see("pair / Stopped. / Confirmed “Hold this order?” (order 219)");
await pair.see("Approval is still needed.", "\t");
await pair.see("order 219");
await pair.see("> pair / Needs approval (order 219)", "\x1b");
await pair.see("Enter to continue.", "\r");
await pair.leave();
assert.equal(latest().entries[0].kind, "ready");

const archive = launch();
await archive.see(idle);
await archive.see("order 219", "pair\r");
await archive.see("order 220", "\x1b[B\r");
await archive.see("One change was confirmed.", "\x1b");
await archive.see("Enter to continue.");
const partialId = saved()[0].id;
await archive.see(idle, "/new\r");
await archive.see("order 219", "pair\r");
await archive.see("Enter to continue.", "\x1b");
const earlier =
	"pair / Needs approval (order 220) / Confirmed “Hold this order?” (order 219)";
const untouched = "pair / Needs approval (order 219)";
await archive.see(untouched, "/sessions pair\r");
await archive.see(earlier);
await archive.see(`> ${earlier}`, "\x1b[B");
await archive.see("One change was confirmed.", "\t");
await archive.see("order 219");
await archive.see("Approval is still needed.");
await archive.see("order 220");
await archive.see(`> ${earlier}`, "\x1b");
await archive.leave();

const otherPair = launch("resume", "pair");
await otherPair.see(`> ${untouched}`);
await otherPair.see(earlier);
await otherPair.see(`> ${earlier}`, "\x1b[B");
await otherPair.see("One change was confirmed.", "\r");
await otherPair.see("order 219");
await otherPair.see("Approval is still needed.");
await otherPair.see("order 220");
await otherPair.see("Enter to continue.");
await otherPair.see("order 220", "\r");
await otherPair.see("Enter to continue.", "\x1b");
await otherPair.leave();
const heldSession = openSession({
	host,
	project,
	directory: join(project, ".theseus", "sessions"),
	id: partialId,
});
try {
	const [turn] = heldSession.transcript();
	assert.deepEqual(heldSession.history(), []);
	assert.deepEqual(turn.approval.details, ["order 220"]);
	assert.equal(turn.changes.length, 1);
	assert.deepEqual(turn.changes, [
		{ description: "Hold this order?", details: ["order 219"] },
	]);
	assert.doesNotMatch(
		JSON.stringify(turn),
		/private|786501|receipt|runId|callId/,
	);
	const state = JSON.parse(
		readFileSync(join(project, `${partialId}.json`), "utf8"),
	);
	heldSession.recordActivity("other", state.revision, {
		changes: ["wrong", "more"],
	});
	heldSession.recordActivity(state.runId, state.revision - 1, {
		changes: ["wrong", "more"],
	});
	assert.deepEqual(heldSession.transcript(), [turn]);
} finally {
	heldSession.close();
}
const resolvePair = launch("resume", partialId);
await resolvePair.see("Enter to continue.");
await resolvePair.see("order 220", "\r");
await resolvePair.see("2 changes were confirmed.", "\x1b[B\r");
await resolvePair.see(idle);
await resolvePair.leave();
const results = JSON.parse(
	readFileSync(join(project, `${partialId}.journal`), "utf8"),
);
assert.deepEqual(
	results.entries.map((item) => item.kind),
	["stored", "stored"],
);
assert.deepEqual(
	results.entries.map((item) => item.result.call.arguments.order),
	[219, 220],
);
const parcel = launch();
await parcel.see(idle);
await parcel.see("shipping method Express", "parcel\r");
await parcel.see("Enter to continue.", "\x1b");
await parcel.leave();
assert.doesNotMatch(JSON.stringify(latest().transcript), /private|786501/);

const matching = launch();
await matching.see(idle);
for (const color of ["red", "blue"]) {
	for (const input of ["same", color, "done"]) {
		await matching.see(`Received "${input}"`, `${input}\r`);
		await matching.see(idle);
	}
	if (color === "red") await matching.see(idle, "/new\r");
}
await matching.see("> same / done / blue", "/sessions\r");
await matching.see("same / done / red");
await matching.see('Received "blue"', "\t");
await matching.see("> same / done / blue", "\x1b");
await matching.see('Received "red"', "\x1b[B\r");
await matching.see(idle);
await matching.leave();
const same = launch("resume", "same");
await same.see("> same / done / blue");
await same.see("same / done / red");
await same.see("> same / done / red", "\x1b[B");
await same.see('Received "red"', "\t");
await same.see("> same / done / red", "\x1b");
await same.see('Received "red"', "\r");
await same.see(idle);
await same.leave();

const scripts = mkdtempSync(resolve("scripts "));
const scope = {
	host,
	project: scripts,
	directory: join(scripts, ".theseus", "sessions"),
};
const isolatedOptions = {
	...options,
	cwd: scripts,
	env: { ...env, HOME: scripts, USERPROFILE: scripts },
};
writeFileSync(join(scripts, "preapproved"), "");
const runScript = (format) => {
	const result = spawnSync(
		process.execPath,
		[executable, "run", "--host", host, "--format", format],
		{ ...isolatedOptions, input: "pair" },
	);
	assert.ifError(result.error);
	assert.equal(result.status, 4, result.stderr + result.stdout);
	assert.doesNotMatch(
		result.stdout + result.stderr,
		/private|786501|receipt|hidden|memo/i,
	);
	if (format === "text") assert.match(result.stderr, /Approval is required/);
	else {
		const last = JSON.parse(result.stdout.trim().split("\n").at(-1));
		assert.equal(last.outcome, "needs_approval");
		assert.equal(last.effects, 1);
	}
	const [{ id }] = listSessions(scope);
	const turns = previewSession(scope, id);
	const reopened = openSession({ ...scope, id });
	try {
		assert.deepEqual(reopened.transcript(), turns);
		assert.deepEqual(reopened.history(), []);
	} finally {
		reopened.close();
	}
	const [turn] = turns;
	const shipped = existsSync(join(scripts, "ship"));
	const action = shipped ? "Ship this order?" : "Hold this order?";
	assert.deepEqual(turn.approval, {
		description: "Hold this order?",
		details: ["order 220"],
	});
	assert.deepEqual(turn.changes, [
		{ description: action, details: ["order 219"] },
	]);
	const receipt = JSON.parse(
		readFileSync(join(scripts, `${id}.219.effect`), "utf8"),
	);
	assert.equal(
		receipt.call.name,
		shipped ? "privateDispatch" : "privateToolName",
	);
	assert.ok(!existsSync(join(scripts, `${id}.220.effect`)));
	return id;
};
const savedHold = runScript("text");
runScript("json");
writeFileSync(join(scripts, "ship"), "");
const savedShip = runScript("jsonl");
const [folder] = readdirSync(scope.directory);
const activity = new DatabaseSync(
	join(scope.directory, folder, "sessions.sqlite"),
);
try {
	const rows = activity
		.prepare("SELECT session,approval,changes FROM activity")
		.all();
	assert.equal(rows.length, 3);
	for (const row of rows) {
		assert.doesNotMatch(
			row.approval + row.changes,
			/private|786501|receipt|hidden|memo/i,
		);
		assert.match(row.approval, /Hold this order\?.*order 220/);
		assert.match(
			row.changes,
			row.session === savedShip
				? /Ship this order\?.*order 219/
				: /Hold this order\?.*order 219/,
		);
	}
	activity
		.prepare("UPDATE activity SET approval=?,changes=? WHERE session=?")
		.run(
			JSON.stringify({
				description: "Hold this order?",
				details: ["hidden privateGrant"],
			}),
			JSON.stringify(["hidden privateGrant"]),
			savedHold,
		);
	activity.exec("ALTER TABLE activity DROP COLUMN unconfirmed");
} finally {
	activity.close();
}
const legacy = previewSession(scope, savedHold);
assert.doesNotMatch(JSON.stringify(legacy), /private|hidden/);
assert.equal(legacy[0].changes.length, 1);
assert.equal(legacy[0].approval.description, "Hold this order?");
for (const [id, description] of [
	[savedShip, "Ship this order?"],
	[savedHold, "Hold this order?"],
]) {
	const savedRun = startIn(isolatedOptions, host, "resume", id);
	await savedRun.see("One change was confirmed.");
	await savedRun.see("Enter to continue.");
	await savedRun.see("order 220", "\r");
	await savedRun.see("Enter to continue.", "\x1b");
	await savedRun.leave();
	const [turn] = previewSession(scope, id);
	assert.deepEqual(turn.approval, {
		description: "Hold this order?",
		details: ["order 220"],
	});
	assert.deepEqual(turn.changes, [{ description, details: ["order 219"] }]);
	assert.ok(!existsSync(join(scripts, `${id}.220.effect`)));
}

function profile(...flags) {
	const home = mkdtempSync(resolve("decisions "));
	for (const flag of flags) writeFileSync(join(home, flag), "");
	const location = {
		...options,
		cwd: home,
		env: { ...env, HOME: home, USERPROFILE: home },
	};
	const selection = {
		host,
		project: home,
		directory: join(home, ".theseus", "sessions"),
	};
	function last() {
		const [{ id }] = listSessions(selection);
		const turns = previewSession(selection, id);
		const [folder] = readdirSync(selection.directory);
		const db = new DatabaseSync(
			join(selection.directory, folder, "sessions.sqlite"),
			{ readOnly: true },
		);
		try {
			const rows = db
				.prepare(
					"SELECT approval,changes,unconfirmed FROM activity WHERE session=?",
				)
				.all(id);
			assert.doesNotMatch(
				JSON.stringify({ turns, rows }),
				/Ship this order|private|786501|receipt|hidden|memo/i,
			);
		} finally {
			db.close();
		}
		const current = openSession({ ...selection, id });
		try {
			assert.deepEqual(current.transcript(), turns);
			return { id, turn: turns[0], history: current.history() };
		} finally {
			current.close();
		}
	}
	return { home, location, last };
}
const holdLabel = (order) => ({
	description: "Hold this order?",
	details: [`order ${order}`],
});
for (const ordinary of [true, false]) {
	const flags = ordinary ? ["ordinary"] : [];
	for (const when of ["stop-before", "stop-after"]) {
		const attempted = when === "stop-after";
		const confirmed = attempted && !ordinary;
		const pending = attempted && ordinary;
		const { home, location, last } = profile(
			...flags,
			"titled",
			"snapshot",
			"preapproved",
			when,
		);
		for (const format of ["text", "json", "jsonl"]) {
			const result = spawnSync(
				process.execPath,
				[executable, "run", "--host", host, "--format", format],
				{ ...location, input: "pair" },
			);
			assert.ifError(result.error);
			assert.equal(result.status, 130, result.stderr + result.stdout);
			assert.doesNotMatch(
				result.stderr + result.stdout,
				/private|786501|receipt|hidden|memo|Ship this order|Order held/i,
			);
			assert.equal(
				(result.stderr + result.stdout).includes("Unconfirmed"),
				pending,
			);
			if (format === "text") {
				assert.equal(result.stdout, "");
				assert.match(result.stderr, /Stopped/);
			} else {
				const records = result.stdout
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				const final = records.at(-1);
				assert.equal(final.outcome, "cancelled");
				assert.equal(final.effects, Number(confirmed));
				assert.equal(
					records.filter((item) => item.type === "verified").length,
					Number(confirmed && format === "jsonl"),
				);
				assert.equal(final.message.includes("order 219"), pending);
			}
			const { id, turn, history } = last();
			assert.ok(turn.stopped);
			assert.deepEqual(history, []);
			assert.equal(turn.approval, undefined);
			assert.deepEqual(turn.changes, confirmed ? [holdLabel(219)] : []);
			assert.deepEqual(turn.unconfirmed, pending ? [holdLabel(219)] : []);
			assert.equal(existsSync(join(home, `${id}.219.effect`)), attempted);
			assert.ok(!existsSync(join(home, `${id}.220.effect`)));
		}
		assert.equal(readFileSync(join(home, "discoveries"), "utf8"), "xxx");
		const reopened = startIn(location, host, "resume", last().id);
		await reopened.see("Stopped.");
		if (attempted)
			await reopened.see(
				confirmed ? "One change was confirmed." : "Unconfirmed",
			);
		await reopened.see(idle);
		const screen = await reopened.leave();
		assert.equal(screen.includes("order 219"), attempted);
		assert.equal(screen.includes("One change was confirmed."), confirmed);
	}
	const { home, location, last } = profile(
		...flags,
		"delay",
		"titled",
		"snapshot",
	);
	const attempt = startIn(location, host);
	await attempt.see(idle);
	await attempt.see("Hold this order?", "notebook\r");
	await attempt.see("order 218");
	await attempt.see("> Decline");
	attempt.send("\x1b[B\r");
	const receipt = join(home, "late-effect");
	for (let i = 0; i < 500 && !existsSync(receipt); i++) await delay(10);
	assert.ok(existsSync(receipt));
	await attempt.see("Stopped.", "\x03");
	await attempt.see(ordinary ? "Unconfirmed" : "One change was confirmed.");
	await attempt.see("order 218");
	await attempt.see(idle);
	await attempt.see('Received "next"', "next\r");
	await attempt.see(idle);
	const final = await attempt.leave();
	assert.doesNotMatch(final, /Ship this order|Order held/);
	const { id, turn, history } = last();
	assert.deepEqual(turn.changes, ordinary ? [] : [holdLabel(218)]);
	assert.deepEqual(turn.unconfirmed, ordinary ? [holdLabel(218)] : []);
	assert.deepEqual(
		history.map((item) => item.content),
		["next", 'Received "next"'],
	);
	const restore = startIn(location, host, "resume", id);
	await restore.see(ordinary ? "Unconfirmed" : "One change was confirmed.");
	await restore.see("order 218");
	await restore.see('Received "next"');
	await restore.see(idle);
	await restore.leave();
}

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
await reopened.see("One change was confirmed.");
await reopened.see("order 218");
await reopened.see(idle);
await reopened.leave();

const orders = "../orders.mjs";
const orderHome = join(project, ".theseus", "orders");
function records(name) {
	const file = join(orderHome, name);
	if (process.platform !== "win32") {
		assert.equal(statSync(orderHome).mode & 0o077, 0);
		assert.equal(statSync(file).mode & 0o077, 0);
	}
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const load = (collection) =>
			db
				.prepare("SELECT body FROM records WHERE collection=? ORDER BY rowid")
				.all(collection)
				.map(({ body }) => JSON.parse(body));
		return {
			store: load("store"),
			journal: load("journal"),
			receipts: db
				.prepare("SELECT result FROM receipts ORDER BY rowid")
				.all()
				.map(({ result }) => JSON.parse(result)),
		};
	} finally {
		db.close();
	}
}
const order = start(orders);
await order.see(idle);
await order.see("Put the order on hold.", "Hold order 218\r");
await order.see("> Decline");
await order.see("Enter to continue.", "\x1b");
const [file] = readdirSync(orderHome);
const savedOrder = records(file);
assert.equal(savedOrder.store.length, 1);
assert.equal(savedOrder.store[0].input, "Hold order 218");
assert.equal(savedOrder.journal[0].entries[0].kind, "ready");
assert.deepEqual(savedOrder.receipts, []);
await order.see("> Decline", "\r");
await order.see("Enter to continue.", "\x1b");
await order.leave();
assert.equal(records(file).store[0].runId, savedOrder.store[0].runId);
assert.deepEqual(records(file).receipts, []);
const resumeOrder = start(orders, "resume", "Hold order 218");
await resumeOrder.see("Enter to continue.");
await resumeOrder.see("order 218", "\r");
await resumeOrder.see("> Allow once", "\x1b[B");
await resumeOrder.see("Order 218 is on hold.", "\r");
await resumeOrder.see(idle);
await resumeOrder.see("> Decline", "Hold order 218\r");
await resumeOrder.see("Enter to continue.", "\x1b");
await resumeOrder.leave();
const held = records(file);
assert.equal(held.store.length, 2);
assert.deepEqual(held.store[0].results, held.receipts);
assert.equal(held.receipts.length, 1);
assert.equal(held.receipts[0].runId, savedOrder.store[0].runId);
assert.deepEqual(held.receipts[0].outcome.receipt, { order: 218, hold: 1 });
assert.equal(held.journal[0].entries[0].kind, "stored");
const again = start(orders, "resume", "Hold order 218");
await again.see("Order 218 is on hold.");
await again.see("Enter to continue.");
await again.see("> Decline", "\r");
await again.see("Permission was denied.", "\r");
await again.see(idle);
await again.leave();
const after = records(file);
assert.deepEqual(
	after.receipts.map((result) => result.outcome.kind),
	["effect", "denied"],
);
assert.deepEqual(after.store[0], held.store[0]);
assert.deepEqual(after.journal[0], held.journal[0]);
assert.deepEqual(after.receipts[0], held.receipts[0]);
const piped = spawnSync(
	process.execPath,
	[executable, "run", "--host", orders],
	{ ...options, input: "Put order 218 on hold" },
);
assert.equal(piped.status, 4, piped.stderr);
const secondFile = readdirSync(orderHome).find((name) => name !== file);
assert.ok(secondFile);
assert.deepEqual(records(secondFile).receipts, []);
const fromPipe = start(orders, "resume", "Put order 218 on hold");
await fromPipe.see("Approval is still needed.");
await fromPipe.see("order 218");
await fromPipe.see("Enter to continue.");
await fromPipe.see("> Decline", "\r");
await fromPipe.see("Order 218 is on hold.", "\x1b[B\r");
await fromPipe.see(idle);
await fromPipe.leave();
assert.equal(records(secondFile).receipts.length, 1);
assert.deepEqual(records(file), after);

if (process.platform !== "win32")
	execFileSync("python3", ["terminal.py"], {
		stdio: "inherit",
		timeout: 60000,
	});
console.log(
	"Interactive editing, Stop, approvals and session selection passed.",
);
