import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
	inspectionActions,
	inspectCommand,
} from "../src/inspection-command.ts";
import {
	lastRequest,
	measurements,
	recordRun,
	recordSummary,
} from "../src/inspection-store.ts";
import {
	activeInspection,
	measuredModel,
	reportUsage,
} from "../src/inspection.ts";
import { describeRun, describeUsage } from "../src/inspection-view.ts";
import type { Host, HostRequest } from "../src/host.ts";
import type { Event, ToolResult, Turn } from "../src/index.ts";

const privateWord = "private-service-message";
const call = {
	id: privateWord,
	name: privateWord,
	arguments: { key: privateWord },
};
const position = { version: 1, revision: 1, runId: privateWord } as const;
const result: ToolResult = {
	runId: position.runId,
	call,
	outcome: { kind: "effect", receipt: { note: privateWord } },
};
const turn: Turn = {
	...position,
	input: privateWord,
	instructions: privateWord,
	tools: [],
	results: [],
};
const start: HostRequest = {
	kind: "start",
	input: privateWord,
	runId: privateWord,
};
const answer: Event = { ...position, kind: "candidate", text: privateWord };
const signal = new AbortController().signal;

function directory(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "inspection "));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const project = join(directory, "project");
	mkdirSync(project);
	return { directory, project };
}

function host(
	run: Host["harness"]["run"],
	dispatch: Host["dispatcher"]["dispatch"] = async () => {
		throw new Error("Unexpected tool dispatch");
	},
): Host {
	return {
		harness: { run },
		dispatcher: { discover: () => [], dispatch },
	};
}

test("the shell and terminal read the same project request without replay or usage", async (t) => {
	const scope = directory(t);
	const options = { ...scope, session: "first" };
	const alternate = { ...scope, session: "second" };
	assert.equal(lastRequest(scope), undefined);
	assert.deepEqual(readdirSync(scope.directory), ["project"]);
	let opened = 0;
	const model = measuredModel(async function* () {
		opened++;
		reportUsage({ totalTokens: opened, cost: 0 });
		yield { kind: "candidate", text: privateWord };
	});
	const target = host(async function* (command) {
		for await (const reply of model(turn, signal))
			yield { ...position, ...reply, runId: command.runId };
	});
	await recordRun(options, target, start);
	await recordRun(alternate, target, start);
	const expected = describeRun(lastRequest(scope));
	assert.match(expected, /2 tokens/);
	assert.match(expected, /Cost 0/);
	const lines: string[] = [];
	const output = {
		log: (text: string) => lines.push(text),
		error: (text: string) => assert.fail(text),
	};
	assert.equal(inspectCommand(["--last"], output, scope), 0);
	const shell = {
		options: scope,
		session: { id: alternate.session },
		present: (text: string) => lines.push(text),
		show: (text: string) => assert.fail(text),
	};
	inspectionActions[0].run(shell, "");
	assert.deepEqual(lines, [expected, expected]);
	inspectionActions[1].run(shell, "");
	assert.equal(lines.at(-1), describeUsage(measurements(alternate)));
	assert.match(describeRun(lastRequest(options)), /1 token/);
	assert.equal(opened, 2);
	assert.doesNotMatch(lines.join(" "), /private-service-message/);
	assert.doesNotMatch(
		JSON.stringify(measurements(options)),
		/private-service-message/,
	);
	assert.equal(
		lastRequest({ ...options, project: scope.directory }),
		undefined,
	);
});

test("a manual summary counts once and leaves the preceding request available", async (t) => {
	const scope = { ...directory(t), session: "summarize" };
	const caller = host(async function* () {
		yield answer;
	});
	await recordRun(scope, caller, start);
	const previous = lastRequest(scope);
	const model = measuredModel(async function* () {
		reportUsage({ totalTokens: 11, cost: 0.3 });
		yield { kind: "candidate", text: privateWord };
	});
	await recordSummary(scope, signal, async () => {
		for await (const reply of model(turn, signal, {
			messages: [],
			purpose: "compaction",
			contextTokens: 1000,
			outputTokens: 100,
			toolChoice: "none",
		}))
			assert.equal(reply.text, privateWord);
	});
	assert.deepEqual(lastRequest(scope), previous);
	assert.match(describeUsage(measurements(scope)), /11 tokens/);
	assert.match(describeUsage(measurements(scope)), /Cost 0\.3/);
});

