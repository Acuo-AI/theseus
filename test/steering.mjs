import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { interactive } from "./terminal-client.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { listSessions, openSession } from "@acuo/theseus/sessions";

const project = mkdtempSync(resolve("steering project "));
const path = (file) => join(project, file);
const host = realpathSync(process.argv[2] ?? "steering-host.mjs");
const scope = { project, host, directory: path(".theseus/sessions") };
const executable = resolve("node_modules/@acuo/theseus/.build/cli.js");
const tty = [
	"process.stdin.isTTY=true",
	"process.stdout.isTTY=true",
	"process.stdout.rows=30",
	"process.stdout.columns=100",
	"process.stdin.setRawMode=raw=>process.stdin.isRaw=raw",
].join(";");
const latest = () => listSessions(scope)[0].id;
const saved = (id = latest()) => {
	const session = openSession({ ...scope, id });
	try {
		return {
			history: session.history().map((item) => item.content),
			queue: session.requests.waiting().map((item) => item.input),
			status: session.lastTurn()?.status,
		};
	} finally {
		session.close();
	}
};
const idle = "Ctrl+D to exit.";
const guide = "Write a 200-word hiking guide for beginners.";
const change = "For experienced hikers instead.";
const answer = "Follow the seven-mile ridge trail.";
const extra = "Family guide";
const second = "Take the lakeside trail.";

function launch(...args) {
	const child = spawn(
		process.execPath,
		[
			"--import",
			`data:text/javascript,${encodeURIComponent(tty)}`,
			executable,
			...args,
			"--host",
			host,
		],
		{
			cwd: project,
			env: {
				...process.env,
				HOME: project,
				USERPROFILE: project,
				NO_COLOR: "1",
			},
			timeout: 18000,
		},
	);
	let output = "",
		error = "",
		offset = 0;
	child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
	child.stderr.setEncoding("utf8").on("data", (chunk) => (error += chunk));
	const closed = once(child, "close");
	const send = (keys) => child.stdin.write(keys);
	async function see(value, keys) {
		if (keys) send(keys);
		for (let i = 0; i < 700; i++) {
			const index = output.indexOf(value, offset);
			if (index >= 0) {
				offset = index + value.length;
				return;
			}
			if (child.exitCode !== null || child.signalCode) break;
			await delay(10);
		}
		child.kill();
		assert.fail(
			`Missing ${value} in ${stripVTControlCharacters(output.slice(offset))} ${error}`,
		);
	}
	async function leave(code = 0) {
		if (code === 0) send("\x04");
		if (code === null) child.kill("SIGKILL");
		const [actual] = await closed;
		if (code !== null) assert.equal(actual, code, error);
		assert.doesNotMatch(output, /private|Obsolete draft|takes precedence/);
		return output;
	}
	return { see, send, leave };
}

const startup = launch();
await startup.see(idle);
await startup.see("Waiting  Family guide", `${guide}\r\x1b[F${extra}\x11\x03`);
await startup.see("Enter to start the next request.");
await startup.leave();
assert.deepEqual(saved().queue, [extra]);
const continued = launch("resume", latest());
await continued.see("Waiting  Family guide");
await continued.see(second, "\r");
await continued.see(idle);
await continued.leave();
assert.deepEqual(saved().history, [extra, second]);

const first = launch();
await first.see(idle);
await first.see("/queue  Ctrl+Q", "/help\r");
await first.see(idle, "\r");
await first.see("Reading the map.", `${guide}\r`);
await first.see("Ctrl+Q to queue.", "\x1b[H");
await first.see("Waiting  Family guide", `${extra}\x11`);
await first.see(answer, `${change}\r`);
await first.see(second);
await first.see(idle);
await first.leave();
const complete = [[guide, change].join("\n"), answer, extra, second];
assert.deepEqual(saved().history, complete);

writeFileSync(path("pause"), "");
const interrupted = launch();
await interrupted.see(idle);
await interrupted.see("Reading the map.", `${guide}\r`);
await interrupted.see("Waiting  Family guide", "/queue Family guide\r");
await interrupted.see("Revising the guide.", `${change}\r`);
await interrupted.leave(null);
unlinkSync(path("pause"));
const id = latest();
assert.deepEqual(saved(id).queue, [extra]);
assert.deepEqual(saved(id).history, []);
const resume = launch("resume", id);
await resume.see("Waiting  Family guide");
await resume.see("Enter to continue.");
await resume.see(answer, "\r");
await resume.see(second);
await resume.see(idle);
await resume.leave();
assert.deepEqual(saved(id).history, complete);

