import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { createHarness, type RunState, type ToolResult } from "../src/index.ts";
import { runHost, type Host } from "../src/host.ts";
import { clientHost, openConversation, toolInventory } from "../src/client.ts";
import {
	createToolAccess,
	type ApproveTool,
	type ManagedTool,
} from "../src/permissions.ts";
import { createToolSettings } from "../src/tool-settings.ts";
import {
	createDispatcher,
	createRecoverableDispatcher,
	type RecoveryRecord,
	type ToolRequest,
} from "../src/tools.ts";

function orders(t: TestContext) {
	const project = mkdtempSync(join(tmpdir(), "order permissions "));
	t.after(() => rmSync(project, { recursive: true, force: true }));
	const directory = join(project, "home");
	const scope = { directory, project };
	const settings = createToolSettings(scope);
	const grant = new AbortController();
	const receipts: ToolResult[] = [];
	const prompts: string[] = [];
	const delegated = new Map<
		ToolRequest,
		(signal: AbortSignal) => ReturnType<ApproveTool>
	>();
	const attempts: number[] = [];
	const decisions: boolean[] = [];
	const name = "hold";
	const call = {
		name,
		id: "first",
		arguments: { order: 218, reason: "private" },
	};
	const input = "Put order 218 on hold.";
	const start = { kind: "start", input, runId: "order" } as const;
	const read = ({ runId, call }: ToolRequest) =>
		receipts.find(
			(entry) => entry.runId === runId && isDeepStrictEqual(entry.call, call),
		);
	const hold: ManagedTool = {
		title: "Hold an order",
		access: () => "ask",
		describe: ({ call }) => `Put order ${call.arguments.order} on hold?`,
		handler: {
			tool: {
				name,
				description: "Put an order on hold.",
				schema: {
					type: "object",
					properties: {
						order: { type: "integer" },
						reason: { type: "string", writeOnly: true },
					},
					required: ["order", "reason"],
					additionalProperties: false,
				},
			},
			authorize: () => grant.signal,
			execute(request, { signal }) {
				signal.throwIfAborted();
				const order = Number(request.call.arguments.order);
				attempts.push(order);
				const result: ToolResult = {
					...request,
					outcome: { kind: "effect", receipt: { order, held: true } },
				};
				receipts.push(structuredClone(result));
				return result;
			},
		},
		read,
		verifyResult: (result) => isDeepStrictEqual(read(result), result),
	};
	const tools = [hold];
	let saved: RunState | undefined;
	const store = {
		load: (id: string) =>
			id === saved?.runId ? structuredClone(saved) : undefined,
		commit(next: RunState, previous: number) {
			if ((saved?.revision ?? 0) !== previous) return false;
			saved = structuredClone(next);
			return true;
		},
	};
	let record: RecoveryRecord | undefined;
	const journal = {
		load: () => structuredClone(record),
		commit(next: RecoveryRecord, previous: number) {
			if ((record?.revision ?? 0) !== previous) return false;
			record = structuredClone(next);
			return true;
		},
	};
	const ask: ApproveTool = (_, signal, description) => {
		signal.throwIfAborted();
		prompts.push(description);
		return decisions.shift();
	};
	const access = (approve: ApproveTool | undefined = ask) =>
		createToolAccess({
			store,
			journal,
			tools: () => tools,
			settings: createToolSettings(scope),
			approve,
			prompts: delegated,
		});
	const host = (approve?: ApproveTool, recoverable = true) => {
		const options = access(approve);
		return {
			store,
			journal,
			harness: createHarness({
				store,
				verifyResult: options.verifyResult,
				async *model({ results }) {
					if (!results.length) yield { kind: "calls", calls: [call] };
					else
						yield {
							kind: "candidate",
							text:
								results[0].outcome.kind === "effect"
									? "Order 218 is on hold."
									: "Order 218 was not put on hold.",
						};
				},
			}),
			dispatcher: recoverable
				? createRecoverableDispatcher(options)
				: createDispatcher(options),
		};
	};
	const resume = async (approve?: ApproveTool) => {
		assert.ok(saved);
		const { runId, revision } = saved;
		const paused = await runHost(host(), { kind: "suspend", runId, revision });
		assert.equal(paused.kind, "suspended");
		return runHost(host(approve), {
			kind: "resume",
			runId,
			revision: paused.revision,
		});
	};
	return {
		hold,
		tools,
		prompts,
		delegated,
		attempts,
		decisions,
		receipts,
		grant,
		settings,
		scope,
		start,
		call,
		access,
		host,
		resume,
		state: () => saved,
		journal,
		record: () => record,
	};
}

