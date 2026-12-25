import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runHost } from "@acuo/theseus/host";
import { listSessions, openSession } from "@acuo/theseus/sessions";
import { createHost as orders } from "./orders.mjs";
import { interactive } from "./terminal-client.mjs";

const question = "When does order 218 ship?";
const answer = "Order 218 ships on May 12.";
const host = fileURLToPath(import.meta.url);
const executable = resolve("node_modules/@acuo/theseus/.build/cli.js");
const idle = "Ctrl+D to exit.";

async function until(condition) {
	const signal = AbortSignal.timeout(15000);
	while (!condition()) await delay(10, undefined, { signal });
}

export function createHost(
	options,
	folder = process.env.TEST_DELIVERY,
	previous = process.env.TEST_PREVIOUS === "1",
) {
	const order = orders(options);
	const append = (value) =>
		appendFileSync(join(folder, "ledger"), `${value}\n`);
	const execute = order.orders.execute;
	let used = false;
	order.orders.execute = (request, signal) => {
		used = true;
		append("read");
		return execute(request, signal);
	};
	const title = {
		after: "start",
		owner: "reply",
		purpose: "title",
		authorize: (_, signal) => signal,
		async run(_, { signal, reportUsage }) {
			signal?.addEventListener("abort", () => append("title stopped"), {
				once: true,
			});
			append("title started");
			await until(() => existsSync(join(folder, "title")));
			if (process.env.TEST_STOP_AFTER_ANSWER === "1") process.emit("SIGINT");
			append("title 4");
			reportUsage({ totalTokens: 4, cost: 0.02 });
			reportUsage({ totalTokens: 4, cost: 0.02 });
			if (process.env.TEST_EXIT_AFTER_TITLE === "1")
				setImmediate(() => process.exit(43));
			throw new Error("private title failure");
		},
	};
	const summary = {
		after: "answer",
		owner: "independent",
		signal: new AbortController().signal,
		purpose: "summary",
		authorize: (_, signal) => signal,
		async run(input, { reportUsage }) {
			append("summary started");
			await until(() => existsSync(join(folder, "summary")));
			input.text = "Obsolete reply";
			append("summary 7");
			reportUsage({ inputTokens: 5, outputTokens: 2, cost: 0.03 });
		},
	};
	const tasks = [title, summary];
	const close = order.close;
	if (!previous) order.maintenance = tasks;
	order.close = async () => {
		close();
		if (used && previous)
			await Promise.allSettled(
				tasks.map((task) => task.run({}, { reportUsage() {} })),
			);
	};
	return order;
}

