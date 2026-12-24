import { readFileSync, writeFileSync, existsSync } from "node:fs";
import assert from "node:assert/strict";

export function load(path) {
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}
export function save(path, value) {
	writeFileSync(path, JSON.stringify(value));
}

export function notebook({ kind, request }) {
	const { runId, calls, scenario } = load("permission.json");
	const { call } = request;
	assert.equal(request.runId, runId);
	assert.deepEqual(
		call,
		calls.find((c) => c.id === call.id),
	);
	const loseReceipt =
		kind === "append" &&
		call.id === "B" &&
		["lookup", "unknown", "inconclusive"].includes(scenario);
	const service = load("service.json") ?? {
		attempts: [],
		lines: [],
		lookups: [],
		effects: [],
	};
	const receipts = load("receipts.json") ?? [];
	let result;
	if (kind === "append") {
		service.attempts.push(call.id);
		const { text } = call.arguments;
		const line = service.lines.push(text);
		result = {
			...request,
			outcome: { kind: "effect", receipt: { line, text } },
		};
		service.effects.push(result);
	} else {
		assert.equal(kind, "lookup");
		service.lookups.push(call.id);
		assert.notEqual(scenario, "unknown");
		if (scenario !== "inconclusive")
			result = service.effects.find(
				(r) => r.runId === request.runId && r.call.id === call.id,
			);
	}
	save("service.json", service);
	if (result && !loseReceipt) save("receipts.json", [...receipts, result]);
	return result ?? null;
}

if (import.meta.main) {
	const request = JSON.parse(readFileSync(0, "utf8"));
	process.stdout.write(JSON.stringify(notebook(request)));
}
