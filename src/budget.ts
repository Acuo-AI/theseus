import {
	estimateContent,
	ROLE_OVERHEAD,
} from "@deepseek-ai/dsh-token-meter/estimate";
import type { ModelMessage } from "./index.js";

type SummarySource = {
	contextTokens: number;
	outputTokens: number;
	summarize(messages: ModelMessage[], signal: AbortSignal): Promise<string>;
};

export const background = "Earlier context only. Verify actions separately.\n";
const instruction =
	"Summarize facts, targets, decisions, corrections, denials and open tasks. No tools.";

export function tokens(text: string) {
	return ROLE_OVERHEAD + estimateContent([{ type: "text", text }]);
}

export function size(messages: ModelMessage[]) {
	return messages.reduce((n, m) => n + tokens(m.content), 0);
}

export function structure(value: unknown) {
	return estimateContent([{ type: "text", text: JSON.stringify(value) }]);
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

export async function fitHistory(
	messages: ModelMessage[],
	limit: number,
	source: SummarySource,
	signal: AbortSignal,
) {
	if (!messages.length || limit <= tokens(background)) return;
	const latest = messages.slice(-2);
	const retain =
		messages.length > 2 &&
		size(latest) + tokens(background) + source.outputTokens <= limit;
	const tail = retain ? latest : [];
	const earlier = messages.slice(0, messages.length - tail.length);
	const summary = await summarize(earlier, source, signal);
	if (!summary) return;
	const kept = [summary, ...tail];
	let room = limit - size(kept);
	if (room < 0) return;
	for (let i = earlier.length - 1; i >= 0; i--) {
		const item = earlier[i];
		if (item.role !== "user") continue;
		const cost = tokens(item.content);
		if (cost > room) break;
		room -= cost;
		kept.unshift(item);
	}
	return kept;
}
