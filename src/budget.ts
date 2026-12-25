import type { ModelMessage } from "./index.js";

type SummarySource = {
	contextTokens: number;
	outputTokens: number;
	summarize(messages: ModelMessage[], signal: AbortSignal): Promise<string>;
};

export const background = "Earlier context only. Verify actions separately.\n";
const instruction =
	"Summarize facts, targets, decisions, corrections, denials and open tasks. No tools.";

export const framing = 4;

export function density(text: string) {
	return Math.ceil(text.length / 4);
}

export function tokens(text: string) {
	return framing * 2 + density(text);
}

export function size(messages: ModelMessage[]) {
	return messages.reduce(
		(n, m) =>
			n +
			tokens(m.content) +
			(m.calls?.length ? structure(m.calls) : 0) +
			(m.callId ? structure(m.callId) : 0),
		0,
	);
}

export function structure(value: unknown) {
	return framing + density(JSON.stringify(value));
}

export function pressure(
	contextTokens: number,
	outputTokens: number,
	reserved = outputTokens,
) {
	const available = contextTokens - outputTokens;
	return Math.floor(
		Math.min(
			contextTokens * 0.8,
			contextTokens - reserved - Math.min(65536, Math.floor(available / 4)),
		),
	);
}

export async function summarize(
	messages: ModelMessage[],
	source: SummarySource,
	signal: AbortSignal,
	current: () => boolean = () => true,
) {
	const available =
		source.contextTokens - source.outputTokens - tokens(instruction);
	const overhead = tokens("");
	let summary: ModelMessage | undefined;
	let index = 0;
	let offset = 0;
	while (index < messages.length) {
		signal.throwIfAborted();
		if (!current()) return;
		const batch: ModelMessage[] = summary ? [summary] : [];
		let room = available - size(batch);
		const start = index;
		const from = offset;
		while (index < messages.length && room > overhead) {
			const { role, content } = messages[index];
			let end = Math.min(content.length, offset + (room - overhead) * 4);
			if (
				end < content.length &&
				/[\uD800-\uDBFF]/.test(content.charAt(end - 1))
			)
				end--;
			if (end === offset && content.length) break;
			const part = content.slice(offset, end);
			batch.push({ role, content: part });
			room -= tokens(part);
			if (end < content.length) {
				offset = end;
				break;
			}
			offset = 0;
			index++;
		}
		if (start === index && from === offset) return;
		const text = await source.summarize(
			[...batch, { role: "user", content: instruction }],
			signal,
		);
		signal.throwIfAborted();
		if (typeof text !== "string" || !text.trim()) return;
		summary = { role: "assistant", content: background + text };
	}
	return summary;
}

function isReply(message?: ModelMessage) {
	return (
		message?.role === "assistant" &&
		!message.calls?.length &&
		!message.content.startsWith(background)
	);
}

export function planHistory(
	messages: ModelMessage[],
	limit: number,
	source: SummarySource,
	evidence: readonly number[] = [],
) {
	const latest = messages.slice(-2);
	const latestSize = size(latest) + (evidence[messages.length - 1] ?? 0);
	const reserved =
		messages.length > 2 &&
		latest[0].role === "user" &&
		isReply(latest[1]) &&
		latestSize + tokens(background) + source.outputTokens <= limit;
	const last = messages.findLast((message) => message.role === "user");
	const protectedSize = reserved ? latestSize : last ? tokens(last.content) : 0;
	async function compact(signal: AbortSignal, current?: () => boolean) {
		const earlier = reserved ? messages.slice(0, -2) : messages;
		const summary = await summarize(earlier, source, signal, current);
		if (!summary) return;
		let remaining = limit - tokens(summary.content);
		if (remaining < 0 || (reserved && latestSize > remaining)) return;
		const kept: ModelMessage[] = [];
		let summaryIncluded = false;
		for (let i = messages.length - 1; i >= 0; i--) {
			const request = messages[i];
			if (request.role !== "user") continue;
			const cost = tokens(request.content);
			if (cost > remaining) break;
			remaining -= cost;
			const reply = messages[i + 1];
			const replyCost = isReply(reply)
				? tokens(reply.content) + (evidence[i + 1] ?? 0)
				: Infinity;
			if (replyCost <= remaining) {
				kept.push(reply);
				remaining -= replyCost;
			} else if (!summaryIncluded) {
				kept.push(summary);
				summaryIncluded = true;
			}
			kept.push(request);
		}
		if (!summaryIncluded) kept.push(summary);
		return kept.reverse();
	}
	return { protectedSize, compact };
}

export async function fitHistory(
	messages: ModelMessage[],
	limit: number,
	source: SummarySource,
	signal: AbortSignal,
	evidence?: readonly number[],
) {
	if (!messages.length || limit <= tokens(background)) return;
	return planHistory(messages, limit, source, evidence).compact(signal);
}