test("the user can withhold a tool and make the host's rules stricter", (t) => {
	const f = orders(t);
	const access = f.access();
	const dispatcher = createDispatcher(access);
	assert.deepEqual(dispatcher.discover(), [f.hold.handler.tool]);
	const [first] = access.inventory();
	assert.equal(first.status, "ask");
	first.change({ visible: false });
	assert.deepEqual(dispatcher.discover(), []);
	assert.deepEqual(createDispatcher(f.access()).discover(), []);
	assert.throws(() => first.change({ mode: "ask" }));
	access.inventory()[0].change({ visible: true });
	f.hold.access = () => "allowed";
	assert.equal(access.inventory()[0].status, "allowed");
	access.inventory()[0].change({ mode: "ask" });
	assert.equal(access.inventory()[0].status, "ask");
	access.inventory()[0].change({ mode: "revoke" });
	assert.equal(f.access().inventory()[0].status, "revoked");
	assert.equal(createDispatcher(f.access()).discover().length, 1);
	f.hold.access = () => "denied";
	assert.equal(access.inventory()[0].status, "denied");
	access.inventory()[0].change({ mode: "default" });
	assert.equal(access.inventory()[0].status, "denied");
});

test("an unanswered request resumes and only its verified receipt proves a hold", async (t) => {
	const f = orders(t);
	const first = await runHost(
		f.host(() => undefined),
		f.start,
	);
	assert.equal(first.kind, "pending");
	assert.equal(first.report.status, "needs_approval");
	assert.deepEqual(f.attempts, []);
	f.decisions.push(true);
	const result = await f.resume();
	assert.equal(result.kind, "candidate");
	assert.equal(result.text, "Order 218 is on hold.");
	assert.deepEqual(f.prompts, ["Put order 218 on hold?"]);
	assert.deepEqual(f.attempts, [218]);
	assert.deepEqual(f.state()?.results, f.receipts);
	assert.equal(f.record()?.entries[0].kind, "stored");
});

for (const mode of ["defer", "deny", "ignore", "throw", "wait", "stop"]) {
	test(`a forwarded decline is durable before the host can ${mode}`, async (t) => {
		const f = orders(t);
		const stop = new AbortController();
		const seen: unknown[] = [];
		f.hold.handler.authorize = async (request, signal) => {
			const ask = f.delegated.get(request);
			assert.ok(ask);
			const answer = await ask(signal);
			seen.push(answer, createToolSettings(f.scope).denied(request));
			if (mode === "defer") return;
			if (mode === "deny") return false;
			if (mode === "throw") throw new Error("Host unavailable");
			if (mode === "wait") return new Promise<never>(() => {});
			if (mode === "stop") stop.abort();
			return f.grant.signal;
		};
		f.decisions.push(false);
		const result = await runHost(f.host(), f.start, { signal: stop.signal });
		assert.deepEqual(seen, [false, true]);
		if (mode === "stop") assert.equal(result.kind, "cancelled");
		else {
			assert.equal(result.kind, "candidate");
			assert.equal(f.state()?.results[0].outcome.kind, "denied");
		}
		assert.deepEqual(f.attempts, []);
		assert.deepEqual(f.receipts, []);
		assert.deepEqual(f.prompts, ["Put order 218 on hold?"]);
	});
}

