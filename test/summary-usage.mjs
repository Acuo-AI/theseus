import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
import { createEngine } from "@acuo/theseus/engine";
import { listSessions } from "@acuo/theseus/sessions";
import { reportUsage } from "./node_modules/@acuo/theseus/.build/inspection.js";
import {
	lastRequest,
	measurements,
} from "./node_modules/@acuo/theseus/.build/inspection-store.js";
import { createHost as orders } from "./orders.mjs";
import { interactive } from "./terminal-client.mjs";

const host = fileURLToPath(import.meta.url);
const cli = resolve("node_modules/@acuo/theseus/.build/cli.js");
const idle = "Ctrl+D to exit.";
const introduction = `${"June ".repeat(1200)}Ready.`;

async function until(observed) {
	const signal = AbortSignal.timeout(20000);
	while (!observed()) await delay(10, undefined, { signal });
}

export function createHost(options) {
	const client = process.env.TEST_SUMMARY_CLIENT;
	const record = (value) => appendFileSync("charges", `${value}\n`);
	const target = orders({
		...options,
		engine: createEngine({ contextTokens: 2048, outputTokens: 384 }),
		async *model({ input }, signal, context) {
			if (context.purpose === "compaction") {
				record("summary 3");
				reportUsage({ totalTokens: 3 });
				const price = () => {
					reportUsage({ cost: 0.28 });
					reportUsage({ cost: 0.28 });
					record("price 0.28");
				};
				if (process.env.TEST_SUMMARY_PRICE === "immediate") price();
				else void until(() => existsSync("release")).then(price);
				yield { kind: "candidate", text: "June was confirmed." };
				return;
			}
			if (client === "script")
				await target.harness.compaction.summarize(
					[{ role: "assistant", content: introduction }],
					signal,
				);
			record(`${input} 2 0.02`);
			reportUsage({ totalTokens: 2, cost: 0.02 });
			yield {
				kind: "candidate",
				text:
					input === "start"
						? introduction
						: input === "next"
							? "Next."
							: "Finished.",
			};
		},
	});
	if (client === "direct") delete target.assignment;
	return target;
}

async function check(client, price) {
	const cwd = mkdtempSync(join(tmpdir(), "summary usage "));
	const options = {
		cwd,
		timeout: 30000,
		env: {
			...process.env,
			HOME: cwd,
			USERPROFILE: cwd,
			NO_COLOR: "1",
			TEST_SUMMARY_CLIENT: client,
			TEST_SUMMARY_PRICE: price,
		},
	};
	const script = client === "script";
	const later = price === "next";
	const ledger = () =>
		readFileSync(join(cwd, "charges"), "utf8").trim().split("\n");
	const release = () => writeFileSync(join(cwd, "release"), "");
	const inspect = () =>
		execFileSync(process.execPath, [cli, "inspect", "--last"], {
			...options,
			encoding: "utf8",
		});
	let terminal;
	let done;
	try {
		if (script) {
			const child = spawn(
				process.execPath,
				[cli, "run", "--host", host, "--format", "json", "continue"],
				options,
			);
			done = Promise.all([once(child, "close"), text(child.stderr)]);
			child.stdin.end();
			let output = "";
			child.stdout.setEncoding("utf8").on("data", (chunk) => {
				output += chunk;
			});
			await until(() => output.includes("\n"));
			assert.equal(JSON.parse(output).answer, "Finished.");
		} else {
			terminal = interactive(options, "--host", host);
			await terminal.see(idle);
			await terminal.see("Ready.", "start\r");
			await terminal.see(idle);
			await terminal.see("Finished.", "continue\r");
			await terminal.see(idle);
		}
		const scope = {
			project: cwd,
			directory: join(cwd, ".theseus", "sessions"),
			host,
		};
		const [{ id: session }] = listSessions(scope);
		const owner = { ...scope, session };
		await until(() => lastRequest(owner)?.stableAnswer !== undefined);
		const initial = lastRequest(owner);
		const charges = [
			[
				"summary",
				{ totalTokens: 3, ...(price === "immediate" ? { cost: 0.28 } : {}) },
			],
			["conversation", { totalTokens: 2, cost: 0.02 }],
		];
		assert.deepEqual(
			initial.requests.map(({ purpose, usage }) => [purpose, usage]),
			script ? charges.reverse() : charges,
		);
		if (later) {
			await terminal.see("Next.", "next\r");
			await terminal.see(idle);
		}
		const latest = lastRequest(owner);
		release();
		await until(() => ledger().includes("price 0.28"));
		if (script) {
			const [[status], errors] = await done;
			assert.equal(status, 0, errors);
		} else {
			await terminal.leave();
			terminal = undefined;
		}
		const records = measurements(owner);
		const expected = structuredClone(initial);
		expected.requests.find(
			(request) => request.purpose === "summary",
		).usage.cost = 0.28;
		assert.deepEqual(records[script ? 0 : 1], expected);
		assert.deepEqual(lastRequest(owner), later ? latest : expected);
		assert.match(
			inspect(),
			later ? /2 tokens\nCost 0\.02/ : /5 tokens\nCost 0\.3/,
		);
		const entries = ledger();
		assert.deepEqual(
			entries.filter(
				(value) => value.startsWith("summary") || value.startsWith("price"),
			),
			["summary 3", "price 0.28"],
		);
		if (!script) {
			terminal = interactive(options, "resume", session, "--host", host);
			await terminal.see(later ? "Next." : "Finished.");
			await terminal.see(idle);
			await terminal.see(later ? "9 tokens" : "7 tokens", "/usage\r");
			await terminal.see(later ? "Cost 0.34" : "Cost 0.32");
			await terminal.see(idle, "\x1b");
			assert.deepEqual(ledger(), entries);
		}
	} finally {
		release();
		await terminal?.leave();
		await done;
		rmSync(cwd, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	for (const client of ["assignment", "direct"])
		for (const price of ["immediate", "late", "next"])
			await check(client, price);
	await check("script", "late");
}
