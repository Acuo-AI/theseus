import {
	isDeepStrictEqual,
	parseArgs,
	stripVTControlCharacters,
} from "node:util";
import type { Tool, ToolCall, ToolResult } from "./index.js";
import type { ApprovalLabel } from "./sessions.js";

export type RunSettings = { host?: string; model?: string; prompt?: string };
export type Format = "text" | "json" | "jsonl";
export type Evidence = {
	results: ToolResult[];
	expected: Pick<ToolCall, "name" | "arguments">[];
};
export const exitStatus = {
	answered: 0,
	failed: 1,
	invalid: 2,
	configuration: 3,
	needs_approval: 4,
	denied: 5,
	unresolved: 6,
	cancelled: 130,
};
export type Outcome = keyof typeof exitStatus;
export const messages: Record<Exclude<Outcome, "answered">, string> = {
	failed: "The request failed. Check the host before trying again.",
	invalid: "Supply one prompt or pipe a request. See theseus run --help.",
	configuration: "Check the selected host or model and try again.",
	needs_approval: "Approval is required. Continue in an interactive session.",
	denied: "Permission was denied.",
	unresolved:
		"The result is unconfirmed. Check the saved work before retrying.",
	cancelled: "Stopped. Check the saved work for any changes already made.",
};

export function publicText(text: string) {
	return stripVTControlCharacters(text)
		.replaceAll("\r\n", "\n")
		.replace(/[\p{Cc}]/gu, (c) => (c === "\n" || c === "\t" ? c : ""));
}

export function approvalLabel(
	tool: Tool | undefined,
	call: ToolCall,
): ApprovalLabel | undefined {
	if (!tool) return;
	const description = publicText(tool.description).trim();
	if (!description) return;
	const fields = tool.schema.properties;
	const details: string[] = [];
	if (
		!tool.schema.writeOnly &&
		fields &&
		typeof fields === "object" &&
		!Array.isArray(fields)
	) {
		for (const [name, value] of Object.entries(call.arguments)) {
			const field = Object.hasOwn(fields, name) ? fields[name] : undefined;
			if (
				!field ||
				typeof field !== "object" ||
				Array.isArray(field) ||
				field.writeOnly
			)
				continue;
			const title = typeof field.title === "string" ? field.title.trim() : "";
			const metadata = [
				publicText(name),
				publicText(title),
				field.format,
				field.description,
			]
				.filter((item) => typeof item === "string")
				.join(" ")
				.replace(/([a-z\d])([A-Z])/g, "$1 $2")
				.replace(/[_-]/g, " ");
			if (
				/secret|credential|pass ?(?:word|phrase|code|wd)|token|authorization|cookie|private|sensitive|(?:api|signing|access|auth) ?key|\b(?:auth|bearer|pin|otp|key|signature|session|nonce|cvv|cvc|(?:job|run|call|tool|trace) ?id)\b/i.test(
					metadata,
				)
			)
				continue;
			if (
				typeof value !== "string" &&
				typeof value !== "number" &&
				typeof value !== "boolean"
			)
				continue;
			const label =
				title ||
				name
					.replace(/([a-z\d])([A-Z])/g, "$1 $2")
					.replace(/[_-]/g, " ")
					.toLowerCase();
			const target = publicText(String(value))
				.replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
				.replace(/\s+/g, " ")
				.trim();
			if (
				!target ||
				/Bearer\s|BEGIN .*PRIVATE KEY|:\/\/[^/?#\s]+:[^/?#\s]+@|[?&](?:api[_-]?key|access[_-]?token|token|password|signature)=/i.test(
					target,
				)
			)
				continue;
			details.push(
				`${publicText(label).replace(/\s+/g, " ").trim()} ${target}`,
			);
		}
	}
	return { description, details };
}

export function parseRun(args: string[]): {
	format: Format;
	options?: RunSettings;
} {
	let format: Format = "text";
	let invalid = false;
	const flags = args.slice(
		0,
		args.includes("--") ? args.indexOf("--") : args.length,
	);
	for (let i = 0; i < flags.length; i++) {
		const arg = flags[i];
		const requested =
			arg === "--format"
				? flags[i + 1]
				: arg.startsWith("--format=")
					? arg.slice(9)
					: undefined;
		if (requested === "json" || requested === "jsonl" || requested === "text")
			format = requested;
	}
	try {
		const { values, positionals, tokens } = parseArgs({
			args,
			options: {
				host: { type: "string" },
				model: { type: "string" },
				format: { type: "string" },
			},
			allowPositionals: true,
			tokens: true,
		});
		const names = new Set<string>();
		for (const token of tokens) {
			if (token.kind !== "option") continue;
			if (names.has(token.name) || !token.value?.trim()) invalid = true;
			names.add(token.name);
		}
		if (
			invalid ||
			positionals.length > 1 ||
			(values.format !== undefined && values.format !== format)
		)
			return { format };
		const options: RunSettings = {};
		if (values.host) options.host = values.host;
		if (values.model) options.model = values.model;
		if (positionals.length) options.prompt = positionals[0];
		return { format, options };
	} catch {
		return { format };
	}
}

export function inputFor(prompt: string | undefined, pipe: string) {
	const input = prompt ?? pipe;
	if (!input.trim()) return;
	return prompt !== undefined && pipe.length
		? { input, context: pipe }
		: { input };
}

export function resultFor(
	{ results, expected }: Evidence,
	answer?: string,
	stop?: Exclude<Outcome, "answered">,
	diagnostic?: string,
) {
	const changes = results.filter((r) => r.outcome.kind === "effect");
	const effects = changes.length;
	const missing = expected.some((expectedCall) => {
		const found = changes.findIndex(
			({ call }) =>
				call.name === expectedCall.name &&
				isDeepStrictEqual(call.arguments, expectedCall.arguments),
		);
		if (found < 0) return true;
		changes.splice(found, 1);
		return false;
	});
	const status =
		stop ??
		(results.some((r) => r.outcome.kind === "denied")
			? "denied"
			: results.some((r) => r.outcome.kind === "failed")
				? "failed"
				: missing
					? "unresolved"
					: answer === undefined
						? "failed"
						: undefined);
	if (status)
		return {
			type: "result",
			outcome: status,
			effects,
			message: diagnostic ?? messages[status],
		};
	return {
		type: "result",
		outcome: "answered" as const,
		effects,
		answer: publicText(answer ?? ""),
	};
}
