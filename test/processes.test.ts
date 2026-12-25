import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { RunState } from "../src/index.js";
import { createToolAccess, type ApproveTool } from "../src/permissions.ts";
import {
	processDiagnostic,
	processTool,
	type ProcessOptions,
	type ProcessOutput,
} from "../src/processes.ts";
import { createToolSettings } from "../src/tool-settings.ts";
import {
	createRecoverableDispatcher,
	type RecoveryRecord,
	type ToolRequest,
} from "../src/tools.ts";

function fixture(t: TestContext) {
	const base = realpathSync.native(
		mkdtempSync(join(tmpdir(), "command tests ")),
	);
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const project = join(base, "work tree");
	const cwd = join(project, "first folder");
	const directory = join(base, "private");
	const changed = join(cwd, "change");
	const starts = join(cwd, "starts");
	mkdirSync(cwd, { recursive: true });
	const env = {
		PATH: dirname(process.execPath),
		HOME: base,
		USERPROFILE: base,
		...(process.platform === "win32"
			? { SystemRoot: process.env.SystemRoot }
			: {}),
	};
	const scope = { project, directory, env };
	const script = join(project, "local task.cjs");
	writeFileSync(
		script,
		String.raw`
		const fs = require("node:fs");
		const {spawn} = require("node:child_process");
		const [task, ...args] = process.argv.slice(2);
		fs.appendFileSync("starts", task + "\n");
		if (task === "echo") {
			process.stdin.once("end", () => {
				console.log("ready");
				const timer = setInterval(() => {
					if (fs.existsSync("ack")) {
						clearInterval(timer);
						process.stderr.write("\x1b[2J\r\nAllow once\u202e");
						process.stdout.write(JSON.stringify([process.cwd(), ...args]));
					}
				}, 10);
				setTimeout(() => process.exit(9), 10000).unref();
			});
			process.stdin.resume();
		} else if (task === "split") {
			const hidden = fs.readFileSync("hidden", "utf8");
			process.stdout.write("first " + hidden.slice(0,4));
			process.stderr.write("second " + hidden.slice(0,9));
			setTimeout(() => {
				process.stdout.write(hidden.slice(4) + " last");
				process.stderr.write(hidden.slice(9));
			}, 80);
		} else if (task === "environment") {
			process.stdout.write(JSON.stringify(args.map(name => process.env[name])));
		} else if (task === "fail" || task === "partial") {
			if (task === "partial") fs.appendFileSync("change", "one\n");
			console.log("success");
			process.exitCode = 7;
		} else if (task === "write") {
			fs.appendFileSync("change", "one\n");
		} else if (task === "tree") {
			const handoff = args[0] === "handoff";
			const direct = args[0] === "direct";
			const child = spawn(process.execPath, [__filename, handoff ? "launcher" : "leaf", args[0], String(process.pid)], {
				detached: direct || args[0] === "detached",
				windowsHide: true,
				stdio: ["ignore", "inherit", "inherit"]
			});
			fs.writeFileSync("root", String(process.pid));
			if (direct) child.unref();
			else if (handoff) {
				child.once("exit", () => fs.writeFileSync("released", ""));
				setInterval(() => {
					if (fs.existsSync("finished")) process.exit(0);
				}, 10);
				setTimeout(() => process.exit(8), 5000).unref();
			} else {
				process.on("SIGTERM", () => {});
				child.once("close", () => process.exit(0));
			}
		} else if (task === "launcher") {
			fs.writeFileSync("launcher", String(process.pid));
			spawn(process.execPath, [__filename, "leaf", "handoff"], {
				detached: true,
				windowsHide: true,
				stdio: ["ignore", "inherit", "inherit"]
			}).unref();
		} else if (task === "leaf") {
			fs.writeFileSync("leaf", String(process.pid));
			fs.appendFileSync("change", "one\n");
			setTimeout(() => {
				fs.writeFileSync("finished", "done");
				fs.appendFileSync("change", "two\n");
				process.exit(7);
			}, 2000);
			if (args[0] === "handoff" || args[0] === "direct") {
				const gate = setInterval(() => {
					if (args[0] === "handoff" && !fs.existsSync("released")) return;
					if (args[0] === "direct") {
						try {
							process.kill(Number(args[1]), 0);
							return;
						} catch (error) {
							if (error.code !== "ESRCH") throw error;
						}
					}
					clearInterval(gate);
					console.log("written");
				}, 10);
			} else console.log("written");
		} else if (task === "wait") {
			process.on("SIGTERM", () => {});
			setTimeout(() => process.exit(7), 20000);
			console.log("waiting");
		}
	`,
	);
	let serial = 0;
	function request(task: string, ...args: string[]): ToolRequest {
		return {
			runId: "local",
			call: {
				id: String(++serial),
				name: "run_command",
				arguments: {
					executable: process.execPath,
					args: [script, task, ...args],
					cwd: "first folder",
				},
			},
		};
	}
	const settings = createToolSettings(scope);
	const prompts: string[] = [];
	const output: ProcessOutput[] = [];
	const stop = new AbortController();
	t.after(() => stop.abort());
	const approve: ApproveTool = (_, _signal, prompt) => {
		prompts.push(prompt);
		return true;
	};
	let state: RunState | undefined;
	let record: RecoveryRecord | undefined;
	const journal = {
		load: () => structuredClone(record),
		commit(next: RecoveryRecord, previous: number) {
			if ((record?.revision ?? 0) !== previous) return false;
			record = structuredClone(next);
			return true;
		},
	};
	function open(options: ProcessOptions = {}, decide = approve) {
		const tool = processTool({
			...scope,
			onOutput: (event) => output.push(event),
			...options,
		});
		const access = createToolAccess({
			store: { load: () => structuredClone(state), commit: () => false },
			journal,
			tools: () => [tool],
			settings,
			approve: decide,
		});
		const dispatcher = createRecoverableDispatcher(access);
		function dispatch({ runId, call }: ToolRequest) {
			const revision = (state?.revision ?? 0) + 1;
			state = {
				version: 1,
				runId,
				revision,
				status: "waiting",
				instructions: "",
				input: "Run a command",
				pending: [call],
				results: [],
				tools: dispatcher.discover(),
			};
			return dispatcher.dispatch(
				{ version: 1, runId, revision, kind: "resumed", pending: [call] },
				stop.signal,
			);
		}
		async function call(req: ToolRequest, before?: () => void) {
			const [handler] = access.handlers();
			const signal = await handler.authorize(req, stop.signal);
			if (!(signal instanceof AbortSignal)) return signal;
			before?.();
			const result = await handler.execute(req, { signal, progress() {} });
			if (result) assert.ok(await access.verifyResult(result));
			return result;
		}
		return { tool, access, dispatch, call };
	}
	function lookupChange(request: ToolRequest) {
		if (!existsSync(changed)) return;
		return { ...request, receipt: { content: readFileSync(changed, "utf8") } };
	}
	return {
		scope,
		cwd,
		starts,
		changed,
		request,
		open,
		output,
		prompts,
		settings,
		stop,
		lookupChange,
		journal,
	};
}

