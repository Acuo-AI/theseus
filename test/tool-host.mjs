import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const { request, allowed } = JSON.parse(readFileSync(0, "utf8"));
const { call } = request;
const records = [];
const lines = [];
let calculations = 0;
let attempts = 0;
function execute() {
	if (!allowed) return { kind: "denied", reason: "Permission denied" };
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
process.stdout.write(
	JSON.stringify({ records, lines, attempts, calculations, result }),
);