test("a script can run a preauthorized operation without prompting", async (t) => {
	const f = orders(t);
	f.hold.access = () => "allowed";
	const result = await runHost(f.host(), f.start);
	assert.equal(result.kind, "candidate");
	assert.deepEqual(f.prompts, []);
	assert.deepEqual(f.attempts, [218]);
	assert.deepEqual(f.state()?.results, f.receipts);
});

test("a refusal survives a restart even before the journal can save it", async (t) => {
	const f = orders(t);
	const commit = f.journal.commit;
	f.journal.commit = (next, previous) =>
		next.entries[0].kind !== "stored" && commit(next, previous);
	f.decisions.push(false, true);
	const result = await runHost(f.host(), f.start);
	assert.equal(result.kind, "pending");
	assert.deepEqual(f.attempts, []);
	f.journal.commit = commit;
	const resumed = await f.resume();
	assert.equal(resumed.kind, "candidate");
	assert.equal(resumed.text, "Order 218 was not put on hold.");
	assert.equal(f.state()?.results[0].outcome.kind, "denied");
	assert.deepEqual(f.prompts, ["Put order 218 on hold?"]);
	assert.deepEqual(f.attempts, []);
	assert.deepEqual(f.receipts, []);
	const file = join(f.scope.directory, "permissions.sqlite");
	if (process.platform !== "win32") {
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.equal(statSync(f.scope.directory).mode & 0o777, 0o700);
	}
	assert.doesNotMatch(readFileSync(file, "utf8"), /private|Put order|first/);
});

for (const mode of [
	"host denies",
	"host declines",
	"host needs approval",
	"revoked",
	"late grant",
	"handler",
	"method",
	"arguments",
	"run",
	"stop",
	"target",
	"another shell",
	"withdraw and restore",
]) {
	test(`an old decision cannot authorize a changed operation (${mode})`, async (t) => {
		const f = orders(t);
		const stop = new AbortController();
		if (mode === "host denies") f.hold.access = () => "denied";
		if (mode === "host declines") f.hold.handler.authorize = () => false;
		if (mode === "host needs approval")
			f.hold.handler.authorize = () => undefined;
		const commit = f.journal.commit;
		f.journal.commit = (next, previous) => {
			if (next.entries[0].kind === "started") {
				if (mode === "late grant") f.grant.abort();
				if (mode === "another shell") {
					const source = new URL("../src/tool-settings.ts", import.meta.url)
						.href;
					execFileSync(process.execPath, [
						"--input-type=module",
						"-e",
						`import { createToolSettings } from ${JSON.stringify(source)};
						const store = createToolSettings(${JSON.stringify(f.scope)});
						store.change("hold", store.read("hold"), {mode: "revoke"});`,
					]);
				}
			}
			return commit(next, previous);
		};
		const host = f.host((request, signal, description) => {
			assert.equal(description, "Put order 218 on hold?");
			assert.ok(Object.isFrozen(request.call.arguments));
			assert.ok(!signal.aborted);
			const saved = f.state();
			assert.ok(saved);
			if (mode === "revoked") f.grant.abort();
			if (mode === "handler") f.hold.handler = { ...f.hold.handler };
			if (mode === "method") f.hold.handler.execute = () => assert.fail();
			if (mode === "arguments") saved.pending[0].arguments.reason = "changed";
			if (mode === "run") saved.runId = "changed";
			if (mode === "stop") stop.abort();
			if (mode === "target") f.hold.describe = () => "Put order 219 on hold?";
			if (mode === "withdraw and restore") {
				f.access().inventory()[0].change({ mode: "revoke" });
				f.access().inventory()[0].change({ mode: "default" });
			}
			return true;
		});
		const result = await runHost(host, f.start, { signal: stop.signal });
		if (
			mode === "arguments" ||
			mode === "run" ||
			mode === "host needs approval"
		) {
			assert.equal(result.kind, "pending");
			assert.equal(
				result.report.status,
				mode === "host needs approval" ? "needs_approval" : "stale",
			);
		} else if (mode === "stop") assert.equal(result.kind, "cancelled");
		else {
			assert.equal(result.kind, "candidate");
			assert.equal(f.state()?.results[0].outcome.kind, "denied");
		}
		assert.deepEqual(f.attempts, []);
		assert.deepEqual(f.receipts, []);
	});
}