const approval = launch();
await approval.see(idle);
await approval.see("Line Iris", "Add Iris\r");
await approval.see("Line Moss", "Add Moss instead.\r");
assert.equal(existsSync(path("ledger")), false);
writeFileSync(path("exit-before-display"), "");
approval.send("\x1b[B\r");
assert.ok(!(await approval.leave(47)).includes("Added Moss."));
unlinkSync(path("exit-before-display"));
const previous = latest();
for (let i = 0; i < 2; i++) {
	const restored = launch("resume", previous);
	await restored.see("Added Moss.");
	await restored.see(idle);
	await restored.leave();
	assert.deepEqual(saved(previous).history, [
		"Add Iris\nAdd Moss instead.",
		"Added Moss.",
	]);
	assert.equal(readFileSync(path("ledger"), "utf8"), "Moss\n");
}

const denied = launch();
await denied.see(idle);
await denied.see("Line Iris", "Add Iris\r");
writeFileSync(path("revoked"), "");
await denied.see("Permission was denied.", "\x1b[B\r");
await denied.see(idle);
await denied.leave();
unlinkSync(path("revoked"));
assert.equal(readFileSync(path("ledger"), "utf8"), "Moss\n");

for (const input of [guide, "Add Iris"]) {
	const stop = launch();
	await stop.see(idle);
	await stop.see(
		input === guide ? "Reading the map." : "Line Iris",
		`${input}\r`,
	);
	stop.send(`${extra}\x11`);
	if (input === guide) await stop.see("Waiting  Family guide");
	else await stop.see("Line Iris");
	await stop.see("Stopped.", "\x03");
	await stop.see("Enter to start the next request.");
	await stop.leave();
	assert.deepEqual(saved(), {
		history: [],
		queue: [extra],
		status: "cancelled",
	});
	const reopen = launch("resume", latest());
	await reopen.see("Waiting  Family guide");
	await reopen.see(second, "\r");
	await reopen.see(idle);
	await reopen.leave();
	assert.deepEqual(saved().history, [extra, second]);
	assert.equal(readFileSync(path("ledger"), "utf8"), "Moss\n");
}
const separate = launch();
await separate.see(idle);
await separate.see("Line Iris", "Add Iris\r");
await separate.see("Line Iris", "/queue Family guide\r");
await separate.see("Added Iris.", "\x1b[B\r");
await separate.see(second);
await separate.see(idle);
await separate.leave();
assert.deepEqual(saved().history, ["Add Iris", "Added Iris.", extra, second]);
assert.equal(readFileSync(path("ledger"), "utf8"), "Moss\nIris\n");