test("a missing notebook reply, restart and verified lookup leave two attempts and two lines", async (t) => {
	const scope = { ...directory(t), session: "book" };
	const second = { ...call, id: "second" };
	const pair = [call, second];
	const results = [result, { ...result, call: second }];
	const lines: string[] = [];
	const service = host(
		async function* (command) {
			if (command.kind === "start")
				yield { ...position, kind: "calls", calls: pair };
			else if (command.kind === "resume")
				yield { ...position, kind: "resumed", pending: pair };
			else if (command.kind === "results") {
				yield { ...position, kind: "accepted", results };
				yield answer;
			}
		},
		async (event) => {
			const inspection = activeInspection();
			assert.ok(inspection);
			if (event.kind === "calls") {
				for (const [index, line] of ["Iris", "Moss"].entries()) {
					inspection.permission(index, "allowed");
					const done = inspection.attempt(index);
					lines.push(line);
					done(index === 0);
				}
				inspection.verified(0, results[0]);
				return {
					status: "missing",
					results: [result],
					failures: [{ index: 1, reason: "missing" }],
					assisted: false,
					userConfirmations: 0,
					userRetries: 0,
				};
			}
			inspection.recoveryReply(1, "lookup")();
			return { status: "complete", results };
		},
	);
	const options = {
		notebook: () => ({
			lines: lines.length,
			repeats: lines.length - new Set(lines).size,
		}),
	};
	await recordRun(scope, service, start, options);
	const interrupted = describeRun(lastRequest(scope));
	assert.match(interrupted, /2 attempts/);
	assert.match(interrupted, /1 verified write/);
	assert.match(interrupted, /reply missing/);
	await recordRun(scope, service, { ...position, kind: "resume" }, options);
	assert.deepEqual(lines, ["Iris", "Moss"]);
	const text = describeRun(lastRequest(scope));
	assert.match(text, /2 attempts/);
	assert.match(text, /2 verified writes/);
	assert.match(text, /2 lines {2}0 repeated writes/);
	assert.match(text, /first failure, reply missing/);
	assert.match(text, /recovered by checking the service/);
	assert.equal(measurements(scope).length, 1);
	assert.doesNotMatch(
		JSON.stringify(measurements(scope)),
		/private-service-message/,
	);
});

test("a denial is not execution and a user confirmation is not a service receipt", async (t) => {
	const scope = { ...directory(t), session: "request" };
	for (const denied of [true, false]) {
		const outcome = denied
			? { kind: "denied" as const, reason: privateWord }
			: {
					kind: "value" as const,
					value: { confirmedBy: "user", occurred: true },
				};
		const results = [{ ...result, outcome }];
		const target = host(
			async function* (command) {
				if (command.kind === "start")
					yield { ...position, kind: "calls", calls: [call] };
				else {
					yield { ...position, kind: "accepted", results };
					yield answer;
				}
			},
			async () => {
				const observer = activeInspection();
				assert.ok(observer);
				if (denied) observer.permission(0, "denied");
				else observer.confirmation(0, true);
				return { status: "complete", results };
			},
		);
		await recordRun({ ...scope, session: String(denied) }, target, start, {
			evidence: {
				results,
				expected: [{ name: call.name, arguments: call.arguments }],
			},
		});
		const text = describeRun(
			lastRequest({ ...scope, session: String(denied) }),
		);
		assert.match(text, /0 attempts {2}0 reads {2}0 verified writes/);
		assert.match(
			text,
			denied ? /Permission was denied/ : /you confirmed it happened/,
		);
		assert.doesNotMatch(text, /private-service-message/);
	}
});

test("empty or invalid command lines do not open profiles or repeat untrusted text", (t) => {
	const scope = directory(t);
	const output = {
		log: (text: string) => assert.fail(text),
		error: (text: string) =>
			assert.doesNotMatch(text, /private-service-message/),
	};
	for (const args of [
		[],
		["--last", "--last"],
		["--last", privateWord],
		["--last", "--host", privateWord],
		["--project", ""],
		["--last", "notebook", "--project", "."],
	])
		assert.equal(inspectCommand(args, output, scope), 2);
	assert.deepEqual(readdirSync(scope.directory), ["project"]);
});

test("the first measured request in an older conversation does not imply complete usage", async (t) => {
	const scope = { ...directory(t), session: "earlier", previousTurns: 2 };
	const model = measuredModel(async function* () {
		reportUsage({ totalTokens: 8, cost: 0.07 });
		yield { kind: "candidate", text: privateWord };
	});
	const target = host(async function* () {
		for await (const reply of model(turn, signal))
			yield { ...position, ...reply };
	});
	await recordRun(scope, target, start);
	assert.doesNotMatch(describeRun(lastRequest(scope)), /partial/);
	const total = describeUsage(measurements(scope));
	assert.match(total, /8 tokens .*partial/);
	assert.match(total, /Cost 0\.07 .*partial/);
});
