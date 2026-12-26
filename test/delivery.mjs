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
			reportUsage({ inputTokens: 5, outputTokens: 2 });
			if (previous) return reportUsage({ cost: 0.03 });
			void until(() => existsSync(join(folder, "price"))).then(() => {
				reportUsage({ cost: 0.03 });
				reportUsage({ cost: 0.03 });
				append("priced");
			});
		},
	};
	const tasks = [title, summary];
	const close = order.close;
	const closing = process.env.TEST_CLOSING;
	if (process.env.TEST_DIRECT) delete order.assignment;
	if (closing) {
		order.maintenance = [
			{
				...summary,
				run(input) {
					assert.equal(input.text, answer);
					append("summary");
				},
			},
		];
		order.close = async () => {
			close();
			if (!used) return;
			append("closing");
			await until(() => existsSync(join(folder, "release")));
			append(closing);
			if (closing === "failed") throw new Error("private shutdown failure");
		};
		return order;
	}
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

async function closing(client, result) {
	const cwd = mkdtempSync(join(tmpdir(), "handoff "));
	const file = join(cwd, "ledger");
	writeFileSync(file, "");
	const log = () => readFileSync(file, "utf8").trim().split("\n");
	const release = () => writeFileSync(join(cwd, "release"), "");
	const fixture = `
		import { appendFileSync } from "node:fs"
		const output = process.stdout.write.bind(process.stdout)
		let seen = false
		process.stdout.write = (value, ...args) => {
			const sent = output(value, ...args)
			if (!seen && String(value).includes(${JSON.stringify(answer)})) {
				seen = true
				appendFileSync("ledger", "displayed\\n")
			}
			return sent
		}
	`;
	const options = {
		cwd,
		timeout: 30000,
		env: {
			...process.env,
			HOME: cwd,
			USERPROFILE: cwd,
			NO_COLOR: "1",
			TEST_DELIVERY: cwd,
			TEST_CLOSING: result,
			TEST_DIRECT: client === "direct" ? "1" : "",
		},
	};
	const inspect = () =>
		execFileSync(process.execPath, [executable, "inspect", "--last"], {
			...options,
			encoding: "utf8",
		});
	let terminal;
	let script;
	try {
		if (client === "script") {
			const child = spawn(
				process.execPath,
				[
					"--import",
					`data:text/javascript,${encodeURIComponent(fixture)}`,
					executable,
					"run",
					"--format",
					"json",
					"--host",
					host,
					question,
				],
				options,
			);
			script = Promise.all([
				once(child, "close"),
				text(child.stdout),
				text(child.stderr),
			]);
			child.stdin.end();
		} else {
			terminal = interactive({ ...options, fixture }, "--host", host);
			await terminal.see(idle);
			terminal.send(`${question}\r`);
		}
		await until(() => log().includes("closing"));
		const pending = inspect();
		assert.match(pending, /No final result has been recorded/);
		assert.doesNotMatch(
			pending,
			/Answered\.|First useful answer|Stable answer|Presentation summary/,
		);
		assert.deepEqual(log(), ["read", "closing"]);
		release();
		const failed = result === "failed";
		if (script) {
			const [[status], out, error] = await script;
			assert.equal(status, failed ? 1 : 0, error);
			const reply = JSON.parse(out);
			assert.equal(reply.outcome, failed ? "failed" : "answered");
			assert.equal(reply.answer, failed ? undefined : answer);
		} else {
			await terminal.see(failed ? "The request failed." : answer);
			if (failed) await terminal.see("Use Tab in /sessions");
			await terminal.see(idle);
		}
		if (failed) {
			const report = inspect();
			assert.match(report, /The request failed/);
			assert.doesNotMatch(
				report,
				/Answered\.|First useful answer|Stable answer|Presentation summary/,
			);
			assert.deepEqual(log(), ["read", "closing", "failed"]);
			if (terminal) {
				await terminal.see("Conversations, newest first", "/sessions\r");
				await terminal.see(answer, "\t");
				await terminal.see("Conversations, newest first", "\x1b");
				await terminal.see(idle, "\x1b");
				await terminal.leave();
				terminal = undefined;
			}
			const [session] = listSessions({
				project: cwd,
				host,
				directory: join(cwd, ".theseus", "sessions"),
			});
			terminal = interactive(options, "resume", session.id, "--host", host);
			await terminal.see(answer);
			await terminal.see(idle);
			assert.deepEqual(log(), [
				"read",
				"closing",
				"failed",
				...(script ? [] : ["displayed"]),
			]);
			assert.equal(inspect(), report);
		} else {
			await until(() => log().includes("summary"));
			assert.deepEqual(log(), [
				"read",
				"closing",
				"closed",
				"displayed",
				"summary",
			]);
			assert.match(
				inspect(),
				/Answered\.[\s\S]*First useful answer[\s\S]*Stable answer/,
			);
		}
	} finally {
		release();
		await terminal?.leave();
		rmSync(cwd, { recursive: true, force: true });
	}
}

