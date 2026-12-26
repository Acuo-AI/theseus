import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import { listSessions, previewSession } from "@acuo/theseus/sessions";
import { interactive } from "./terminal-client.mjs";

const [base, check] = process.argv.slice(2);
const home = join(base, "home");
const project = join(base, "journey");
const profile = join(home, ".theseus");
const scope = { project, directory: join(profile, "sessions") };
const options = {
	cwd: project,
	env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1" },
	timeout: 30000,
};
const bin = resolve("node_modules/@acuo/theseus/.build/cli.js");
const launch = (...args) => interactive(options, ...args);
const idle = "Ctrl+D to exit.";
const filename = "時刻 checklist.txt";
const original = "Train 08:45\r\nPlatform three\r\n";
const updated = original.replace("08:45", "09:20");
const plan = join(project, filename);
const draft = join(project, "new note.txt");
const draftBody = "keep this line\n";
const digest = (data) => createHash("sha256").update(data).digest("hex");
const effect = { description: "Edit a file", details: [`Path ${filename}`] };
const create = "Create a note.";
const edit = "Change the departure.";
const claim = "Done. I created update.txt.";
const unsupported = [
	["Create update.txt with the word ready.", claim],
	["Create README.", "I created `README`."],
	["Change README.", "I changed README to 09:20."],
	["Update plan.txt.", "All set, I updated plan.txt."],
	["Save the checklist.", "The file has been saved as checklist.txt."],
	["Save the checklist.", "The changes are saved in checklist.txt."],
	["Update the checklist.", "I updated the attached file.", true],
	[
		"Change the departure.",
		"I changed the train time in the attached file from 08:45 to 09:20.",
		true,
	],
	[
		"Revise the checklist.",
		"I have made the requested changes to checklist.txt.",
	],
	[
		"Change the time in plan.txt.",
		"The time in plan.txt has been changed from 08:45 to 09:20.",
	],
	[
		"Change 08:45 to 09:20 in checklist.txt.",
		"I replaced 08:45 with 09:20 in checklist.txt.",
	],
];
const unversioned = [
	{ pause: true },
	{ pause: true, attach: true },
	{ attach: true },
	{ read: true },
	{ pause: true, attach: true, paired: true },
	{ read: true, paired: true },
	{ attach: true, queue: true },
	{ attach: true, queue: true, restart: true },
	{ attach: true, correct: true },
	{ attach: true, correct: true, restart: true },
	{ attach: true, correct: true, added: true },
	{ attach: true, correct: true, added: true, restart: true },
	{ read: true, correct: true },
	{ attach: true, correct: true, paired: true },
	{ read: true, correct: true, paired: true },
];
const bus = "Train canceled\r\nBus 08:45\r\n";
const changedBus = bus.replace("08:45", "09:20");
const firstPath = "checklist.txt";
const both = "I updated both attached files.";
const labeled = "checklist.txt: I changed 08:45 to 09:20.";
const checked = "✅ I updated checklist.txt.";
const markedTime = "✓ Updated checklist.txt: 08:45 → 09:20.";
const named = "I updated both attached files: checklist.txt and other.txt.";
const batches = [
	{ second: "second.txt", conflict: true },
	{ second: "second.txt" },
	{ second: firstPath },
	{ second: firstPath, attach: true, reply: labeled, unsupported: true },
	{ second: firstPath, attach: true, reply: markedTime, unsupported: true },
	{
		second: firstPath,
		attach: true,
		reply: markedTime.replace("09:20", "10:00"),
	},
	{ second: firstPath, attach: true, reply: labeled.replace("09:20", "10:00") },
	{
		second: "other.txt",
		attach: true,
		single: true,
		reply: named,
		unsupported: true,
	},
	{ second: "other.txt", attach: true, reply: named },
	{
		second: "other.txt",
		attach: true,
		reply: "I updated both attached files: checklist.txt and a.txt.",
		unsupported: true,
	},
	{
		second: firstPath,
		attach: true,
		resumeAgain: true,
		reply: "I updated the attached file. It now reads 09:20.",
		unsupported: true,
	},
	{
		second: firstPath,
		attach: true,
		resumeAgain: true,
		reply: "I changed the time in the attached file from 08:45 to 10:00.",
	},
	{
		second: firstPath,
		attach: true,
		reply: "I updated the attached file. It now reads 10:00.",
	},
	{
		second: firstPath,
		attach: true,
		reply: "I updated the attached file. It now reads 11:15.",
		unsupported: true,
	},
	{
		second: filename,
		attach: true,
		single: true,
		reply: both,
		unsupported: true,
	},
	{
		second: filename,
		attach: true,
		single: true,
		reply: "I updated the attached files.",
		unsupported: true,
	},
	{ second: filename, attach: true, reply: both },
	{ second: filename, attach: true, reply: "I updated all attached files." },
	{
		second: filename,
		attach: true,
		reply: "I updated both checklist.txt and 時刻 checklist.txt.",
	},
	{ second: "second.txt", interactive: true, conflict: true },
	{ second: "second.txt", interactive: true },
	{ second: firstPath, interactive: true },
	{ second: filename, correct: true, reply: both },
	{
		second: filename,
		correct: true,
		single: true,
		reply: both,
		unsupported: true,
	},
	{
		second: firstPath,
		correct: true,
		reply: "I changed the time in the attached file from 08:45 to 10:00.",
	},
	{
		second: firstPath,
		correct: true,
		reply: "I updated the attached file. It now reads 09:20.",
		unsupported: true,
	},
	{ second: filename, correct: true, repeat: true, reply: both },
	{
		second: firstPath,
		split: true,
		reply: "I changed the time in the attached file from 08:45 to 10:00.",
	},
	{
		second: firstPath,
		split: true,
		reply: "I updated the attached file. It now reads 09:20.",
		unsupported: true,
	},
	{ second: filename, split: true, reply: both },
	{
		second: filename,
		split: true,
		extra: true,
		reply: "I updated all attached files.",
		unsupported: true,
	},
];
const finalTime = updated.replace("09:20", "10:00");
const reportedEdits = [
	[firstPath, checked, true, true],
	["other.txt", checked, false, true],
	[firstPath, markedTime, true, true],
	["other.txt", markedTime, false, true],
	[firstPath, labeled, true, true],
	["other.txt", labeled, false, true],
	[firstPath, "- **checklist.txt**: I changed 08:45 to 09:20.", true, true],
	["other.txt", "- **checklist.txt**: I changed 08:45 to 09:20.", false, true],
	["checklist.txt", "The changes are saved in checklist.txt.", true],
	["checklist.txt", "I updated checklist.txt: 08:45 → 09:20.", true],
	["checklist.txt", "I updated checklist.txt: 08:45 → 10:00.", false],
	["other.txt", "I updated the attached file.", false, true],
	[
		"other.txt",
		"I changed the train time in the attached file from 08:45 to 09:20.",
		false,
		true,
	],
	["checklist.txt", "I updated the attached checklist.txt.", true, true],
	["checklist.txt", "I updated the attached file.", true, true],
	["checklist.txt", "I updated the attached checklist.txt.", true, true, true],
	["checklist.txt", "I updated the attached file.", true, true, true],
	["other.txt", "I updated the attached file.", false, true, true],
	[
		"checklist.txt",
		"I changed the train time in the attached file from 08:45 to 09:20.",
		true,
		true,
	],
	[
		"checklist.txt",
		"I changed the train time in the attached file from 08:45 to 10:00.",
		false,
		true,
	],
	["checklist.txt", "The file has been saved as checklist.txt.", true],
	[
		"checklist.txt",
		"I have made the requested changes to checklist.txt.",
		true,
	],
	["checklist.txt", "I saved checklist.txt with the new time of 10:00.", false],
	["checklist.txt", "I saved checklist.txt with the new time of 09:20.", true],
	[
		"checklist.txt",
		"I updated checklist.txt. I changed the time from 08:45 to 10:00.",
		false,
	],
	[
		"checklist.txt",
		"I updated checklist.txt. I changed the time from 08:45 to 09:20.",
		true,
	],
	["checklist.txt", "I edited the checklist.txt file.", true],
	["checklist.txt", "The checklist.txt file was updated.", true],
	["checklist.txt", "I edited the other.txt file.", false],
	["checklist.txt", "The other.txt file was updated.", false],
	["checklist.txt", "I updated checklist.txt to show 10:00.", false],
	["checklist.txt", "I updated checklist.txt, changing 08:45 to 10:00.", false],
	["checklist.txt", "I updated checklist.txt, changing 08:45 to 09:20.", true],
	["June.txt", "I edited Weekend in June.txt.", false],
	["Weekend in June.txt", "I edited Weekend in June.txt.", true],
	["file.txt", "I edited file.txt.", true],
	[".txt", "I edited file.txt.", false],
	["document.txt", "I edited .txt.", false],
	["README", "I changed README to show 09:20.", true],
];
const unconfirmed =
	"The result is unconfirmed. Check the saved work before retrying.";