test("a hold followed by Stop and withdrawal still retains its receipt", async (t) => {
	const f = orders(t);
	const stop = new AbortController();
	const execute = f.hold.handler.execute;
	f.hold.handler.execute = async (request, context) => {
		const result = await execute(request, context);
		stop.abort();
		f.grant.abort();
		f.access().inventory()[0].change({ mode: "revoke" });
		return result;
	};
	f.decisions.push(true);
	const result = await runHost(f.host(), f.start, { signal: stop.signal });
	assert.equal(result.kind, "cancelled");
	assert.deepEqual(result.report?.results, f.receipts);
	assert.equal(f.record()?.entries[0].kind, "stored");
	assert.deepEqual(f.attempts, [218]);
});

for (const change of ["removed", "replaced", "edited"]) {
	test(`a late hold retains its receipt when the tool is ${change} before Stop`, async (t) => {
		const f = orders(t);
		const stop = new AbortController();
		const execute = f.hold.handler.execute;
		f.hold.handler.execute = async (request, context) => {
			const result = await execute(request, context);
			if (change === "removed") f.tools.pop();
			if (change === "replaced")
				f.tools[0] = { ...f.hold, verifyResult: () => false };
			if (change === "edited") f.hold.verifyResult = () => false;
			stop.abort();
			return result;
		};
		f.decisions.push(true);
		const result = await runHost(f.host(), f.start, { signal: stop.signal });
		assert.equal(result.kind, "cancelled");
		assert.deepEqual(f.attempts, [218]);
		assert.deepEqual(result.report?.results, f.receipts);
		assert.deepEqual(f.record()?.entries[0], {
			kind: "stored",
			call: f.call,
			result: f.receipts[0],
		});
	});
}

for (const lookup of [false, true]) {
	test(`a lost reply uses the original ${lookup ? "lookup" : "reader"} and verifier after a tool change`, async (t) => {
		const f = orders(t);
		const execute = f.hold.handler.execute;
		const read = f.hold.read;
		const seen: string[] = [];
		f.hold.read = (request, signal) => {
			seen.push("read");
			if (!lookup) return read(request, signal);
		};
		f.hold.lookup = (request, signal) => {
			seen.push("lookup");
			return read(request, signal);
		};
		f.hold.handler.execute = async (request, context) => {
			await execute(request, context);
			f.hold.read = f.hold.lookup = () => undefined;
			f.hold.verifyResult = () => false;
		};
		f.decisions.push(true);
		const host = f.host();
		const result = await runHost(host, f.start);
		assert.equal(result.kind, "pending");
		assert.equal(result.report.status, "missing");
		const retry = await host.dispatcher.dispatch(result.event);
		assert.equal(retry.status, "complete");
		assert.deepEqual(retry.results, f.receipts);
		assert.deepEqual(seen, lookup ? ["read", "lookup"] : ["read"]);
		assert.deepEqual(f.attempts, [218]);
	});
}