async function exercise(client, previous, interrupt = false) {
	const folder = mkdtempSync(join(tmpdir(), "delivery "));
	const file = join(folder, "ledger");
	writeFileSync(file, "");
	const log = () => readFileSync(file, "utf8").trim().split("\n");
	const options = {
		cwd: folder,
		timeout: 30000,
		env: {
			...process.env,
			HOME: folder,
			USERPROFILE: folder,
			TEST_DELIVERY: folder,
			TEST_PREVIOUS: previous ? "1" : "0",
			TEST_STOP_AFTER_ANSWER: client === "script" && !previous ? "1" : "0",
			TEST_EXIT_AFTER_TITLE: client === "script" && interrupt ? "1" : "0",
			NO_COLOR: "1",
		},
	};
	const inspect = () =>
		execFileSync(process.execPath, [executable, "inspect", "--last"], {
			...options,
			encoding: "utf8",
		});
	let next;
	let done;
	let worker;
	let response;
	let reported;
	const reports = [];
	const output = [];
	const release = (key) => writeFileSync(join(folder, key), "");
	try {
		if (client === "host") {
			const order = createHost({ approve: () => false }, folder, previous);
			done = runHost(
				order,
				{ kind: "start", runId: "read", input: question },
				{
					onEvent(event) {
						output.push(event.kind);
					},
					onMaintenance(report) {
						reports.push(report);
					},
				},
			).then((reply) => {
				response = reply;
				reported = reply.text;
			});
		} else if (client === "script") {
			const child = spawn(
				process.execPath,
				[executable, "run", "--host", host, "--format", "jsonl", question],
				options,
			);
			done = once(child, "close");
			const errors = text(child.stderr);
			let raw = "";
			child.stdout.setEncoding("utf8").on("data", (chunk) => {
				raw += chunk;
				while (raw.includes("\n")) {
					const end = raw.indexOf("\n");
					const line = JSON.parse(raw.slice(0, end));
					output.push(line.type);
					if (line.type === "result") reported = line.answer;
					raw = raw.slice(end + 1);
				}
			});
			child.stdin.end();
			done = done.then(async ([status]) =>
				assert.equal(status, interrupt ? 43 : 0, await errors),
			);
		} else {
			worker = interactive(options, "--host", host);
			await worker.see(idle);
			done = worker.see(answer, `${question}\r`).then(async () => {
				await worker.see(idle);
				reported = answer;
			});
		}
		await until(
			() =>
				log().includes("title started") && log().includes("summary started"),
		);
		if (previous) assert.equal(reported, undefined);
		else {
			await until(() => reported !== undefined);
			assert.equal(reported, answer);
			if (client !== "host") {
				const before = inspect();
				assert.match(before, /Answered\./);
				assert.match(before, /First useful answer/);
				assert.match(before, /Stable answer/);
				assert.doesNotMatch(before, /Maintenance finished/);
			}
			if (client === "terminal" && interrupt) {
				worker.send("\x03");
				await until(() => log().includes("title stopped"));
			}
			if (client === "script") {
				if (interrupt) {
					release("title");
					await done;
					const after = inspect();
					assert.match(after, /Answered\./);
					assert.match(after, /4 tokens/);
					assert.match(after, /Presentation summary .*completion unrecorded/);
					assert.doesNotMatch(after, /Maintenance finished/);
				}
				const scope = {
					project: folder,
					host,
					directory: join(folder, ".theseus", "sessions"),
				};
				const [session] = listSessions(scope);
				const reopened = openSession({ ...scope, id: session.id });
				try {
					assert.deepEqual(
						reopened.history().map((item) => item.content),
						[question, answer],
					);
				} finally {
					reopened.close();
				}
				next = interactive(options, "resume", session.id, "--host", host);
				await next.see(idle);
				await next.see(
					interrupt ? "3 model requests" : "2 model requests",
					"/usage\r",
				);
				if (interrupt) await next.see("4 tokens");
				await next.see(idle, "\x1b");
				if (interrupt) {
					assert.equal(log().filter((line) => line === "read").length, 1);
					assert.equal(
						log().filter((line) => line === "summary started").length,
						1,
					);
					assert.equal(output.at(-1), "result");
					return;
				}
			}
		}
		release("title");
		await until(() => log().includes("title 4"));
		if (previous) assert.equal(reported, undefined);
		release("summary");
		await done;
		await until(() => log().includes("summary 7"));
		assert.equal(reported, answer);
		assert.equal(log().filter((line) => line === "read").length, 1);
		assert.deepEqual(
			log().filter((line) => / \d+$/.test(line)),
			["title 4", "summary 7"],
		);
		if (client === "host") {
			assert.equal(response.text, answer);
			assert.equal(output.at(-1), "candidate");
			if (!previous) {
				await until(() => reports.length === 2);
				assert.deepEqual(
					reports.map((item) => item.result),
					["failed", "completed"],
				);
				assert.equal(reports.flatMap((item) => item.usage).length, 2);
			}
		} else if (!previous) {
			await until(() => inspect().includes("Maintenance finished"));
			const report = inspect();
			assert.match(report, /Answered\./);
			if (client === "script" || interrupt) {
				assert.match(report, /Title .*cancelled/);
				assert.ok(log().includes("title stopped"));
			} else assert.match(report, /Title .*failed/);
			assert.match(report, /Presentation summary .*completed/);
			assert.match(report, /4 model requests/);
			assert.match(report, /11 tokens/);
			assert.match(report, /Cost 0\.05/);
			assert.doesNotMatch(report, /private|Obsolete/);
			const terminal = next ?? worker;
			await terminal.see("4 model requests", "/usage\r");
			await terminal.see("11 tokens");
			await terminal.see("Cost 0.05");
			await terminal.see(idle, "\x1b");
			assert.equal(inspect(), report);
		}
		if (client === "script") {
			assert.equal(output.at(-1), "result");
			assert.equal(output.filter((kind) => kind === "result").length, 1);
		}
	} finally {
		release("title");
		release("summary");
		await next?.leave();
		await worker?.leave();
		rmSync(folder, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const previous = process.argv.includes("--previous");
	for (const client of ["host", "script", "terminal"])
		await exercise(client, previous);
	if (!previous) {
		await exercise("script", false, true);
		await exercise("terminal", false, true);
	}
}