async function resume(required, batches, owner) {
	const summaries = [];
	const reports = [];
	const prices = [];
	const options = {
		onMaintenance(report) {
			reports.push(report);
			throw new Error("Reporting failed.");
		},
	};
	let service;
	let ready = false;
	const open = () => {
		const target = orders({
			orders: service,
			approve: () =>
				ready || service.changes < batches - 1 ? true : undefined,
			async *model({ results }) {
				if (results.length < batches)
					yield {
						kind: "calls",
						calls: [
							{
								id: String(results.length),
								name: "hold",
								arguments: { order: 218 },
							},
						],
					};
				else yield { kind: "candidate", text: "Saved." };
			},
		});
		service = target.orders;
		target.expectedEffects = (input) => {
			assert.equal(input, "Hold order 218.");
			return Array.from({ length: required }, () => ({
				name: "hold",
				arguments: { order: 218 },
			}));
		};
		target.maintenance = [
			{
				after: "start",
				owner: "independent",
				signal: new AbortController().signal,
				purpose: "title",
				authorize: (_, signal) => signal,
				run(_, { reportUsage }) {
					reportUsage({ totalTokens: 4 });
					prices.push(() => reportUsage({ cost: 0.02 }));
				},
			},
			{
				after: "answer",
				owner,
				...(owner === "independent" && {
					signal: new AbortController().signal,
				}),
				purpose: "summary",
				authorize: (_, signal) => signal,
				run(input, { reportUsage }) {
					summaries.push(input.text);
					reportUsage({ totalTokens: 3 });
					const price = () => reportUsage({ cost: 0.28 });
					prices.push(price);
					if (batches === 1) price();
				},
			},
		];
		return target;
	};
	const runId = "receipt";
	const pending = await runHost(
		open(),
		{
			kind: "start",
			input: "Hold order 218.",
			runId,
		},
		options,
	);
	assert.equal(pending.report.status, "needs_approval");
	await until(() => reports.length === 1);
	assert.deepEqual(reports[0].usage, [{ totalTokens: 4 }]);
	const title = structuredClone(reports[0]);
	if (batches === 1) prices[0]();
	assert.equal(service.changes, batches - 1);
	const held = await runHost(open(), {
		kind: "suspend",
		runId,
		revision: pending.event.revision,
	});
	assert.deepEqual(summaries, []);
	ready = true;
	const result = await runHost(
		open(),
		{
			kind: "resume",
			runId,
			revision: held.revision,
		},
		options,
	);
	assert.equal(result.kind, "candidate");
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(summaries, batches === required ? ["Saved."] : []);
	assert.equal(reports.length, summaries.length + 1);
	const summary = reports[1] && structuredClone(reports[1]);
	if (summary) {
		assert.deepEqual(summary.usage, [
			{ totalTokens: 3, ...(batches === 1 ? { cost: 0.28 } : {}) },
		]);
		summary.usage[0].cost = 0.28;
	}
	for (const price of prices.reverse()) {
		price();
		price();
	}
	title.usage[0].cost = 0.02;
	assert.deepEqual(reports, summary ? [title, summary] : [title]);
	assert.equal(result.text, "Saved.");
	assert.equal(service.changes, batches);
	assert.equal(service.attempts, batches);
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
			TEST_DIRECT: client === "direct" ? "1" : "",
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
		await until(() => log().includes("summary 7"));
		if (!previous) {
			if (client === "host") {
				await until(() => reports.length === 2);
				assert.deepEqual(reports[1].usage, [
					{ inputTokens: 5, outputTokens: 2 },
				]);
			} else {
				await until(() => inspect().includes("Maintenance finished"));
				assert.match(inspect(), /Cost 0\.02/);
			}
			release("price");
			await until(() => log().includes("priced"));
		}
		await done;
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
				assert.deepEqual(
					reports.flatMap((item) => item.usage),
					[
						{ totalTokens: 4, cost: 0.02 },
						{ inputTokens: 5, outputTokens: 2, cost: 0.03 },
					],
				);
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
		release("price");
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
		await exercise("direct", false);
		await exercise("script", false, true);
		await exercise("terminal", false, true);
		for (const client of ["script", "terminal", "direct"])
			for (const status of ["closed", "failed"]) await closing(client, status);
		for (const batches of [1, 2])
			for (const required of [batches, batches + 1])
				for (const owner of ["reply", "independent"])
					await resume(required, batches, owner);
	}
}
