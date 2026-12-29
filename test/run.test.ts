import assert from "node:assert/strict";
import { test } from "node:test";
import type { Tool, ToolCall } from "../src/index.js";
import { observe } from "../src/run.ts";
import { protect } from "../src/provider.ts";
import {
	approvalLabel,
	inputFor,
	parseRun,
	publicText,
	reviewTarget,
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

test("late activity cannot append another script event after a candidate or Stop", (t) => {
	const log = t.mock.method(console, "log", () => {});
	const event = { runId: "current", version: 1, revision: 2 } as const;
	for (const stopped of [false, true]) {
		const view = observe({ results: [], expected: [] }, "jsonl");
		if (stopped) view.finish(undefined, true);
		else view.event({ ...event, kind: "candidate", text: "Saved." });
		view.event({ ...event, kind: "progress", text: "Obsolete" });
		view.event({ ...event, kind: "calls", calls: [] });
	}
	assert.equal(log.mock.callCount(), 0);
});

test("malformed flags and ambiguous arguments stop before opening the host", () => {
	assert.deepEqual(parseRun(["--unattended", "--project", "work"]).options, {
		unattended: true,
		project: "work",
	});
	assert.deepEqual(parseRun(["--", "--unattended"]).options, {
		prompt: "--unattended",
	});
	for (const argv of [
		["--unattended", "--unattended"],
		["--unattended=false"],
		["--unattended", "--host", "orders.mjs"],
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
	assert.deepEqual(reviewTarget("Hold order 219?\nExpress", call, tool), {
		description: "Hold order 219?",
		details: ["Express"],
	});
	for (const text of [
		"privateUser",
		"privateAuth",
		"privateLogin",
		"privatePhrase",
		"privateSecret",
		"privateKey",
		call.arguments.url,
		"Bearer abc",
		"?token=abc",
	]) {
		assert.equal(
			reviewTarget(`Hold order 219?\n${text}`, call, tool),
			undefined,
		);
	}
	assert.equal(reviewTarget("\x1b[2J", call, tool), undefined);
	const view = observe({ results: [], expected: [], tools: [tool] });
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

test("resumed approval and activity keep the order visible without exposing the configured key", () => {
	const key = "abcdef0123456";
	const { inspect } = protect(
		[
			{
				name: "orders",
				provider: "local",
				model: "fixture",
				url: "http://127.0.0.1:1/v1",
				keyEnv: "MODEL_KEY",
				contextTokens: 8192,
				outputTokens: 512,
			},
		],
		{ MODEL_KEY: key },
	);
	const runId = "saved";
	const tool = {
		name: "hold",
		description: `Hold using ${key}`,
		schema: {
			title: "Hold abcdef\u202e0123456",
			description: "Hold this order?",
			properties: {
				order: { type: "integer" },
				customer: { type: "string", title: key },
				method: { type: "string" },
			},
		},
	};
	const call = {
		name: tool.name,
		id: "first",
		arguments: { order: 218, customer: "Taylor", method: key },
	};
	const view = observe({ tools: [tool], results: [], expected: [], inspect });
	view.event({
		kind: "resumed",
		runId,
		version: 1,
		revision: 3,
		pending: [call],
	});
	assert.deepEqual(view.approval({ runId, call }), {
		description: "Hold this order?",
		details: ["order 218"],
	});
});

const consequent = "then";

function targets(
	schema: Tool["schema"],
	args: ToolCall["arguments"] = { order: 219, hidden: "privateGrant" },
) {
	const name = "privateHandler";
	return approvalLabel(
		{ description: "Hold this order?", name, schema },
		{ id: "privateCall", name, arguments: args },
	)?.details;
}

test("references and composition protect credentials without hiding public order numbers", () => {
	const limited = { type: "string", writeOnly: true };
	const definitions = {
		limited,
		credential: { allOf: [{ $ref: "#/definitions/limited" }] },
		"a/b~c": { $ref: "#/definitions/credential" },
		masked: { type: "string", format: "password" },
		access: { type: "string", description: "Account credential" },
		nested: {
			$id: "inner.json",
			definitions: { limited },
			$ref: "#/definitions/limited",
		},
		loop: { $ref: "#/definitions/loop" },
	};
	const cases: Tool["schema"][] = [
		{ $ref: "#/definitions/limited" },
		{ allOf: [limited] },
		{ $ref: "#/definitions/a~1b~0c" },
		{ allOf: [{ type: "string" }, { $ref: "#/definitions/masked" }] },
		{ $ref: "#/definitions/access" },
		{ $ref: "inner.json" },
		{ $ref: "#/definitions/loop" },
		{ $ref: "#/definitions/missing" },
		{ anyOf: [{ type: "string" }, { $ref: "#/definitions/limited" }] },
		{ oneOf: [{ type: "integer" }, limited] },
		{ if: { type: "string" }, [consequent]: { writeOnly: true } },
		{ if: { type: "integer" }, else: { writeOnly: true } },
	];
	for (const hidden of cases) {
		const schema = {
			$id: "https://example.invalid/order.json",
			definitions,
			properties: { order: { type: "integer" }, hidden },
		};
		assert.deepEqual(targets(schema), ["order 219"], JSON.stringify(hidden));
	}
});

test("object privacy applies across local definitions, patterns, dependencies and branches", () => {
	const hide = { properties: { hidden: { writeOnly: true } } };
	const protect = { writeOnly: true };
	const fields = {
		properties: { order: { type: "integer" }, hidden: { type: "string" } },
	};
	const cases: Tool["schema"][] = [
		{ allOf: [hide] },
		{
			allOf: [{ $ref: "#/definitions/restricted" }],
			definitions: { restricted: hide },
		},
		{ anyOf: [{}, hide] },
		{ oneOf: [{ required: ["absent"] }, hide] },
		{ if: { required: ["order"] }, [consequent]: hide },
		{ if: { required: ["absent"] }, else: hide },
		{ dependencies: { order: hide } },
		{ dependentSchemas: { order: hide } },
		{ patternProperties: { "^hi": protect } },
		{ allOf: [{ properties: { order: {} }, additionalProperties: protect }] },
		{ allOf: [{ properties: { order: {} }, unevaluatedProperties: protect }] },
		{ propertyNames: { if: { const: "hidden" }, [consequent]: protect } },
	];
	for (const rules of cases)
		assert.deepEqual(
			targets({ ...fields, ...rules }),
			["order 219"],
			JSON.stringify(rules),
		);
	for (const rules of [
		protect,
		{ allOf: [protect] },
		{ anyOf: [{}, protect] },
		{ if: { required: ["hidden"] }, [consequent]: protect },
		{ $ref: "#/definitions/whole", definitions: { whole: protect } },
	] as Tool["schema"][])
		assert.deepEqual(
			targets({ ...fields, ...rules }),
			[],
			JSON.stringify(rules),
		);
});

test("public composed fields retain their titles and only apply matching alternatives", () => {
	const schema: Tool["schema"] = {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		$id: "https://example.invalid/requests.json",
		$defs: {
			target: { $anchor: "target", type: "integer", title: "Order number" },
			client: {
				properties: {
					order: { $ref: "#target" },
					hidden: { $ref: "#/$defs/limited" },
				},
			},
			limited: { type: "string", writeOnly: true },
		},
		allOf: [
			{
				oneOf: [{ type: "array", writeOnly: true }, { $ref: "#/$defs/client" }],
			},
			{
				if: { properties: { order: { const: 220 } } },
				[consequent]: { writeOnly: true },
			},
			{
				properties: {
					order: {
						anyOf: [{ type: "string", writeOnly: true }, { type: "integer" }],
					},
				},
			},
		],
		unevaluatedProperties: { writeOnly: true },
	};
	assert.deepEqual(targets(schema), ["Order number 219"]);
	assert.deepEqual(targets(schema, { order: 220, hidden: "privateGrant" }), []);
	assert.deepEqual(
		targets({
			patternProperties: {
				"^ord": { type: "integer" },
				"^hid": { writeOnly: true },
			},
		}),
		["order 219"],
	);
	assert.deepEqual(
		targets({
			properties: {
				order: {
					if: { type: "string" },
					[consequent]: { writeOnly: true },
					else: { title: "Order" },
				},
			},
		}),
		["Order 219"],
	);
});

test("dynamic and recursive privacy annotations never expose a credential or hide its public sibling", () => {
	const hidden = { writeOnly: true };
	const order = { type: "integer" };
	const cases: Tool["schema"][] = [
		{
			$schema: "https://json-schema.org/draft/2020-12/schema",
			$defs: {
				scoped: { $dynamicAnchor: "value", ...hidden },
				inner: {
					$id: "field.json",
					$defs: { value: { $dynamicAnchor: "value", type: "string" } },
					$dynamicRef: "#value",
				},
			},
			properties: { order, hidden: { $ref: "field.json" } },
		},
		{
			$schema: "https://json-schema.org/draft/2019-09/schema",
			$defs: {
				limited: {
					$id: "field.json",
					$recursiveAnchor: true,
					anyOf: [
						{ type: "string", ...hidden },
						{ type: "object", properties: { nested: { $recursiveRef: "#" } } },
					],
				},
			},
			properties: { order, hidden: { $ref: "field.json" } },
		},
		{
			definitions: {
				a: { $ref: "#/definitions/b" },
				b: { $ref: "#/definitions/a" },
			},
			properties: { hidden: { $ref: "#/definitions/b" }, order },
		},
		{ properties: { hidden: { $ref: "#/%E0" }, order } },
	];
	for (const schema of cases)
		assert.deepEqual(targets(schema), ["order 219"], JSON.stringify(schema));
});

test("later tool changes cannot relabel an earlier request or expose its protected fields", () => {
	const name = "privateHandler";
	const tool = {
		name,
		description: "Hold this order?",
		schema: {
			properties: { hidden: { writeOnly: true }, order: { type: "integer" } },
		},
	};
	const replacement = {
		name,
		description: "Ship this order?",
		schema: {
			properties: { hidden: { type: "string" }, order: { type: "integer" } },
		},
	};
	const first = {
		id: "first",
		name,
		arguments: { order: 219, hidden: "privateGrant" },
	};
	const next = {
		id: "second",
		name,
		arguments: { order: 220, hidden: "privateGrant" },
	};
	const runId = "current";
	for (const resumed of [false, true]) {
		const evidence: Evidence = {
			results: [],
			expected: [],
			tools: [tool],
		};
		const view = observe(evidence);
		if (resumed)
			view.event({
				kind: "resumed",
				version: 1,
				runId,
				revision: 2,
				pending: [first],
			});
		else
			view.event({
				kind: "calls",
				version: 1,
				runId,
				revision: 2,
				calls: [first],
			});
		assert.deepEqual(view.approval({ runId, call: first }), {
			description: tool.description,
			details: ["order 219"],
		});
		evidence.tools = [replacement];
		const result = {
			runId,
			call: first,
			outcome: { kind: "effect" as const, receipt: {} },
		};
		view.event({
			kind: "accepted",
			version: 1,
			runId,
			revision: 3,
			results: [result],
		});
		evidence.results.push(result);
		view.event({
			kind: "calls",
			version: 1,
			runId,
			revision: 4,
			calls: [next],
		});
		assert.deepEqual(view.approval({ runId, call: next }), {
			description: tool.description,
			details: ["order 220"],
		});
	}
});

test("a title or public description can identify the action without a tool selector", () => {
	const name = "privateHandler";
	const call = {
		name,
		id: "privateCall",
		arguments: { order: 218, hidden: "privateGrant" },
	};
	const schema = {
		properties: { order: { type: "integer" }, hidden: { writeOnly: true } },
	};
	for (const [description, title, summary, expected] of [
		["Hold this order?", "Order", "Other", "Hold this order?"],
		["", "\x1b[33mHold this order?\x1b[0m", "Other", "Hold this order?"],
		[" \n ", name, "Hold this order?", "Hold this order?"],
		[name, "", "", ""],
	]) {
		assert.deepEqual(
			approvalLabel(
				{
					name,
					description,
					schema: { ...schema, title, description: summary },
				},
				call,
			),
			{ description: expected, details: ["order 218"] },
		);
	}
});

test("only matching ordinary results can describe unverified attempts after Stop", () => {
	const runId = "current";
	const name = "privateHandler";
	const tool = {
		name,
		description: "Hold this order?",
		schema: { properties: { order: { type: "integer" } } },
	};
	const call = { name, id: "first", arguments: { order: 219 } };
	const effect = {
		runId,
		call,
		outcome: { kind: "effect" as const, receipt: { key: "privateReceipt" } },
	};
	for (const item of [
		effect,
		{ ...effect, runId: "other" },
		{ ...effect, call: { ...call, id: "old" } },
		{ ...effect, call: { ...call, arguments: { order: 220 } } },
	]) {
		const evidence: Evidence = { tools: [tool], results: [], expected: [] };
		const view = observe(evidence);
		view.event({
			kind: "calls",
			runId,
			version: 1,
			revision: 2,
			calls: [call],
		});
		view.dispatch({ status: "cancelled", results: [item] });
		view.event({ kind: "cancelled", runId, version: 1, revision: 3 });
		const result = view.finish(undefined, true);
		assert.equal(result.effects, 0);
		assert.equal(result.outcome, "cancelled");
		assert.equal(
			result.message?.includes("Unconfirmed “Hold this order?” (order 219)"),
			item === effect,
		);
		assert.doesNotMatch(JSON.stringify(result), /private|receipt|220/);
		assert.deepEqual(evidence.results, []);
	}
});
