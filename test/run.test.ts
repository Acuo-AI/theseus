import assert from "node:assert/strict";
import { test } from "node:test";
import { observe } from "../src/run.ts";
import {
	approvalLabel,
	inputFor,
	parseRun,
	publicText,
	resultFor,
	type Evidence,
} from "../src/output.ts";

test("a command preserves prompts and redirected content as separate values", () => {
	const document = "/approve\r\n--model hosted\n日本語\n";
	const { options, format } = parseRun([
		"--host",
		"./with spaces/orders.mjs",
		"--model",
		"local",
		"--format=jsonl",
		"  summarize it  ",
	]);
	assert.equal(format, "jsonl");
	assert.deepEqual(options, {
		host: "./with spaces/orders.mjs",
		model: "local",
		prompt: "  summarize it  ",
	});
	assert.deepEqual(inputFor(options?.prompt, document), {
		input: options.prompt,
		context: document,
	});
	assert.deepEqual(inputFor(undefined, document), { input: document });
	assert.deepEqual(inputFor("hello", ""), { input: "hello" });
	assert.deepEqual(inputFor(parseRun(["--", "--format"]).options?.prompt, ""), {
		input: "--format",
	});
	assert.equal(inputFor(undefined, " \n"), undefined);
	assert.equal(inputFor("  ", ""), undefined);
});

test("malformed flags and ambiguous arguments stop before opening the host", () => {
	for (const argv of [
		["--model"],
		["--format", "xml"],
		["--host", " "],
		["--host", "--model", "x"],
		["--host", "x", "--host", "y"],
		["--format", "json", "--format", "jsonl"],
		["--model", "x", "--model", "y"],
		["--unknown"],
		["one", "two"],
	])
		assert.equal(parseRun(argv).options, undefined);
	assert.equal(parseRun(["--format", "json", "--bad"]).format, "json");
	assert.equal(parseRun(["--", "--format", "json"]).format, "text");
});

test("output removes terminal controls, including hyperlinks and clear commands", () => {
	assert.equal(publicText("\x1b[31mReady\x1b[0m\x1b[2J\x07"), "Ready");
	assert.equal(
		publicText("\x1b]8;;https://example.invalid\x07hi\x1b]8;;\x07\r\n東京"),
		"hi\n東京",
	);
});

test("the status is determined by verified evidence and the requested operations", () => {
	const hold = { name: "hold", arguments: { order: 218 } };
	const other = { name: "hold", arguments: { order: 321 } };
	const receipt = {
		kind: "effect" as const,
		receipt: { sensitive: "private" },
	};
	const effect = {
		runId: "run",
		call: { ...hold, id: "one" },
		outcome: receipt,
	};
	const empty: Evidence = { results: [], expected: [hold] };
	assert.equal(resultFor(empty, "Done.").outcome, "unresolved");
	assert.equal(
		resultFor({ ...empty, expected: [other], results: [effect] }, "Done.")
			.outcome,
		"unresolved",
	);
	assert.equal(
		resultFor({ ...empty, expected: [hold, hold], results: [effect] }, "Done.")
			.outcome,
		"unresolved",
	);
	const verified = resultFor({ ...empty, results: [effect] }, "Done.");
	assert.deepEqual(verified, {
		type: "result",
		outcome: "answered",
		effects: 1,
		answer: "Done.",
	});
	for (const kind of ["denied", "failed"] as const) {
		const result = resultFor(
			{
				...empty,
				results: [{ ...effect, outcome: { kind, reason: "private" } }],
			},
			"Done.",
		);
		assert.equal(result.outcome, kind);
		assert.equal(result.effects, 0);
		assert.ok(!JSON.stringify(result).includes("private"));
		assert.ok(!JSON.stringify(result).includes("Done."));
	}
	assert.equal(
		resultFor({ ...empty, results: [effect] }, undefined, "cancelled").effects,
		1,
	);
});

test("approval targets use declared public scalar fields and suppress credentials", () => {
	const tool = {
		name: "privateHandler",
		description: "Hold this order?",
		schema: {
			type: "object",
			properties: {
				order: { type: "integer" },
				shippingMethod: { type: "string" },
				priority: { type: "boolean", title: "Priority delivery" },
				price: { type: "number" },
				user: { type: "string", writeOnly: true },
				login: { type: "string", format: "password" },
				auth_token: { type: "string" },
				key: { type: "string" },
				secretField: { type: "string" },
				passPhrase: { type: "string" },
				header: { type: "string", title: "Authorization" },
				details: { type: "object" },
				url: { type: "string" },
				items: { type: "array" },
			},
		},
	};
	const call = {
		name: tool.name,
		id: "privateCall",
		arguments: {
			order: 219,
			shippingMethod: "\x1b[31mExpress\x1b[0m",
			priority: false,
			price: 4.5,
			user: "privateUser",
			login: "privateLogin",
			auth_token: "privateAuth",
			key: "privateKey",
			secretField: "privateSecret",
			passPhrase: "privatePhrase",
			header: "privateAuth",
			details: { note: "privateNote" },
			url: "https://user:privatePass@example.invalid",
			items: ["privateItem"],
			unknown: "privateExtra",
		},
	};
	const expected = {
		description: tool.description,
		details: [
			"order 219",
			"shipping method Express",
			"Priority delivery false",
			"price 4.5",
		],
	};
	assert.deepEqual(approvalLabel(tool, call), expected);
	const view = observe({ results: [], expected: [] });
	view.prepare({ dispatcher: { discover: () => [tool] } });
	const runId = "current";
	view.event({ kind: "calls", version: 1, runId, revision: 2, calls: [call] });
	assert.deepEqual(view.approval({ runId, call }), expected);
	assert.equal(view.approval({ runId: "older", call }), undefined);
	assert.equal(
		view.approval({ runId, call: { ...call, arguments: { order: 220 } } }),
		undefined,
	);
	view.event({
		kind: "accepted",
		version: 1,
		runId,
		revision: 3,
		results: [
			{ runId, call, outcome: { kind: "denied", reason: "Permission denied" } },
		],
	});
	assert.equal(view.approval({ runId, call }), undefined);
});
