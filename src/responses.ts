import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ModelMessage, ToolCall } from "./index.js";
import type { Connection } from "./provider.js";

const status = z.literal("completed").optional();
const id = z.string().min(1).optional();
const message = z.object({
	type: z.literal("message"),
	id,
	role: z.literal("assistant"),
	status,
	phase: z.enum(["commentary", "final_answer"]).nullish(),
	content: z.array(
		z.union([
			z.object({
				type: z.literal("output_text"),
				text: z.string(),
				annotations: z.unknown().transform(() => []),
			}),
			z.object({ type: z.literal("refusal") }),
		]),
	),
});
const output = z.array(
	z.discriminatedUnion("type", [
		message,
		z.object({
			type: z.literal("function_call"),
			id,
			status,
			call_id: z.string().min(1),
			name: z.string().min(1),
			arguments: z.string(),
		}),
		z.object({
			type: z.literal("reasoning"),
			id,
			status,
			encrypted_content: z.string().min(1),
			summary: z.unknown().transform(() => []),
		}),
	]),
);

function identity({
	name,
	url,
	model,
	keyId,
	keyEnv,
	reasoningEffort,
	store,
}: Connection) {
	return [
		name,
		url,
		model,
		keyId ?? null,
		keyEnv ?? null,
		reasoningEffort ?? null,
		store ?? false,
	];
}

export function responseOutput(config: Connection, raw: unknown) {
	const parsed = output.safeParse(raw);
	if (!parsed.success) return;
	const calls = new Map<number, { id: string; name: string; args: string }>();
	let text = "";
	let answer = "";
	for (const item of parsed.data) {
		if (item.type === "function_call")
			calls.set(calls.size, {
				id: item.call_id,
				name: item.name,
				args: item.arguments,
			});
		if (item.type === "message") {
			for (const part of item.content) {
				if (part.type === "refusal") return { refused: true } as const;
				text += part.text;
				if (item.phase !== "commentary") answer += part.text;
			}
		}
	}
	const reasoning = calls.size
		? JSON.stringify({ source: identity(config), output: parsed.data })
		: undefined;
	return { calls, text, answer, reasoning };
}

function replay(
	config: Connection,
	original: ModelMessage | undefined,
	calls: ToolCall[],
	names: Map<string, string>,
) {
	if (!original?.reasoning) return;
	try {
		const saved = JSON.parse(original.reasoning);
		if (!isDeepStrictEqual(saved.source, identity(config))) return;
		const items = output.parse(saved.output);
		let index = 0;
		for (const item of items) {
			if (item.type !== "function_call") continue;
			const call = calls[index];
			if (
				!call ||
				item.call_id !== original.calls?.[index]?.id ||
				item.name !== names.get(call.name) ||
				!isDeepStrictEqual(JSON.parse(item.arguments), call.arguments)
			)
				return;
			item.call_id = call.id;
			index++;
		}
		if (index === calls.length) return items;
	} catch {
		return;
	}
}

export function responseInput(
	config: Connection,
	messages: ModelMessage[],
	current: ModelMessage[],
	names: Map<string, string>,
) {
	const input: object[] = [];
	const batches = current.filter((item) => item.calls?.length);
	let index =
		batches.length - messages.filter((item) => item.calls?.length).length;
	for (const { role, content, calls, callId } of messages) {
		if (role === "tool") {
			input.push({
				type: "function_call_output",
				call_id: callId,
				output: content,
			});
			continue;
		}
		if (!calls?.length) {
			input.push({ role, content });
			continue;
		}
		const saved = replay(config, batches[index++], calls, names);
		if (saved) input.push(...saved);
		else {
			if (content) input.push({ role, content });
			for (const call of calls)
				input.push({
					type: "function_call",
					call_id: call.id,
					name: names.get(call.name),
					arguments: JSON.stringify(call.arguments),
				});
		}
	}
	return input;
}