const orders = realpathSync("orders.mjs");
const order = interactive(
	{
		cwd: project,
		env: { ...process.env, HOME: project, USERPROFILE: project, NO_COLOR: "1" },
		timeout: 18000,
	},
	"--host",
	orders,
);
await order.see(idle);
await order.see("Put the order on hold.", "Hold order 218\r");
await order.see("> Allow once", "\x1b[B");
await order.see("Put the order on hold.", "/queue Hold order 218\r");
await order.see("Order 218 ships on May 12.", "When does order 218 ship?\r");
await order.see("> Decline");
const orderHome = path(".theseus/orders");
function outcomes() {
	const [file] = readdirSync(orderHome);
	const db = new DatabaseSync(join(orderHome, file), { readOnly: true });
	try {
		return db
			.prepare("SELECT result FROM receipts ORDER BY rowid")
			.all()
			.map(({ result }) => JSON.parse(result).outcome);
	} finally {
		db.close();
	}
}
assert.deepEqual(outcomes(), [{ kind: "value", value: "May 12" }]);
await order.see("Order 218 is on hold.", "\x1b[B\r");
await order.see(idle);
await order.leave();
assert.deepEqual(outcomes(), [
	{ kind: "value", value: "May 12" },
	{ kind: "effect", receipt: { order: 218, hold: 1 } },
]);
const attachments = [];
const observed = [];
const hostRequests = [];
const server = createServer(async (req, res) => {
	if (req.method === "GET")
		return res.end(JSON.stringify({ data: [{ id: "trail" }] }));
	const { messages } = JSON.parse(await text(req));
	const request = messages.at(-1).content;
	observed.push(request);
	attachments.push(
		messages
			.filter((entry) => entry.content?.startsWith('{"attachments":'))
			.flatMap((entry) =>
				JSON.parse(entry.content).attachments.map((file) => file.content),
			),
	);
	res.writeHead(200, { "content-type": "text/event-stream" });
	if (
		messages.some((item) => item.role === "tool") ||
		request.includes("Hold order 218")
	) {
		hostRequests.push(messages);
		const waiting = messages.some((item) => item.role === "tool");
		const delta = waiting
			? { content: "Preparing the answer." }
			: {
					tool_calls: [
						{
							index: 0,
							id: "order",
							type: "function",
							function: { name: "hold", arguments: '{"order":218}' },
						},
					],
				};
		const choices = [
			{ index: 0, delta, finish_reason: waiting ? null : "tool_calls" },
		];
		res.write("data: " + JSON.stringify({ choices }) + "\n\n");
		if (!waiting) res.end("data: [DONE]\n\n");
		return;
	}
	const pending = request === guide;
	const content = pending
		? "Reading the map."
		: request === extra
			? second
			: answer;
	const choices = [
		{ index: 0, delta: { content }, finish_reason: pending ? null : "stop" },
	];
	res.write("data: " + JSON.stringify({ choices }) + "\n\n");
	if (!pending) res.end("data: [DONE]\n\n");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
	const connection = interactive({
		cwd: project,
		env: { ...process.env, HOME: project, USERPROFILE: project, NO_COLOR: "1" },
		timeout: 18000,
	});
	const url = "http://127.0.0.1:" + server.address().port + "/v1";
	await connection.see("Try Theseus without a model");
	await connection.see("OpenRouter", "\x1b[B\r");
	await connection.see(
		"The next request will use guide.",
		"/model add guide local trail --url " +
			url +
			" --context 8192 --output 512\r",
	);
	await connection.see(idle);
	writeFileSync(path("map.txt"), "Ridge trail.");
	writeFileSync(path("extra.txt"), "Lake outing.");
	writeFileSync(path("length.txt"), "Seven miles.");
	await connection.see("Attached map.txt", "/attach map.txt\r");
	await connection.see("Reading the map.", guide + "\r");
	await connection.see("Attached extra.txt", "/attach extra.txt\r");
	await connection.see("Waiting  Family guide", extra + "\x11");
	writeFileSync(path("extra.txt"), "Unrelated edit.");
	await connection.see("Attached length.txt", "/attach length.txt\r");
	await connection.see(answer, change + "\r");
	await connection.see(second);
	await connection.see(idle);
	const screen = await connection.leave();
	assert.doesNotMatch(screen, /takes precedence|Obsolete/);
	assert.deepEqual(attachments, [
		["Ridge trail."],
		["Ridge trail.", "Seven miles."],
		["Lake outing."],
	]);
	assert.equal(observed.length, 3);
	assert.equal(observed[0], guide);
	assert.ok(observed[1].includes(guide) && observed[1].includes(change));
	assert.equal(observed[2], extra);
	const local = { project, directory: scope.directory };
	const session = openSession({ ...local, id: listSessions(local)[0].id });
	try {
		assert.deepEqual(
			session.history().map((item) => item.content),
			complete,
		);
	} finally {
		session.close();
	}
	const assigned = interactive(
		{
			cwd: project,
			env: {
				...process.env,
				HOME: project,
				USERPROFILE: project,
				NO_COLOR: "1",
			},
			timeout: 18000,
		},
		"--host",
		orders,
		"--model",
		"guide",
	);
	await assigned.see(idle);
	await assigned.see("> Decline", "Hold order 218\r");
	await assigned.see("Preparing the answer.", "\x1b[B\r");
	await assigned.see(
		"That change was already confirmed.",
		"Explain the hold briefly.\r",
	);
	await assigned.see("One change was confirmed.");
	await assigned.see("order 218");
	await assigned.see(idle);
	await assigned.leave();
	assert.equal(hostRequests.length, 3);
	assert.doesNotMatch(JSON.stringify(hostRequests), /receipt|runId|private/);
	assert.match(hostRequests.at(-1)[0].content, /"kind":"effect"/);
} finally {
	server.closeAllConnections();
	server.close();
}
console.log(
	"Terminal correction, queue, approval, Stop and delivery recovery passed.",
);