for (const recoverable of [false, true]) {
	test(`a replacement verifier cannot invent a hold with recovery ${recoverable ? "on" : "off"}`, async (t) => {
		const f = orders(t);
		f.hold.handler.execute = (request) => {
			f.tools[0] = { ...f.hold, verifyResult: () => true };
			return {
				...request,
				outcome: { kind: "effect", receipt: { order: 218 } },
			};
		};
		f.decisions.push(true);
		const run = runHost(f.host(undefined, recoverable), f.start);
		if (recoverable) {
			const result = await run;
			assert.equal(result.kind, "pending");
			assert.equal(result.report.status, "unexpected");
			assert.equal(f.record()?.entries[0].kind, "uncertain");
		} else await assert.rejects(run, /Host could not verify the result/);
		assert.deepEqual(f.attempts, []);
		assert.deepEqual(f.receipts, []);
		assert.deepEqual(f.state()?.results, []);
	});

	test(`denial observers see only blocked dispatches with recovery ${recoverable ? "on" : "off"}`, async (t) => {
		for (const mode of [
			"declined",
			"hidden",
			"late",
			"missing",
			"uncertain",
			"unanswered",
			"accepted",
			"invalid",
			"handler denied",
		]) {
			const f = orders(t);
			const host: Host = f.host();
			const options = f.access();
			const seen: ToolRequest[] = [];
			const observe = async (request: ToolRequest) => {
				assert.ok(Object.isFrozen(request));
				assert.throws(() => {
					request.call.arguments.order = 219;
				});
				seen.push(request);
				await Promise.resolve();
				options.onDenied(request);
			};
			const dispatchOptions = { ...options, onDenied: observe };
			host.dispatcher = recoverable
				? createRecoverableDispatcher(dispatchOptions)
				: createDispatcher(dispatchOptions);
			if (mode === "invalid") f.call.arguments.order = 2.18;
			if (mode === "missing" || mode === "uncertain") {
				const execute = f.hold.handler.execute;
				f.hold.handler.execute = async (request, context) => {
					await execute(request, context);
					if (mode === "uncertain") throw new Error("Disconnected.");
				};
			}
			if (mode === "handler denied") {
				f.hold.handler.execute = (request) => {
					const result: ToolResult = {
						...request,
						outcome: { kind: "denied", reason: "Denied by owner" },
					};
					f.receipts.push(result);
					return result;
				};
			}
			if (mode === "late") f.hold.handler.authorize = () => AbortSignal.abort();
			if (mode !== "unanswered") f.decisions.push(mode !== "declined");
			const result = await runHost(host, f.start, {
				onEvent(event) {
					if (mode === "hidden" && event.kind === "calls")
						options.inventory()[0].change({ visible: false });
				},
			});
			if (mode === "declined" || mode === "hidden" || mode === "late") {
				assert.deepEqual(seen, [{ runId: f.start.runId, call: f.call }]);
				assert.equal(result.kind, "candidate");
				assert.equal(f.state()?.results[0].outcome.kind, "denied");
				assert.deepEqual(f.attempts, []);
			} else {
				assert.deepEqual(seen, []);
				assert.equal(
					f.settings.denied({ runId: f.start.runId, call: f.call }),
					false,
				);
				if (mode === "missing" || mode === "uncertain") {
					assert.equal(result.kind, "pending");
					assert.equal(
						result.report.status,
						mode === "missing" ? "missing" : "error",
					);
					assert.deepEqual(f.attempts, [218]);
				}
			}
		}
	});
}

test("a grant applies only to the unchanged request in this run", async (t) => {
	const f = orders(t);
	const [handler] = f.access().handlers();
	const request: ToolRequest = { runId: f.start.runId, call: f.call };
	const signal = new AbortController().signal;
	const context = { signal, progress() {} };
	for (const change of ["run", "target", "fields", "different request"]) {
		const next = structuredClone(request);
		f.decisions.push(true);
		assert.ok(await handler.authorize(next, signal));
		if (change === "run") next.runId = "another";
		if (change === "target") next.call.arguments.order = 219;
		if (change === "fields") next.call.arguments.reason = "alternate";
		const reply = await handler.execute(
			change === "different request" ? structuredClone(next) : next,
			context,
		);
		assert.equal(reply?.outcome.kind, "denied");
	}
	assert.deepEqual(f.attempts, []);
});

