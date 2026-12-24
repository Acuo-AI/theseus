import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";

const grant = new AbortController();
if (process.argv[2] !== "allow") grant.abort();
const incoming = createInterface({ input: process.stdin })[
	Symbol.asyncIterator
]();
async function receive() {
	const line = await incoming.next();
	assert.ok(!line.done);
	return JSON.parse(line.value);
}
function reply(value) {
	process.stdout.write(`${JSON.stringify(value)}\n`);
}
const first = await receive();
assert.equal(first.kind, "request");
const { request } = first;
const { call } = request;
const records = [];
const lines = [];
const permissions = [!grant.signal.aborted];
reply({ permitted: permissions[0] });
let next = await receive();
if (next.kind === "revoke") {
	grant.abort();
	reply({ permitted: !grant.signal.aborted });
	next = await receive();
}
assert.deepEqual(next, { kind: "execute", request });
let calculations = 0;
let attempts = 0;
function execute() {
	permissions.push(!grant.signal.aborted);
	if (!permissions.at(-1))
		return { kind: "denied", reason: "Permission denied" };
	const args = call.arguments;
	if (
		call.name === "add" &&
		isDeepStrictEqual(Object.keys(args).sort(), ["left", "right"]) &&
		typeof args.left === "number" &&
		typeof args.right === "number"
	) {
		calculations++;
		return { kind: "value", value: args.left + args.right };
	}
	if (
		call.name === "append" &&
		isDeepStrictEqual(Object.keys(args), ["text"]) &&
		typeof args.text === "string"
	) {
		attempts++;
		lines.push(args.text);
		return { kind: "effect", receipt: { text: args.text, line: lines.length } };
	}
	return { kind: "failed", reason: "Invalid request" };
}
const result = { ...request, outcome: execute() };
records.push(structuredClone(result));
reply({ permissions, records, lines, attempts, calculations, result });