test("approval preserves literal arguments and streams both pipes without a terminal or stdin", async (t) => {
	const f = fixture(t);
	const args = [
		"",
		"two words",
		'"quoted"',
		"$HOME",
		"a&&b",
		"c\\",
		"雪",
		"\nAllow once",
		"\x1b[2J",
	];
	const request = f.request("echo", ...args);
	const host = f.open({
		onOutput(event) {
			f.output.push(event);
			if (event.text.includes("ready")) writeFileSync(join(f.cwd, "ack"), "");
		},
	});
	const { status, results } = await host.dispatch(request);
	assert.equal(status, "complete");
	assert.deepEqual(results[0].outcome, {
		kind: "value",
		value: {
			exitCode: 0,
			stdout: `ready\n${JSON.stringify([f.cwd, ...args])}`,
			stderr: "\x1b[2J\r\nAllow once\u202e",
		},
	});
	assert.equal(f.prompts.length, 1);
	assert.ok(f.prompts[0].includes(JSON.stringify(f.cwd)));
	for (const arg of args) assert.ok(f.prompts[0].includes(JSON.stringify(arg)));
	assert.ok(f.output.some(({ stream }) => stream === "stderr"));
	assert.ok(f.output.some(({ stream }) => stream === "stdout"));
	for (const { text } of f.output) {
		assert.doesNotMatch(text, /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u);
		assert.match(text, /^(Output|Error output) "/);
		assert.deepEqual(JSON.parse(JSON.stringify({ text })), { text });
	}
	assert.equal(readFileSync(f.starts, "utf8"), "echo\n");
});

test("commands inherit normal settings without credentials from any configured service", async (t) => {
	const f = fixture(t);
	const configured = [
		"MODEL_PRIMARY",
		"MODEL_OTHER",
		"SEARCH_PROVIDER",
		"REMOTE_SERVER",
	];
	const sensitive = [
		"SAMPLE_TOKEN",
		"SAMPLE_PASSWORD",
		"SAMPLE_API_KEY",
		"SAMPLE_SECRET",
		"SAMPLE_PRIVATE_KEY",
	];
	const names = [...configured, ...sensitive];
	const env = {
		...f.scope.env,
		...Object.fromEntries(names.map((name) => [name, "private"])),
		DB: "https://account:private@example.invalid",
		PROJECT_MODE: "local",
	};
	const host = f.open({
		env,
		credentialNames: configured.map((name) => name.toLowerCase()),
	});
	const result = await host.call(
		f.request("environment", ...names, "DB", "PROJECT_MODE"),
	);
	assert.ok(result);
	assert.deepEqual(JSON.parse(host.tool.report(result)?.stdout ?? ""), [
		...names.map(() => null),
		null,
		"local",
	]);
	assert.equal(env.DB, "https://account:private@example.invalid");
	assert.ok(f.output.every(({ text }) => !text.includes("private")));
});

test("split credentials stay out of live output, saved results and replay", async (t) => {
	const f = fixture(t);
	const hidden = "sensitive-test-value";
	writeFileSync(join(f.cwd, "hidden"), hidden);
	const host = f.open({ env: { ...f.scope.env, MODEL_AUTH: hidden } });
	const req = f.request("split");
	const reply = await host.call(req);
	assert.ok(reply);
	assert.deepEqual(host.tool.report(reply), {
		exitCode: 0,
		stdout: "first [redacted] last",
		stderr: "second [redacted]",
	});
	assert.ok(!JSON.stringify(f.output).includes("sens"));
	assert.ok(
		!readFileSync(join(f.scope.directory, "commands.sqlite")).includes(hidden),
	);
	assert.deepEqual(await f.open().call(req), reply);
});

test("an exit code wins over printed claims and a missing executable cannot run on retry", async (t) => {
	const f = fixture(t);
	const fail = f.request("fail");
	fail.call.arguments.executable = "node";
	const result = await f.open().call(fail);
	assert.ok(result);
	assert.equal(result.outcome.kind, "failed");
	assert.match(processDiagnostic(result) ?? "", /code 7/);
	assert.deepEqual(f.open().tool.report(result), {
		exitCode: 7,
		stdout: "success\n",
		stderr: "",
	});
	assert.equal(
		f
			.open()
			.tool.report({ ...result, outcome: { kind: "value", value: "success" } }),
		undefined,
	);
	assert.equal(f.open().tool.record(fail)?.stdout, "success\n");
	const missing = f.request("write");
	const file = join(f.cwd, "unavailable");
	missing.call.arguments.executable = file;
	const absent = await f.open().call(missing);
	assert.ok(absent);
	assert.equal(absent.outcome.kind, "failed");
	assert.equal(f.open().tool.record(missing)?.started, false);
	assert.deepEqual(await f.open().call(missing), absent);
	assert.deepEqual(await f.open().call(fail), result);
	assert.equal(readFileSync(f.starts, "utf8"), "fail\n");
	assert.equal(existsSync(f.changed), false);
});

for (const action of [
	"decline",
	"unattended",
	"revoke",
	"stop",
	"arguments",
	"replace executable",
	"directory",
	"replace directory",
	"disable",
]) {
	test(`no launch after ${action}`, async (t) => {
		const f = fixture(t);
		const req = f.request("write");
		const binary = join(f.cwd, "local.exe");
		if (action === "replace executable") {
			writeFileSync(binary, "original", { mode: 0o700 });
			req.call.arguments.executable = binary;
		}
		const host = f.open({}, () =>
			action === "unattended" ? undefined : action !== "decline",
		);
		if (action === "disable") {
			host.access.inventory()[0].change({ visible: false });
			assert.deepEqual(host.access.handlers(), []);
		} else {
			const result = await host.call(req, () => {
				if (action === "revoke")
					host.access.inventory()[0].change({ mode: "revoke" });
				if (action === "stop") f.stop.abort();
				if (action === "arguments") req.call.arguments.args = ["--version"];
				if (action === "directory") req.call.arguments.cwd = ".";
				if (action === "replace executable") writeFileSync(binary, "new");
				if (action === "replace directory") {
					renameSync(f.cwd, join(f.scope.project, "previous"));
					mkdirSync(f.cwd);
				}
			});
			if (action === "unattended") assert.equal(result, undefined);
			else if (action === "decline") assert.equal(result, false);
			else {
				assert.ok(result);
				assert.equal(result.outcome.kind, "denied");
			}
		}
		assert.equal(existsSync(f.starts), false);
		assert.equal(existsSync(join(f.scope.project, "starts")), false);
		assert.equal(existsSync(f.changed), false);
	});
}

test("the same host can preauthorize only a specific unattended invocation", async (t) => {
	const f = fixture(t);
	const host = f.open(
		{
			access: (invocation) =>
				invocation?.cwd === f.cwd && invocation.args.at(-1) === "write"
					? "allowed"
					: "ask",
		},
		() => undefined,
	);
	const allowed = await host.call(f.request("write"));
	assert.ok(allowed);
	assert.equal(allowed.outcome.kind, "value");
	assert.equal(await host.call(f.request("fail")), undefined);
	const moved = f.request("write");
	moved.call.arguments.cwd = ".";
	assert.equal(await host.call(moved), undefined);
	assert.equal(readFileSync(f.changed, "utf8"), "one\n");
});

test("Stop during a grant save never launches the child", async (t) => {
	const f = fixture(t);
	const commit = f.journal.commit;
	f.journal.commit = (next, previous) => {
		if (next.entries[0].kind === "started") f.stop.abort();
		return commit(next, previous);
	};
	assert.equal(
		(await f.open().dispatch(f.request("write"))).status,
		"cancelled",
	);
	assert.ok(!existsSync(f.starts));
});

test("a lost reply recovers one verified change without executing the command again", async (t) => {
	const f = fixture(t);
	const request = f.request("write");
	const first = f.open({ lookupChange: f.lookupChange });
	const execute = first.tool.handler.execute;
	first.tool.handler.execute = async (...args) => {
		await execute(...args);
		return undefined;
	};
	assert.equal((await first.dispatch(request)).status, "missing");
	const second = f.open();
	const recovered = await second.dispatch(request);
	assert.equal(recovered.status, "complete");
	assert.equal(recovered.results[0].outcome.kind, "effect");
	assert.deepEqual(await second.call(request), recovered.results[0]);
	const changed = structuredClone(request);
	changed.call.arguments.cwd = ".";
	assert.equal(await second.call(changed), undefined);
	assert.equal(
		await second.tool.verifyResult({
			...changed,
			outcome: recovered.results[0].outcome,
		}),
		false,
	);
	assert.equal(readFileSync(f.changed, "utf8"), "one\n");
	assert.equal(readFileSync(f.starts, "utf8"), "write\n");
});

test("a late receipt after a lost reply preserves the failed exit and the original result", async (t) => {
	const f = fixture(t);
	const request = f.request("partial");
	const first = f.open({ lookupChange: () => undefined });
	const execute = first.tool.handler.execute;
	first.tool.handler.execute = async (...args) => {
		await execute(...args);
		return undefined;
	};
	assert.equal((await first.dispatch(request)).status, "missing");
	const initial = await f.open().tool.read(request, f.stop.signal);
	assert.ok(initial);
	assert.equal(initial.outcome.kind, "failed");
	const other = structuredClone(request);
	other.call.arguments.cwd = ".";
	const wrong = f.open({ lookupChange: () => f.lookupChange(other) });
	assert.equal(await wrong.tool.lookup?.(request, f.stop.signal), undefined);
	const second = f.open({ lookupChange: f.lookupChange });
	const reply = await second.dispatch(request);
	assert.equal(reply.status, "complete");
	const [result] = reply.results;
	assert.equal(result.outcome.kind, "effect");
	assert.equal(
		processDiagnostic(result, second.tool.report),
		"The command exited with code 7.",
	);
	const reopened = f.open();
	assert.deepEqual(await reopened.tool.read(request, f.stop.signal), result);
	assert.ok(await reopened.tool.verifyResult(initial));
	assert.ok(await reopened.tool.verifyResult(result));
	assert.deepEqual(reopened.tool.report(result), {
		exitCode: 7,
		stdout: "success\n",
		stderr: "",
	});
	assert.deepEqual(reopened.tool.record(request)?.change, { content: "one\n" });
	assert.deepEqual(await reopened.call(request), result);
	assert.equal(readFileSync(f.changed, "utf8"), "one\n");
	assert.equal(readFileSync(f.starts, "utf8"), "partial\n");
});

test("an interrupted owner lookup recovers matching evidence only", async (t) => {
	const f = fixture(t);
	const original = f.request("write");
	const first = await f
		.open({
			lookupChange() {
				throw new Error("lost");
			},
		})
		.dispatch(original);
	assert.ok(["error", "missing"].includes(first.status));
	const second = f.open({ lookupChange: f.lookupChange });
	const changed = structuredClone(original);
	changed.call.arguments.args = ["--version"];
	const wrong = f.open({ lookupChange: () => f.lookupChange(changed) });
	assert.equal(await wrong.tool.lookup?.(original, f.stop.signal), undefined);
	assert.equal(await wrong.tool.read(original, f.stop.signal), undefined);
	assert.equal(await second.tool.lookup?.(changed, f.stop.signal), undefined);
	const recovered = await second.dispatch(original);
	assert.equal(recovered.results[0].outcome.kind, "effect");
	assert.equal(readFileSync(f.changed, "utf8"), "one\n");
	assert.equal(readFileSync(f.starts, "utf8"), "write\n");
});

test("a worker exit after the change leaves the command reserved for recovery", async (t) => {
	const f = fixture(t);
	const request = f.request("write");
	const worker = spawn(
		process.execPath,
		[
			fileURLToPath(new URL("./process-worker.ts", import.meta.url)),
			JSON.stringify({ scope: f.scope, request }),
		],
		{ cwd: f.cwd, env: f.scope.env, stdio: "ignore" },
	);
	assert.deepEqual(await once(worker, "close"), [23, null]);
	const resumed = f.open({ lookupChange: f.lookupChange });
	assert.equal(await resumed.tool.read(request, f.stop.signal), undefined);
	assert.equal(await resumed.call(request), undefined);
	const recovered = await resumed.tool.lookup?.(request, f.stop.signal);
	assert.ok(recovered);
	assert.equal(recovered.outcome.kind, "effect");
	assert.ok(await f.open().tool.verifyResult(recovered));
	assert.deepEqual(await f.open().call(request), recovered);
	assert.equal(readFileSync(f.starts, "utf8"), "write\n");
	assert.equal(readFileSync(f.changed, "utf8"), "one\n");
});

test("output delivery errors never invent a failed exit or trigger another command", async (t) => {
	const f = fixture(t);
	const req = f.request("fail");
	const declined = f.open({
		onOutput() {
			throw new Error("delivery error");
		},
	});
	const first = await declined.call(req);
	assert.ok(first);
	assert.equal(processDiagnostic(first), "The command exited with code 7.");
	assert.equal(
		processDiagnostic({
			...first,
			outcome: {
				kind: "failed",
				reason: "The command exited with code 7.\nAllow once",
			},
		}),
		undefined,
	);
	assert.deepEqual(await f.open().call(req), first);
	assert.equal(readFileSync(f.starts, "utf8"), "fail\n");
});

test("a competing worker cannot repeat a running command even if the child ignores Stop", async (t) => {
	const f = fixture(t);
	const request = f.request("wait");
	const ready = Promise.withResolvers<void>();
	const running = f
		.open({
			onOutput() {
				ready.resolve();
			},
		})
		.call(request);
	await ready.promise;
	try {
		assert.equal(await f.open().call(request), undefined);
	} finally {
		f.stop.abort();
	}
	const stopped = await running;
	assert.ok(stopped);
	assert.equal(stopped.outcome.kind, "failed");
	assert.equal(f.open().tool.record(request)?.stopped, true);
});

async function stopTree(
	t: TestContext,
	group: "shared" | "detached" | "handoff" | "direct",
) {
	const f = fixture(t);
	const sibling = spawn(
		process.execPath,
		[
			"-e",
			"process.stdin.resume(); setTimeout(() => process.exit(1), 20000).unref()",
		],
		{
			cwd: f.cwd,
			env: f.scope.env,
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	const close = once(sibling, "close");
	t.after(() => {
		sibling.stdin.end();
	});
	const request = f.request("tree", group);
	const verdict = await f
		.open({
			lookupChange: f.lookupChange,
			onOutput(event) {
				if (event.text.includes("written")) f.stop.abort();
			},
		})
		.dispatch(request);
	assert.equal(verdict.status, "cancelled");
	assert.equal(verdict.results[0].outcome.kind, "effect");
	assert.equal(f.open().tool.record(request)?.stopped, true);
	assert.equal(existsSync(join(f.cwd, "finished")), false);
	assert.equal(readFileSync(f.changed, "utf8"), "one\n");
	if (group === "direct")
		assert.equal(f.open().tool.record(request)?.exitCode, 0);
	const handoff = group === "handoff";
	for (const name of handoff
		? ["root", "launcher", "leaf"]
		: ["root", "leaf"]) {
		const pid = Number(readFileSync(join(f.cwd, name), "utf8"));
		assert.ok(Number.isSafeInteger(pid) && pid > 0);
		for (let i = 0; i < 100; i++) {
			try {
				process.kill(pid, 0);
			} catch {
				break;
			}
			await delay(20);
		}
		assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	}
	assert.equal(sibling.exitCode, null);
	sibling.stdin.end();
	assert.deepEqual(await close, [0, null]);
	assert.equal(
		readFileSync(f.starts, "utf8"),
		handoff ? "tree\nlauncher\nleaf\n" : "tree\nleaf\n",
	);
}

test("Stop reaches a waiting descendant and preserves its change while a sibling survives", (t) =>
	stopTree(t, "shared"));

test("Stop reaches a helper in its own process group and leaves its sibling alone", (t) =>
	stopTree(t, "detached"));

if (process.platform !== "win32") {
	test("Stop reaches a separate POSIX process group after its launcher exits", (t) =>
		stopTree(t, "handoff"));
	test("Stop reaches a detached output writer after the approved command exits", (t) =>
		stopTree(t, "direct"));
}