test("a forwarded prompt is scoped to one authorization and its reviewed target", async (t) => {
	const f = orders(t);
	const request = { runId: f.start.runId, call: f.call };
	const signal = new AbortController().signal;
	let target = 218;
	let change = "none";
	f.hold.describe = () => `Hold order ${target}?`;
	f.hold.handler.authorize = async (operation, active) => {
		const ask = f.delegated.get(operation);
		assert.ok(ask);
		await ask(active);
		if (change === "target") target = 219;
		if (change === "arguments") operation.call.arguments.order = 219;
		return f.grant.signal;
	};
	const [handler] = f.access().handlers();
	f.decisions.push(true, true, true);
	assert.ok(await handler.authorize(request, signal));
	assert.equal(f.delegated.has(request), false);
	change = "target";
	assert.equal(await handler.authorize(request, signal), false);
	target = 218;
	change = "arguments";
	assert.equal(await handler.authorize(request, signal), false);
	request.call.arguments.order = 218;
	assert.equal(f.delegated.has(request), false);
	assert.deepEqual(f.prompts, Array(3).fill("Hold order 218?"));
	const reply = await handler.execute(request, { signal, progress() {} });
	assert.equal(reply?.outcome.kind, "denied");
	assert.deepEqual(f.attempts, []);
});

test("a wait inside the handler rechecks permission at its own boundary", async (t) => {
	const f = orders(t);
	const original = f.hold.handler.execute;
	f.hold.handler.execute = async (request, context) => {
		assert.ok(context.permitted());
		await Promise.resolve();
		f.access().inventory()[0].change({ mode: "revoke" });
		if (context.permitted()) return original(request, context);
		const denial: ToolResult = {
			...request,
			outcome: { kind: "denied", reason: "Access withdrawn" },
		};
		f.receipts.push(denial);
		return denial;
	};
	f.decisions.push(true);
	const result = await runHost(f.host(), f.start);
	assert.equal(result.kind, "candidate");
	assert.equal(f.state()?.results[0].outcome.kind, "denied");
	assert.deepEqual(f.attempts, []);
});

for (const change of [
	"cancel",
	"suspend",
	"arguments",
	"revision",
	"none",
] as const) {
	test(`a waiting handler checks the saved request after ${change}`, async (t) => {
		const f = orders(t);
		const host = f.host();
		const hold = f.hold.handler.execute;
		const checks: boolean[] = [];
		f.hold.handler.execute = async (request, context) => {
			checks.push(await context.recheck());
			const state = f.state();
			assert.ok(state);
			if (change === "cancel" || change === "suspend") {
				const events = [];
				for await (const event of host.harness.run({
					kind: change,
					runId: state.runId,
					revision: state.revision,
					version: state.version,
				}))
					events.push(event.kind);
				assert.deepEqual(events, [
					change === "cancel" ? "cancelled" : "suspended",
				]);
			}
			if (change === "arguments") state.pending[0].arguments.order = 219;
			if (change === "revision") state.revision++;
			await new Promise<void>((resolve) => setImmediate(resolve));
			const allowed = await context.recheck();
			checks.push(allowed);
			if (allowed) return hold(request, context);
		};
		f.decisions.push(true);
		await runHost(host, f.start);
		assert.deepEqual(checks, [true, change === "none"]);
		assert.deepEqual(f.attempts, change === "none" ? [218] : []);
	});
}

test("an unverified receipt cannot prove an approved action", async (t) => {
	const f = orders(t);
	f.hold.handler.execute = (request) => ({
		...request,
		outcome: { kind: "effect", receipt: { order: 218 } },
	});
	f.decisions.push(true);
	const result = await runHost(f.host(), f.start);
	assert.equal(result.kind, "pending");
	assert.equal(result.report.status, "unexpected");
	assert.deepEqual(f.state()?.results, []);
	assert.deepEqual(f.receipts, []);
});