const calls = [];
const requests = [];

function preview() {
	const [summary] = listSessions(scope);
	const turn = previewSession(scope, summary.id).at(-1);
	assert.doesNotMatch(
		JSON.stringify(turn),
		/keep this line|Platform three|secret data|sha256|[0-9a-f]{64}|oldText|newText/,
	);
	return { summary, turn };
}

function verifyFiles() {
	assert.deepEqual(readFileSync(plan), Buffer.from(updated));
	assert.deepEqual(readFileSync(draft), Buffer.from(draftBody));
	const db = new DatabaseSync(join(profile, "files.sqlite"), {
		readOnly: true,
	});
	try {
		const receipts = db
			.prepare(
				"SELECT outcome FROM operations WHERE json_extract(outcome,'$.kind')='effect' ORDER BY rowid",
			)
			.all()
			.map((row) => JSON.parse(row.outcome).receipt);
		const saved = {
			path: filename,
			bytes: Buffer.byteLength(updated),
			sha256: digest(updated),
		};
		assert.deepEqual(receipts, [
			{
				path: "new note.txt",
				bytes: Buffer.byteLength(draftBody),
				sha256: digest(draftBody),
			},
			saved,
			saved,
			...unversioned.map(() => saved),
			{
				...saved,
				bytes: Buffer.byteLength(changedBus),
				sha256: digest(changedBus),
			},
			...reportedEdits.map(([path]) => ({ ...saved, path })),
			...batches.flatMap(({ second, conflict, single }) => {
				const first = { ...saved, path: firstPath };
				if (conflict || single) return [first];
				return [
					first,
					{
						...saved,
						path: second,
						sha256: digest(second === firstPath ? finalTime : updated),
					},
				];
			}),
		]);
	} finally {
		db.close();
	}
	const confirmed = listSessions(scope)
		.flatMap(({ id }) => previewSession(scope, id))
		.filter((turn) => turn.changes.length > 0)
		.reverse();
	const prior = 4 + unversioned.length;
	assert.equal(confirmed.length, prior + reportedEdits.length + batches.length);
	assert.deepEqual(confirmed[1].changes, [effect]);
	assert.deepEqual(confirmed[2].changes, [effect]);
	assert.equal(confirmed[1].answer, unconfirmed);
	assert.deepEqual(
		confirmed
			.slice(prior, prior + reportedEdits.length)
			.map((turn) => turn.answer),
		reportedEdits.map(([, reply, supported]) =>
			supported ? reply : unconfirmed,
		),
	);
}

