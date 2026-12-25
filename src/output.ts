import {
	isDeepStrictEqual,
	parseArgs,
	stripVTControlCharacters,
} from "node:util";
import { approvalFields } from "./approval.ts";
import { fileDiagnostic, fileTitle } from "./files.ts";
import { mcpDiagnostic } from "./mcp-tools.ts";
import { webTitle } from "./web.ts";
import { webLimitation } from "./web-sources.ts";
import {
	processDiagnostic,
	processTitle,
	type processTool,
} from "./processes.ts";
import type { Tool, ToolCall, ToolResult } from "./index.js";
import type { ApprovalLabel } from "./sessions.js";

export type RunSettings = {
	host?: string;
	model?: string;
	project?: string;
	attach?: string[];
	prompt?: string;
};
export type Format = "text" | "json" | "jsonl";
type Inspect = (value: unknown) => void;
export type Evidence = {
	command?: ReturnType<typeof processTool>["report"];
	unconfirmed?: boolean;
	web?: boolean;
	tools?: Tool[];
	inspect?: Inspect;
	results: ToolResult[];
	expected: Pick<ToolCall, "name" | "arguments">[];
};
export function commandReports({ command, results }: Evidence) {
	return results.flatMap((result) => command?.(result) ?? []);
}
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

const credential =
	/Bearer\s|BEGIN .*PRIVATE KEY|:\/\/[^/?#\s]+:[^/?#\s]+@|[?&](?:api[_-]?key|access[_-]?token|token|password|signature)=/i;

function labelText(value: string, inspect?: Inspect, multiline = false) {
	const text = publicText(value).replace(/\p{Bidi_Control}/gu, "");
	const label = (multiline ? text : text.replace(/\s+/gu, " ")).trim();
	if (!label || credential.test(label)) return;
	try {
		inspect?.([value, label]);
		return label;
	} catch {
		return;
	}
}

export function toolTitle(value?: string, inspect?: Inspect) {
	if (value) return labelText(value, inspect);
}

export function reviewTarget(
	target: string,
	call: ToolCall,
	hostTool?: Tool,
): ApprovalLabel | undefined {
	const text = publicText(target).replace(/\p{Bidi_Control}/gu, "");
	if (!text.trim() || credential.test(text)) return;
	if (hostTool) {
		const field = approvalFields(hostTool, call.arguments);
		for (const [key, value] of Object.entries(call.arguments)) {
			if (
				field(key) ||
				(typeof value !== "string" && typeof value !== "number")
			)
				continue;
			const privateValue = publicText(String(value)).trim();
			if (privateValue && text.includes(privateValue)) return;
		}
	}
	const [description, ...details] = text.split("\n");
	return { description, details };
}

export function approvalLabel(
	tool: Tool | undefined,
	call: ToolCall,
	inspect?: Inspect,
): ApprovalLabel | undefined {
	if (!tool) return;
	const command = processTitle(tool);
	if (command) return { description: command, details: [] };
	const description =
		[
			fileTitle(tool),
			webTitle(tool),
			tool.description,
			tool.schema.title,
			tool.schema.description,
		]
			.map((value) =>
				typeof value === "string" ? labelText(value, inspect, true) : undefined,
			)
			.find((value) => value && value !== tool.name) ?? "";
	const details: string[] = [];
	try {
		const field = approvalFields(tool, call.arguments);
		for (const [name, value] of Object.entries(call.arguments)) {
			if (
				typeof value !== "string" &&
				typeof value !== "number" &&
				typeof value !== "boolean"
			)
				continue;
			const label = field(name);
			if (!label) continue;
			const target = labelText(String(value), inspect);
			if (!target) continue;
			const detail = labelText(`${label} ${target}`, inspect);
			if (detail) details.push(detail);
		}
	} catch {
		return { description, details: [] };
	}
	return { description, details };
}

export function actionText(change: ApprovalLabel) {
	const action = publicText(change.description).replace(/\s+/g, " ").trim();
	const target = publicText(change.details.join(", "));
	if (!action) return target || "Action";
	return target ? `“${action}” (${target})` : `“${action}”`;
}

export function unconfirmedText(attempts: ApprovalLabel[]) {
	return attempts.length
		? `Unconfirmed ${attempts.map(actionText).join(", ")}`
		: "";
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
				project: { type: "string" },
				attach: { type: "string", multiple: true },
				format: { type: "string" },
			},
			allowPositionals: true,
			tokens: true,
		});
		const names = new Set<string>();
		for (const token of tokens) {
			if (token.kind !== "option") continue;
			if (
				(token.name !== "attach" && names.has(token.name)) ||
				!token.value?.trim()
			)
				invalid = true;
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
		if (values.project) options.project = values.project;
		if (values.attach) options.attach = values.attach;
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
	{ results, expected, unconfirmed, command, web }: Evidence,
	answer?: string,
	stop?: Exclude<Outcome, "answered">,
	diagnostic?: string,
) {
	const changes = results.filter((r) => r.outcome.kind === "effect");
	const effects = changes.length;
	const commandFailure = command
		? results.map((result) => processDiagnostic(result, command)).find(Boolean)
		: undefined;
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
			: commandFailure || results.some((r) => r.outcome.kind === "failed")
				? "failed"
				: missing || unconfirmed
					? "unresolved"
					: answer === undefined
						? "failed"
						: undefined);
	if (status)
		return {
			type: "result",
			outcome: status,
			effects,
			message:
				diagnostic ??
				(status === "failed"
					? (results.map(fileDiagnostic).find(Boolean) ??
						commandFailure ??
						results.map(mcpDiagnostic).find(Boolean))
					: undefined) ??
				(web && (status === "failed" || status === "denied")
					? webLimitation(results, status)
					: undefined) ??
				messages[status],
		};
	return {
		type: "result",
		outcome: "answered" as const,
		effects,
		answer: publicText(answer ?? ""),
	};
}