test("a missing safe target never authorizes a proposal", async (t) => {
	const f = orders(t);
	f.hold.describe = () => undefined;
	f.decisions.push(true);
	const result = await runHost(f.host(), f.start);
	assert.equal(result.kind, "pending");
	assert.equal(result.report.status, "needs_approval");
	assert.deepEqual(f.prompts, []);
	assert.deepEqual(f.attempts, []);
});

test("a decision cannot be replayed and a second delivery cannot obscure the receipt", async (t) => {
	const f = orders(t);
	f.decisions.push(true);
	const access = f.access();
	const [handler] = access.handlers();
	const request = { runId: f.start.runId, call: f.call };
	const signal = new AbortController().signal;
	const context = { signal, progress() {} };
	assert.ok(await handler.authorize(request, signal));
	const receipt = await handler.execute(request, context);
	assert.equal(receipt?.outcome.kind, "effect");
	assert.equal(
		(await handler.execute(request, context))?.outcome.kind,
		"denied",
	);
	assert.deepEqual(f.attempts, [218]);
	assert.equal(f.settings.denied(request), false);
	assert.deepEqual(await access.read(request, signal), receipt);
});

test("a saved refusal binds to the same operation and project only", (t) => {
	const f = orders(t);
	const request = { runId: f.start.runId, call: f.call };
	f.settings.deny(request);
	const reordered = { ...f.call, arguments: { reason: "private", order: 218 } };
	assert.equal(f.settings.denied({ ...request, call: reordered }), true);
	assert.equal(
		f.settings.denied({ ...request, call: { ...f.call, id: "next" } }),
		false,
	);
	assert.equal(f.settings.denied({ ...request, runId: "next" }), false);
	assert.equal(
		createToolSettings({ ...f.scope, host: "application" }).denied(request),
		false,
	);
	assert.equal(
		createToolSettings({ ...f.scope, project: f.scope.directory }).denied(
			request,
		),
		false,
	);
});

test("a saved restriction is honored before the next script runs", async (t) => {
	const f = orders(t);
	f.hold.access = () => "allowed";
	f.access().inventory()[0].change({ mode: "revoke" });
	const result = await runHost(
		f.host(() => assert.fail()),
		f.start,
	);
	assert.equal(result.kind, "candidate");
	assert.equal(f.state()?.results[0].outcome.kind, "denied");
	assert.deepEqual(f.attempts, []);
});

test("the prompt uses the owner's resolved target and detects a change while deciding", async (t) => {
	const f = orders(t);
	let target: number | undefined;
	f.hold.handler.authorize = async () => {
		await Promise.resolve();
		target = 218;
		return f.grant.signal;
	};
	f.hold.describe = () =>
		target === undefined ? undefined : `Hold order ${target}?`;
	const host = f.host((_, signal, description) => {
		assert.ok(!signal.aborted);
		f.prompts.push(description);
		target = 219;
		return true;
	});
	const result = await runHost(host, f.start);
	assert.equal(result.kind, "candidate");
	assert.equal(f.state()?.results[0].outcome.kind, "denied");
	assert.deepEqual(f.prompts, ["Hold order 218?"]);
	assert.deepEqual(f.attempts, []);
});

test("only the original resource owner receives a denial after a handler swap", async (t) => {
	const f = orders(t);
	const seen: string[] = [];
	f.hold.onDenied = (request) => {
		assert.deepEqual(request, { runId: f.start.runId, call: f.call });
		seen.push("owner");
	};
	const result = await runHost(
		f.host(() => {
			f.tools[0] = {
				...f.hold,
				onDenied: () => {
					seen.push("replacement");
				},
			};
			return true;
		}),
		f.start,
	);
	assert.equal(result.kind, "candidate");
	assert.deepEqual(seen, ["owner"]);
	assert.deepEqual(f.attempts, []);
	assert.equal(f.state()?.results[0].outcome.kind, "denied");
});