async function headless(args, code = 0, input = "") {
	const worker = spawn(
		process.execPath,
		[bin, "run", "--format", "json", ...args],
		options,
	);
	const done = once(worker, "close");
	worker.stdin.end(input);
	const [out, err, [status]] = await Promise.all([
		text(worker.stdout),
		text(worker.stderr),
		done,
	]);
	assert.equal(status, code, out + err);
	assert.equal(err, "");
	assert.doesNotMatch(
		out,
		/keep this line|Platform three|secret data|sha256|[0-9a-f]{64}|oldText|newText/,
	);
	return JSON.parse(out);
}

function request(name, args, beforeReply) {
	calls.push({ name, args, beforeReply });
}

function answer(content) {
	calls.push({ content });
}

async function testFiles() {
	mkdirSync(project);
	mkdirSync(profile, { recursive: true });
	writeFileSync(plan, original);
	const outside = join(base, "extra file");
	writeFileSync(outside, "secret data");
	writeFileSync(join(project, "binary"), Buffer.from([0xff, 0x80]));
	const server = createServer(async (req, res) => {
		const body = JSON.parse(await text(req));
		requests.push(body);
		const next = calls.shift();
		if (!next) return res.writeHead(400).end();
		await next.beforeReply?.();
		const delta = next.name
			? {
					tool_calls: (next.batch ?? [next]).map(({ name, args }, index) => ({
						index,
						id: `call${requests.length}x${index}`,
						type: "function",
						function: { name, arguments: JSON.stringify(args) },
					})),
				}
			: { content: next.content };
		res.writeHead(200, { "content-type": "text/event-stream" });
		if (
			next.content === checked ||
			next.content === markedTime ||
			unsupported.some(([, reply]) => reply === next.content)
		) {
			for (const content of next.content.slice(0, -1)) {
				const part = JSON.stringify({
					choices: [{ index: 0, delta: { content }, finish_reason: null }],
				});
				res.write(`data: ${part}\n\n`);
			}
			delta.content = ".";
		}
		const data = JSON.stringify({
			choices: [
				{ index: 0, delta, finish_reason: next.name ? "tool_calls" : "stop" },
			],
		});
		res.end(`data: ${data}\n\ndata: [DONE]\n\n`);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const url = `http://127.0.0.1:${server.address().port}/v1`;
	writeFileSync(
		join(profile, "models.json"),
		JSON.stringify({
			selected: "local",
			profiles: [
				{
					name: "local",
					model: "script",
					provider: "local",
					url,
					contextTokens: 8192,
					outputTokens: 512,
				},
			],
		}),
	);
	try {
		const question = "When does the train leave?";
		const answerText = "It leaves at 08:45.";
		answer(answerText);
		const pipe = "/new\npiped request";
		const result = await headless(
			[
				"--project",
				project,
				"--attach",
				filename,
				"--attach",
				outside,
				question,
			],
			0,
			pipe,
		);
		assert.deepEqual(result, {
			type: "result",
			outcome: "answered",
			effects: 0,
			answer: answerText,
		});
		assert.equal(requests.length, 1);
		const [context, prompt] = requests[0].messages.slice(-2);
		assert.equal(context.role, "user");
		assert.deepEqual(JSON.parse(context.content), {
			attachments: [
				{ name: filename, content: original },
				{ name: "extra file", content: "secret data" },
			],
			stdin: pipe,
		});
		assert.equal(prompt.content, question);
		assert.equal(preview().turn.answer, answerText);
		assert.equal(readFileSync(plan, "utf8"), original);
		assert.match(
			(await headless(["--attach", "missing", question], 1)).message,
			/path/i,
		);
		assert.match(
			(await headless(["--attach", "binary", question], 1)).message,
			/text file/i,
		);
		assert.match(
			(await headless([question], 1, Buffer.from([255]))).message,
			/text file/i,
		);
		assert.equal((await headless(["--attach"], 2)).outcome, "invalid");
		assert.equal(requests.length, 1);

		const terminal = launch();
		await terminal.see(idle);
		await terminal.see(
			`Attached ${filename}`,
			`/attach \x1b[200~${filename}\x1b[201~\r`,
		);
		answer(answerText);
		await terminal.see(answerText, `${question}\r`);
		await terminal.see(idle);
		assert.equal(requests.length, 2);
		assert.deepEqual(JSON.parse(requests[1].messages.at(-2).content), {
			attachments: [{ name: filename, content: original }],
		});
		answer("Literal text received.");
		await terminal.see(
			"Literal text received.",
			`\x1b[200~/attach ${filename}\x1b[201~\r`,
		);
		await terminal.see(idle);
		assert.equal(
			requests.at(-1).messages.at(-1).content,
			`/attach ${filename}`,
		);
		assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Platform three/);
		await terminal.see(`Attached ${filename}`, `/attach "${filename}"\r`);
		writeFileSync(plan, "changed");
		await terminal.see("file or its path changed", `${question}\r`);
		assert.equal(requests.length, 3);
		await terminal.leave();
		writeFileSync(plan, original);
		const large = join(base, "oversized.txt");
		writeFileSync(large, "ordinary text ".repeat(3500));
		const oversized = await headless(["--attach", large, question], 1);
		assert.match(oversized.message, /context window/);
		const retry = launch();
		await retry.see(idle);
		await retry.see("Attached oversized.txt", "/attach ../oversized.txt\r");
		await retry.see("The request exceeds the context window", `${question}\r`);
		await retry.see(question);
		await retry.see(idle);
		assert.equal(requests.length, 3);
		await retry.see("The request exceeds the context window", "\r");
		await retry.see(idle);
		assert.equal(requests.length, 3);
		retry.send("\x03");
		await retry.see(`Attached ${filename}`, `/attach ${filename}\r`);
		answer(answerText);
		await retry.see(answerText, `${question}\r`);
		await retry.see(idle);
		await retry.leave();
		assert.equal(requests.length, 4);
		assert.deepEqual(JSON.parse(requests.at(-1).messages.at(-2).content), {
			attachments: [{ name: filename, content: original }],
		});
		const history = "The file was created with a 08:45 departure.";
		answer(history);
		assert.deepEqual(await headless(["--attach", filename, question]), {
			type: "result",
			outcome: "answered",
			effects: 0,
			answer: history,
		});
		assert.equal(preview().turn.answer, history);
		assert.deepEqual(preview().turn.changes, []);
		assert.equal(readFileSync(plan, "utf8"), original);
		const attempt = {
			path: filename,
			oldText: "08:45",
			newText: "09:20",
			version: digest(original),
		};
		request("create_file", { path: "new note.txt", content: draftBody });
		assert.equal((await headless([create], 4)).outcome, "needs_approval");
		assert.ok(!existsSync(draft));
		const pending = preview();
		assert.deepEqual(pending.turn.approval, {
			description: "Create a file",
			details: ["Path new note.txt"],
		});
		const resume = launch("resume", pending.summary.id);
		await resume.see("Enter to continue.");
		await resume.see('Create "new note.txt"?', "\r");
		await resume.see('Contents "keep this line\\n"');
		await resume.see("> Decline");
		answer(claim);
		await resume.see("The result is unconfirmed.", "\x1b[B\r");
		await resume.see(idle);
		assert.doesNotMatch(await resume.leave(), /Done\.|I created|update\.txt/);
		assert.equal(readFileSync(draft, "utf8"), draftBody);
		assert.equal(preview().turn.changes.length, 1);
		assert.equal(preview().turn.answer, unconfirmed);
		assert.ok(!existsSync(join(project, "update.txt")));

		const protectedFile = launch();
		await protectedFile.see(idle);
		request("create_file", {
			path: "protected.txt",
			content: "Bearer hidden-value",
		});
		await protectedFile.see("Enter to continue.", "Write a note.\r");
		assert.doesNotMatch(
			await protectedFile.leave(),
			/Bearer|hidden-value|Allow once/,
		);
		assert.doesNotMatch(JSON.stringify(preview().turn), /Bearer|hidden-value/);
		assert.ok(!existsSync(join(project, "protected.txt")));

		for (const decision of [
			"decline",
			"stop",
			"changed",
			"revoke",
			"misreported",
			"accept",
		]) {
			const chat = launch();
			await chat.see(idle);
			request("edit_file", attempt);
			await chat.see(`Edit "${filename}"?`, `${edit}\r`);
			await chat.see("> Decline");
			if (decision === "changed")
				writeFileSync(plan, original.replace("three", "four"));
			if (decision === "revoke") {
				const revoker = launch();
				await revoker.see(idle);
				await revoker.see("Needs approval  Edit a file", "/permissions\r");
				await revoker.see("> Revoke access", `${"\x1b[B".repeat(4)}\r`);
				await revoker.see("Access revoked  Edit a file", "\r");
				await revoker.see(idle);
				await revoker.leave();
			}
			const saved = decision === "accept" || decision === "misreported";
			const time = decision === "misreported" ? "10:00" : "09:20";
			const reply = `I replaced 08:45 with ${time} in "${filename}".`;
			if (decision !== "stop") answer(reply);
			const expected =
				decision === "stop"
					? "Stopped."
					: decision === "changed"
						? "file or its path changed"
						: decision === "misreported"
							? "The result is unconfirmed."
							: decision === "accept"
								? reply
								: "Permission was denied.";
			await chat.see(
				expected,
				decision === "stop"
					? "\x03"
					: decision === "decline"
						? "\r"
						: "\x1b[B\r",
			);
			await chat.see(idle);
			const screen = await chat.leave();
			assert.match(screen, /Replace "08:45"/);
			assert.match(screen, /With "09:20"/);
			assert.equal(
				readFileSync(plan, "utf8"),
				saved
					? updated
					: decision === "changed"
						? original.replace("three", "four")
						: original,
			);
			assert.deepEqual(preview().turn.changes, saved ? [effect] : []);
			if (decision !== "accept") assert.ok(!screen.includes(reply));
			if (saved)
				assert.equal(
					preview().turn.answer,
					decision === "accept" ? reply : unconfirmed,
				);
			if (decision === "changed" || decision === "misreported")
				writeFileSync(plan, original);
			if (decision === "revoke") {
				const restore = launch();
				await restore.see(idle);
				await restore.see("Access revoked  Edit a file", "/permissions\r");
				await restore.see("> Ask every time", `${"\x1b[B".repeat(4)}\r`);
				await restore.see("Needs approval  Edit a file", "\r");
				await restore.see(idle);
				await restore.leave();
			}
		}
		request("read_file", { path: "../extra file" });
		answer("Leaked.");
		assert.equal(
			(await headless(["Read the extra file."], 5)).outcome,
			"denied",
		);
		assert.doesNotMatch(JSON.stringify(requests.at(-1)), /secret data/);
		assert.deepEqual(
			readdirSync(project).sort(),
			["binary", "new note.txt", filename].sort(),
		);
		symlinkSync(
			base,
			join(project, "route"),
			process.platform === "win32" ? "junction" : "dir",
		);
		request("read_file", { path: "route/extra file" });
		answer("Leaked.");
		assert.equal((await headless(["Read from route."], 5)).outcome, "denied");
		assert.doesNotMatch(JSON.stringify(requests.at(-1)), /secret data/);
		request("list_directory", { path: "." });
		assert.equal(
			(await headless(["Summarize this directory."], 4)).outcome,
			"needs_approval",
		);
		const proposal = { path: filename, oldText: "08:45", newText: "09:20" };
		const pairedCalls = [
			{ name: "read_file", args: { path: filename } },
			{ name: "edit_file", args: proposal },
		];
		writeFileSync(plan, original);
		calls.push({
			name: "list_directory",
			batch: [
				{ name: "list_directory", args: { path: "." } },
				{ name: "edit_file", args: proposal },
			],
		});
		assert.equal((await headless([edit], 4)).outcome, "needs_approval");
		writeFileSync(plan, bus);
		const batch = launch("resume", preview().summary.id);
		await batch.see("Enter to continue.");
		await batch.see('List the contents of "."?', "\r");
		await batch.see("> Decline");
		await batch.see(`Edit "${filename}"?`, "\x1b[B\r");
		await batch.see("> Decline");
		answer("I updated the checklist.");
		await batch.see("file or its path changed", "\x1b[B\r");
		await batch.see(idle);
		await batch.leave();
		assert.deepEqual(preview().turn.changes, []);
		assert.equal(readFileSync(plan, "utf8"), bus);
		writeFileSync(plan, original);
		calls.push({
			name: "read_file",
			batch: pairedCalls,
			beforeReply: () => writeFileSync(plan, bus),
		});
		assert.equal(
			(await headless(["--attach", filename, edit], 4)).outcome,
			"needs_approval",
		);
		const paired = launch("resume", preview().summary.id);
		await paired.see("Enter to continue.");
		await paired.see(`Read "${filename}"?`, "\r");
		await paired.see("> Decline");
		await paired.see(`Edit "${filename}"?`, "\x1b[B\r");
		await paired.see("> Decline");
		answer("I updated the attached file.");
		await paired.see("file or its path changed", "\x1b[B\r");
		await paired.see(idle);
		assert.doesNotMatch(
			await paired.leave(),
			/I updated the attached file|Train canceled|Bus 08:45/,
		);
		assert.deepEqual(preview().turn.changes, []);
		assert.match(preview().turn.answer, /file or its path changed/);
		assert.equal(readFileSync(plan, "utf8"), bus);
		writeFileSync(plan, updated);
		const controls = launch();
		await controls.see(idle);
		const choices = [
			"List a folder",
			"Inspect a file or folder",
			"Read a file",
		];
		for (const [index, title] of choices.entries()) {
			await controls.see(`Needs approval  ${title}`, "/permissions\r");
			await controls.see(
				"Allow in this project",
				`${"\x1b[B".repeat(index)}\r`,
			);
			await controls.see(`Can run now  ${title}`, "\x1b[B\r");
			await controls.see(idle);
		}
		await controls.leave();
		request("list_directory", { path: "." });
		request("inspect_path", { path: filename });
		request("read_file", { path: filename });
		answer("The new departure is 09:20.");
		assert.equal(
			(await headless(["Summarize this directory."])).answer,
			"The new departure is 09:20.",
		);
		const messages = requests
			.at(-1)
			.messages.filter((item) => item.role === "tool")
			.map((item) => JSON.parse(item.content));
		assert.deepEqual(messages, [
			["binary", "new note.txt", filename].map((name) => ({
				name,
				type: "file",
			})),
			{ path: filename, type: "file", bytes: Buffer.byteLength(updated) },
			{ content: updated, version: digest(updated) },
		]);
		assert.equal(preview().turn.changes.length, 0);
		request("read_file", {
			path: filename,
			select: { kind: "count", contains: "Train" },
		});
		answer("One train.");
		assert.equal((await headless(["How many trains?"])).answer, "One train.");
		const lastRead = () =>
			JSON.parse(
				requests.at(-1).messages.findLast((message) => message.role === "tool")
					.content,
			);
		const tally = lastRead();
		assert.equal(tally.count, 1);
		assert.deepEqual(tally.coverage, { kind: "count", lines: 2 });
		assert.doesNotMatch(
			JSON.stringify(requests.at(-1).messages),
			/Platform three|09:20/,
		);
		request("read_file", {
			...tally.source,
			select: { kind: "range", from: tally.first },
		});
		answer("The train leaves at 09:20.");
		assert.equal(
			(await headless(["When is that train?"])).answer,
			"The train leaves at 09:20.",
		);
		const selected = lastRead();
		assert.equal(selected.content, "Train 09:20\r\n");
		assert.deepEqual(selected.source, tally.source);
		assert.doesNotMatch(
			JSON.stringify(requests.at(-1).messages),
			/Platform three/,
		);
		assert.equal(preview().turn.answer, "The train leaves at 09:20.");
		if (process.platform !== "win32") {
			const tickets = join(project, "tickets");
			const alias = join(base, "current tickets");
			mkdirSync(tickets);
			symlinkSync(tickets, alias, "dir");
			const selected = `${alias}/..`;
			const gate = "The schedule was updated to K4.";
			writeFileSync(join(tickets, "boarding.txt"), gate);
			request("read_file", { path: "tickets/boarding.txt" });
			answer(gate);
			assert.deepEqual(
				await headless(["--project", selected, "Where is boarding?"]),
				{
					type: "result",
					outcome: "answered",
					effects: 0,
					answer: gate,
				},
			);
			const read = requests
				.at(-1)
				.messages.find((message) => message.role === "tool");
			assert.equal(JSON.parse(read.content).content, gate);
			assert.equal(preview().turn.answer, gate);
			assert.deepEqual(
				listSessions({ ...scope, project: selected }),
				listSessions(scope),
			);
		}
		const elsewhere = join(base, "elsewhere");
		mkdirSync(elsewhere);
		request("list_directory", { path: "." });
		assert.equal(
			(await headless(["--project", elsewhere, "Summarize this directory."], 4))
				.outcome,
			"needs_approval",
		);
		request("read_file", { path: "route/extra file" });
		answer("Leaked.");
		assert.equal((await headless(["Read from route."], 5)).outcome, "denied");
		assert.doesNotMatch(JSON.stringify(requests.at(-1)), /secret data/);
		request("read_file", { path: "binary" });
		answer("Unsupported.");
		assert.match((await headless(["Read binary."], 1)).message, /text file/i);
		for (const {
			pause,
			attach,
			read,
			paired,
			queue,
			correct,
			restart,
			added,
		} of unversioned) {
			for (const conflict of [true, false]) {
				writeFileSync(plan, original);
				const compete = () => {
					if (conflict) writeFileSync(plan, bus);
				};
				if (read) request("read_file", { path: filename });
				if (queue || correct)
					request("create_file", { path: "unused.txt", content: "draft" });
				if (paired)
					calls.push({
						name: "read_file",
						batch: pairedCalls,
						beforeReply: compete,
					});
				else if (!queue)
					request("edit_file", proposal, pause ? undefined : compete);
				let chat;
				if (pause) {
					const args = attach ? ["--attach", filename, edit] : [edit];
					assert.equal((await headless(args, 4)).outcome, "needs_approval");
					const { summary, turn } = preview();
					assert.deepEqual(turn.approval, effect);
					if (!paired) compete();
					chat = launch("resume", summary.id);
					await chat.see("Enter to continue.");
					await chat.see(`Edit "${filename}"?`, "\r");
				} else {
					chat = launch();
					await chat.see(idle);
					const select = () =>
						chat.see(`Attached ${filename}`, `/attach "${filename}"\r`);
					if (attach && !queue && !added) await select();
					if (queue || correct) {
						await chat.see('Create "unused.txt"?', "Draft a schedule.\r");
						await chat.see("> Decline");
						if (queue) {
							await select();
							await chat.see("> Decline", `${edit}\x11`);
							compete();
							if (!restart) answer("No draft.");
							request("edit_file", proposal);
						}
						if (restart) {
							const prompt = queue
								? "Enter to start the next request."
								: "Enter to continue.";
							await chat.see(prompt, queue ? "\x03" : "\x1b");
							await chat.leave();
							chat = launch("resume", preview().summary.id);
							await chat.see(prompt);
						}
						if (added) await select();
					}
					await chat.see(`Edit "${filename}"?`, queue ? "\r" : `${edit}\r`);
				}
				await chat.see("> Decline");
				const messages = requests.at(-1).messages;
				if (attach)
					assert.deepEqual(JSON.parse(messages.at(-2).content), {
						attachments: [{ name: filename, content: original }],
					});
				if (read)
					assert.deepEqual(
						JSON.parse(
							requests
								.at(correct ? -2 : -1)
								.messages.find((message) => message.role === "tool").content,
						),
						{
							content: original,
							version: digest(original),
						},
					);
				const reply = `I edited "${filename}".`;
				answer(reply);
				await chat.see(
					conflict ? "file or its path changed" : reply,
					"\x1b[B\r",
				);
				await chat.see(idle);
				const screen = await chat.leave();
				assert.ok(!existsSync(join(project, "unused.txt")));
				assert.equal(screen.includes(reply), !conflict);
				assert.doesNotMatch(screen, /Bus 08:45|Train canceled|Platform three/);
				const { turn } = preview();
				assert.deepEqual(turn.changes, conflict ? [] : [effect]);
				if (conflict) assert.match(turn.answer, /file or its path changed/i);
				else assert.equal(turn.answer, reply);
				assert.doesNotMatch(JSON.stringify(turn), /Bus 08:45|Train canceled/);
				assert.deepEqual(
					readFileSync(plan),
					Buffer.from(conflict ? bus : updated),
				);
			}
		}
		writeFileSync(plan, original);
		request("read_file", { path: filename });
		request("read_file", { path: filename }, () => writeFileSync(plan, bus));
		request("edit_file", proposal);
		const fresh = launch();
		await fresh.see(idle);
		await fresh.see(`Edit "${filename}"?`, `${edit}\r`);
		await fresh.see("> Decline");
		assert.deepEqual(
			requests
				.at(-1)
				.messages.filter((message) => message.role === "tool")
				.map((message) => JSON.parse(message.content).content),
			[original, bus],
		);
		const newReply = `I edited "${filename}".`;
		answer(newReply);
		await fresh.see(newReply, "\x1b[B\r");
		await fresh.see(idle);
		await fresh.leave();
		assert.equal(preview().turn.answer, newReply);
		assert.deepEqual(preview().turn.changes, [effect]);
		assert.equal(readFileSync(plan, "utf8"), changedBus);
		writeFileSync(plan, updated);
		const withdraw = launch();
		await withdraw.see(idle);
		await withdraw.see("Can run now  Read a file", "/permissions\r");
		await withdraw.see("> Revoke access", "\x1b[B\x1b[B\r");
		for (const mode of ["change", "revoke"]) {
			writeFileSync(plan, updated);
			const chat = launch();
			await chat.see(idle);
			request("read_file", {
				path: filename,
				select: { kind: "range", from: 1 },
			});
			answer("Ready.");
			await chat.see("Ready.", "Check the first departure.\r");
			await chat.see(idle);
			const session = preview().summary.id;
			calls.push({
				content: "The train leaves at 09:20.",
				async beforeReply() {
					assert.equal(lastRead().content, "Train 09:20\r\n");
					assert.doesNotMatch(
						JSON.stringify(requests.at(-1)),
						/Platform three|runId|checkpoint/,
					);
					if (mode === "change") writeFileSync(plan, original);
					else await withdraw.see("Access revoked  Read a file", "\r");
				},
			});
			await chat.see("I couldn’t verify that file.", `${question}\r`);
			await chat.see(idle);
			assert.doesNotMatch(await chat.leave(), /The train leaves at 09:20/);
			assert.match(
				previewSession(scope, session).at(-1).answer,
				/couldn’t verify/,
			);
		}
		await withdraw.see(idle);
		await withdraw.leave();
		request("read_file", { path: filename });
		answer("Leaked.");
		assert.equal(
			(await headless(["Read the checklist."], 5)).outcome,
			"denied",
		);
		assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Platform three/);
		const total = requests.length;
		for (const [prompt, reply, attach] of unsupported) {
			answer(reply);
			const args = attach ? ["--attach", filename, prompt] : [prompt];
			assert.deepEqual(await headless(args, 6), {
				type: "result",
				outcome: "unresolved",
				effects: 0,
				message: unconfirmed,
			});
			assert.equal(preview().turn.answer, unconfirmed);
			assert.deepEqual(preview().turn.changes, []);
			const clean = launch();
			await clean.see(idle);
			if (attach)
				await clean.see(`Attached ${filename}`, `/attach "${filename}"\r`);
			answer(reply);
			await clean.see("The result is unconfirmed.", `${prompt}\r`);
			await clean.see(idle);
			assert.doesNotMatch(
				await clean.leave(),
				/Done\.|I created|I replaced|I updated|I changed|has been (?:changed|saved)|made the requested|changes are saved/,
			);
			assert.equal(preview().turn.answer, unconfirmed);
			assert.deepEqual(preview().turn.changes, []);
		}
		assert.equal(requests.length, total + 2 * unsupported.length);
		for (const path of ["update.txt", "README", "checklist.txt", "plan.txt"])
			assert.ok(!existsSync(join(project, path)));
		const weekend = join(project, "Weekend in June.txt");
		writeFileSync(weekend, original);
		const checklist = join(project, firstPath);
		writeFileSync(checklist, original);
		for (const reply of [
			"The attached file says your train is set to leave at 08:45.",
			"The train time is written as 08:45 in checklist.txt.",
			"The attached file says your train leaves at 08:45.",
		]) {
			const start = requests.length;
			answer(reply);
			assert.deepEqual(await headless(["--attach", firstPath, question]), {
				type: "result",
				outcome: "answered",
				effects: 0,
				answer: reply,
			});
			assert.equal(preview().turn.answer, reply);
			assert.deepEqual(preview().turn.changes, []);
			const chat = launch();
			await chat.see(idle);
			await chat.see(`Attached ${firstPath}`, `/attach "${firstPath}"\r`);
			answer(reply);
			await chat.see(reply, `${question}\r`);
			await chat.see(idle);
			assert.doesNotMatch(await chat.leave(), /unconfirmed/i);
			assert.equal(preview().turn.answer, reply);
			assert.deepEqual(preview().turn.changes, []);
			assert.equal(requests.length, start + 2);
			for (const { messages } of requests.slice(start)) {
				assert.deepEqual(JSON.parse(messages.at(-2).content), {
					attachments: [{ name: firstPath, content: original }],
				});
				assert.equal(messages.at(-1).content, question);
			}
			assert.deepEqual(readFileSync(checklist), Buffer.from(original));
		}
		for (const [path, reply, supported, attach, correct] of reportedEdits) {
			writeFileSync(join(project, path), original);
			if (correct)
				request("create_file", { path: "unused.txt", content: "draft" });
			request("edit_file", { ...attempt, path });
			let chat;
			if (correct) {
				writeFileSync(checklist, original);
				chat = launch();
				await chat.see(idle);
				await chat.see("Attached checklist.txt", "/attach checklist.txt\r");
				await chat.see('Create "unused.txt"?', "Draft a schedule.\r");
				await chat.see(`Edit "${path}"?`, `${edit}\r`);
			} else if (attach) {
				writeFileSync(checklist, original);
				assert.equal(
					(await headless(["--attach", "checklist.txt", edit], 4)).outcome,
					"needs_approval",
				);
				chat = launch("resume", preview().summary.id);
				await chat.see("Enter to continue.");
				await chat.see(`Edit "${path}"?`, "\r");
			} else {
				chat = launch();
				await chat.see(idle);
				await chat.see(`Edit "${path}"?`, `${edit}\r`);
			}
			await chat.see("> Decline");
			answer(reply);
			await chat.see(
				supported ? reply : "The result is unconfirmed.",
				"\x1b[B\r",
			);
			await chat.see(idle);
			assert.equal((await chat.leave()).includes(reply), supported);
			const { turn } = preview();
			assert.equal(turn.answer, supported ? reply : unconfirmed);
			assert.deepEqual(turn.changes, [
				{ description: "Edit a file", details: [`Path ${path}`] },
			]);
			assert.equal(readFileSync(join(project, path), "utf8"), updated);
			if (attach && path !== "checklist.txt")
				assert.equal(readFileSync(checklist, "utf8"), original);
			if (path === "June.txt")
				assert.equal(readFileSync(weekend, "utf8"), original);
		}
		writeFileSync(checklist, original);
		writeFileSync(plan, original);
		for (const [paths, reply] of [
			[[firstPath], labeled],
			[[firstPath], checked],
			[[firstPath], markedTime],
			[[firstPath, filename], both],
		]) {
			const args = [...paths.flatMap((path) => ["--attach", path]), edit];
			answer(reply);
			assert.deepEqual(await headless(args, 6), {
				type: "result",
				outcome: "unresolved",
				effects: 0,
				message: unconfirmed,
			});
			assert.deepEqual(preview().turn.changes, []);
			assert.equal(preview().turn.answer, unconfirmed);
			const neither = launch();
			await neither.see(idle);
			for (const [index, path] of paths.entries()) {
				await neither.see(
					`Attached ${paths.slice(0, index + 1).join(", ")}`,
					`/attach "${path}"\r`,
				);
			}
			answer(reply);
			await neither.see("The result is unconfirmed.", `${edit}\r`);
			await neither.see(idle);
			assert.equal((await neither.leave()).includes(reply), false);
			assert.deepEqual(preview().turn.changes, []);
			assert.equal(preview().turn.answer, unconfirmed);
			assert.equal(readFileSync(checklist, "utf8"), original);
			assert.equal(readFileSync(plan, "utf8"), original);
		}
		for (const {
			second,
			conflict,
			interactive,
			correct,
			repeat,
			split,
			extra,
			resumeAgain,
			single,
			attach,
			reply = `I edited ${firstPath}.`,
			unsupported,
		} of batches) {
			const same = firstPath === second;
			writeFileSync(join(project, firstPath), original);
			writeFileSync(join(project, second), original);
			const batch = [
				{ name: "edit_file", args: { ...proposal, path: firstPath } },
				{
					name: "edit_file",
					args: same
						? { path: second, oldText: "09:20", newText: "10:00" }
						: { ...proposal, path: second },
				},
			];
			if (split) {
				request("edit_file", batch[0].args);
				request("create_file", { path: "unused.txt", content: "draft" });
				request("edit_file", batch[1].args);
			} else {
				if (correct)
					request("create_file", { path: "unused.txt", content: "draft" });
				calls.push({
					name: "edit_file",
					batch: single ? batch.slice(0, 1) : batch,
				});
			}
			let chat;
			if (interactive || correct || split) {
				chat = launch();
				await chat.see(idle);
				if (correct || split)
					await chat.see(`Attached ${firstPath}`, `/attach "${firstPath}"\r`);
				if (correct) {
					await chat.see('Create "unused.txt"?', "Draft a schedule.\r");
					if (!same) {
						await chat.see(`Attached ${second}`, `/attach "${second}"\r`);
						if (repeat)
							await chat.see(
								`Attached ${second}, ${firstPath}`,
								`/attach "${firstPath}"\r`,
							);
					}
				}
				await chat.see(`Edit "${firstPath}"?`, `${edit}\r`);
				if (conflict) writeFileSync(join(project, second), bus);
			} else {
				const args = !attach
					? [edit]
					: same
						? ["--attach", firstPath, edit]
						: ["--attach", firstPath, "--attach", second, edit];
				assert.equal((await headless(args, 4)).outcome, "needs_approval");
				if (conflict) writeFileSync(join(project, second), bus);
				chat = launch("resume", preview().summary.id);
				await chat.see("Enter to continue.");
				await chat.see(`Edit "${firstPath}"?`, "\r");
			}
			await chat.see("> Decline");
			if (split) {
				await chat.see('Create "unused.txt"?', "\x1b[B\r");
				if (!same)
					await chat.see(`Attached ${second}`, `/attach "${second}"\r`);
				if (extra)
					await chat.see(
						`Attached ${second}, other.txt`,
						"/attach other.txt\r",
					);
				await chat.see(
					`Edit "${second}"?`,
					same
						? "Change it again to 10:00.\r"
						: "Update the second file too.\r",
				);
				await chat.see("> Decline");
			} else if (!single) {
				await chat.see(`Edit "${second}"?`, "\x1b[B\r");
				await chat.see("> Decline");
			}
			if (resumeAgain) {
				await chat.see("Enter to continue.", "\x1b");
				await chat.leave();
				assert.equal(preview().turn.changes.length, 1);
				assert.equal(readFileSync(checklist, "utf8"), updated);
				chat = launch("resume", preview().summary.id);
				await chat.see("Enter to continue.");
				await chat.see(`Edit "${second}"?`, "\r");
				await chat.see("> Decline");
			}
			answer(reply);
			await chat.see(
				conflict
					? "file or its path changed"
					: unsupported
						? "The result is unconfirmed."
						: reply,
				"\x1b[B\r",
			);
			await chat.see(idle);
			const screen = await chat.leave();
			assert.doesNotMatch(screen, /Bus 08:45|Train canceled|Platform three/);
			const { turn } = preview();
			assert.equal(screen.includes(reply), !conflict && !unsupported);
			if (conflict) assert.match(turn.answer, /file or its path changed/i);
			else assert.equal(turn.answer, unsupported ? unconfirmed : reply);
			assert.deepEqual(
				turn.changes,
				(conflict || single ? [firstPath] : [firstPath, second]).map(
					(path) => ({
						description: "Edit a file",
						details: [`Path ${path}`],
					}),
				),
			);
			assert.equal(
				readFileSync(join(project, firstPath), "utf8"),
				same ? finalTime : updated,
			);
			assert.equal(
				readFileSync(join(project, second), "utf8"),
				conflict ? bus : single ? original : same ? finalTime : updated,
			);
		}
		assert.equal(calls.length, 0);
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

if (!check) await testFiles();
verifyFiles();
console.log(
	"Attachment, scoped reads, approvals and verified file changes passed.",
);