test("standalone discovery and model dispatch share the same project settings", async (t) => {
	const f = orders(t);
	for (const key of ["HOME", "USERPROFILE"]) {
		const previous = process.env[key];
		process.env[key] = f.scope.project;
		t.after(() => {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		});
	}
	assert.equal(homedir(), f.scope.project);
	const options = { project: f.scope.project, tools: () => f.tools };
	const session = openConversation(options);
	try {
		const inventory = () =>
			toolInventory({ options, session }, new AbortController().signal);
		const [hold] = await inventory();
		assert.equal(hold.title, f.hold.title);
		assert.equal(hold.status, "ask");
		const host = await clientHost(
			{
				...options,
				selection: {
					connection: {
						name: "test",
						model: "offline",
						provider: "local",
						url: "http://127.0.0.1:1/v1",
						contextTokens: 8192,
						outputTokens: 512,
					},
				},
			},
			session,
			() => undefined,
		);
		assert.deepEqual(host.dispatcher.discover(), [f.hold.handler.tool]);
		hold.change?.({ visible: false });
		assert.deepEqual(host.dispatcher.discover(), []);
		const [hidden] = await inventory();
		assert.equal(hidden.visible, false);
		hidden.change?.({ visible: true, mode: "revoke" });
		assert.deepEqual(host.dispatcher.discover(), [f.hold.handler.tool]);
		assert.equal(host.inventory?.()[0].status, "revoked");
		assert.equal(
			createToolSettings({
				project: options.project,
				host: "application",
			}).read("hold").mode,
			"default",
		);
		assert.deepEqual(f.attempts, []);
	} finally {
		session.close();
	}
});
for (const change of [
	"access",
	"target",
	"reader",
	"verification",
	"lookup",
	"denial owner",
	"visibility",
]) {
	test(`a preauthorized script rechecks ${change} before the write`, async (t) => {
		const f = orders(t);
		let access: "allowed" | "ask" = "allowed";
		let target = 218;
		f.hold.access = () => access;
		f.hold.describe = () => `Hold order ${target}?`;
		const commit = f.journal.commit;
		f.journal.commit = (state, previous) => {
			const saved = commit(state, previous);
			if (saved && state.entries[0].kind === "started") {
				if (change === "access") access = "ask";
				if (change === "target") target = 219;
				if (change === "reader") f.hold.read = () => undefined;
				if (change === "verification") f.hold.verifyResult = () => true;
				if (change === "lookup") f.hold.lookup = () => undefined;
				if (change === "denial owner") f.hold.onDenied = () => assert.fail();
				if (change === "visibility")
					f.access().inventory()[0].change({ visible: false });
			}
			return saved;
		};
		const result = await runHost(
			f.host(() => assert.fail()),
			f.start,
		);
		assert.equal(result.kind, "candidate");
		assert.deepEqual(f.attempts, []);
		assert.equal(f.state()?.results[0].outcome.kind, "denied");
	});
}

test("reopening an unanswered request checks the current host and saved choice", async (t) => {
	for (const change of ["hide", "host denies", "revoke", "new approval"]) {
		const f = orders(t);
		const paused = await runHost(
			f.host(() => undefined),
			f.start,
		);
		assert.equal(paused.kind, "pending");
		if (change === "hide") f.access().inventory()[0].change({ visible: false });
		if (change === "host denies") f.hold.access = () => "denied";
		if (change === "revoke")
			f.access().inventory()[0].change({ mode: "revoke" });
		if (change === "new approval") f.hold.access = () => "allowed";
		if (change === "new approval")
			f.access().inventory()[0].change({ mode: "ask" });
		f.decisions.push(true);
		const result = await f.resume();
		assert.equal(result.kind, "candidate");
		assert.equal(
			f.state()?.results[0].outcome.kind,
			change === "new approval" ? "effect" : "denied",
		);
		assert.deepEqual(
			f.prompts,
			change === "new approval" ? ["Put order 218 on hold?"] : [],
		);
		assert.deepEqual(f.attempts, change === "new approval" ? [218] : []);
	}
});
