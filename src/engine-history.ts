import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { preferenceMessages } from "./preferences.ts";
import {
	density,
	framing,
	pressure,
	size,
	structure,
	tokens,
} from "./budget.ts";
import type {
	Json,
	ModelContext,
	ModelMessage,
	RunState,
	Tool,
	ToolCall,
	ToolResult,
	Turn,
} from "./index.js";

const continuation =
	"Continue the assignment using the saved tool results. Do not repeat completed actions.";
const preamble =
	"This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.\n\n<compacted-summary>";
const closing = "</compacted-summary>";

export function ensure(value: unknown, message: string): asserts value {
	if (!value) throw new Error(message);
}

function asCall(id: string, name: string, args: unknown): ToolCall {
	ensure(typeof args === "string", "Invalid tool arguments");
	const input = JSON.parse(args);
	ensure(
		input &&
			typeof input === "object" &&
			!Array.isArray(input) &&
			JSON.stringify(input) === args,
		"Invalid tool arguments",
	);
	return { id, name, arguments: input };
}

function content(outcome: ToolResult["outcome"]) {
	switch (outcome.kind) {
		case "value":
			return typeof outcome.value === "string"
				? outcome.value
				: JSON.stringify(outcome.value);
		case "effect":
			return JSON.stringify(outcome.receipt);
		case "denied":
		case "failed":
			return outcome.reason;
	}
}

function outcomeKind({ outcome }: ToolResult) {
	return outcome.kind === "value" && typeof outcome.value === "string"
		? "text"
		: outcome.kind;
}

export function replayBatch(
	results: ToolResult[],
	contentText: string,
): ModelMessage[] {
	return [
		{
			role: "assistant",
			content: contentText,
			calls: results.map(({ call }) => call),
		},
		...results.map(
			({ call, outcome }): ModelMessage => ({
				role: "tool",
				callId: call.id,
				content:
					outcome.kind === "effect"
						? JSON.stringify({ kind: "effect" })
						: content(outcome),
			}),
		),
		{ role: "user", content: continuation },
	];
}

export function exchanges(history: ModelMessage[]) {
	const messages: ModelMessage[] = [];
	const batches = new Map<ModelMessage, ModelMessage[]>();
	let batch: ModelMessage[] = [];
	for (const [i, message] of history.entries()) {
		if (
			message.role === "tool" ||
			message.calls?.length ||
			(message.role === "user" &&
				message.content === continuation &&
				history[i - 1]?.role === "tool")
		) {
			batch.push(message);
			continue;
		}
		if (
			batch.length &&
			message.role === "assistant" &&
			messages.at(-1)?.role === "user"
		)
			batches.set(message, batch);
		messages.push(message);
		batch = [];
	}
	return { messages, batches };
}

export function visibleMessages(
	messages: ModelMessage[],
	tools: readonly Tool[],
	keep = new Set<string>(),
) {
	const available = new Set(tools.map(({ name }) => name));
	const hidden = new Set<string>();
	const visible: ModelMessage[] = [];
	let omitted = false;
	for (const message of messages) {
		if (message.calls?.length) {
			hidden.clear();
			const calls = message.calls.filter((call) => {
				if (available.has(call.name) || keep.has(call.id)) return true;
				hidden.add(call.id);
				return false;
			});
			omitted = !calls.length;
			if (!hidden.size) visible.push(message);
			else if (calls.length)
				visible.push({ role: "assistant", content: "", calls });
		} else if (message.callId) {
			if (!hidden.has(message.callId)) visible.push(message);
		} else {
			const skip =
				omitted && message.role === "user" && message.content === continuation;
			omitted = false;
			if (!skip) visible.push(message);
		}
	}
	return visible;
}

export function savedBatches(state: RunState, visible?: ModelMessage[]) {
	const saved = state.checkpoint;
	if (
		!saved ||
		typeof saved !== "object" ||
		Array.isArray(saved) ||
		saved.engine !== "theseus"
	)
		return [];
	const { history, pending } = restore(state, saved);
	type Batch = { first: string; size: number };
	const groups = new Map<string, Batch>();
	let offset = 0;
	for (const event of history.events) {
		if (event.type === "tool/call") {
			const first = state.results[offset].call.id;
			const batch = groups.get(first) ?? { first, size: 0 };
			batch.size++;
			groups.set(String(event.data.callId), batch);
		}
		if (event.type === "tool/result") offset++;
	}
	if (!visible) {
		appendResults(history, pending, state.results);
		visible = messages(history, state);
	}
	const stored = new Map(
		state.results.map((result) => [result.call.id, result]),
	);
	return visible.flatMap((message, i) => {
		if (!message.calls?.length) return [];
		const recorded = new Map<Batch, string[]>();
		for (const [j, call] of message.calls.entries()) {
			const result = stored.get(call.id);
			const reply = visible[i + j + 1];
			const batch = groups.get(call.id);
			if (
				!batch ||
				!result ||
				!isDeepStrictEqual(call, result.call) ||
				reply?.role !== "tool" ||
				reply.callId !== call.id ||
				!matchesContent(reply.content, result.outcome)
			)
				continue;
			const ids = recorded.get(batch) ?? [];
			ids.push(call.id);
			recorded.set(batch, ids);
		}
		return Array.from(recorded, ([{ first, size }, ids]) => ({
			first,
			ids,
			text:
				ids.length === size && ids.length === message.calls?.length
					? message.content
					: "",
		}));
	});
}

function matchesContent(text: string, outcome: ToolResult["outcome"]) {
	if (
		outcome.kind === "effect" ||
		(outcome.kind === "value" && typeof outcome.value !== "string")
	) {
		try {
			const saved = JSON.parse(text);
			return (
				JSON.stringify(saved) === text &&
				isDeepStrictEqual(
					saved,
					outcome.kind === "effect" ? outcome.receipt : outcome.value,
				)
			);
		} catch {
			return false;
		}
	}
	return text === content(outcome);
}

const sequence = z.int().nonnegative();
const entry = z.strictObject({
	seq: sequence,
	type: z.string(),
	time: z.int().optional(),
	ignorable: z.literal(true).optional(),
	data: z.custom<Record<string, Json>>(
		(data) => !!data && typeof data === "object" && !Array.isArray(data),
	),
	surfaceOp: z
		.union([
			z.literal("append"),
			z.strictObject({
				op: z.literal("replace"),
				startSeq: sequence,
				endSeq: sequence,
			}),
		])
		.optional(),
	sourceEventSeqs: z.array(sequence).optional(),
});
type Entry = z.infer<typeof entry>;
const checkpoint = z.object({
	engine: z.enum(["theseus", "dsh"]),
	version: z.literal(1),
	runId: z.string(),
	sessionId: z.uuid(),
	resultKinds: z.array(z.enum(["text", "value", "effect", "denied", "failed"])),
	events: z.array(entry),
});
const identity = z.object({
	id: z.string().min(1),
	source: z.object({ kind: z.string().min(1) }),
});
const messageTypes = new Set([
	"system/message",
	"developer/message",
	"user/message",
	"assistant/message",
	"tool/result",
]);

function validateEntry(event: Entry) {
	const { type, data, surfaceOp, sourceEventSeqs } = event;
	if (messageTypes.has(type)) {
		ensure(
			surfaceOp === "append" ||
				(type === "user/message" && surfaceOp?.op === "replace"),
			"Invalid checkpoint message",
		);
		if (event.time !== undefined) {
			const message = type === "user/message" ? data : data.message;
			ensure(
				identity.safeParse(message).success,
				"Invalid saved message identity",
			);
		}
	} else ensure(surfaceOp === undefined, "Invalid checkpoint event");
	if (sourceEventSeqs) {
		ensure(
			(type === "tool/result" || typeof surfaceOp === "object") &&
				new Set(sourceEventSeqs).size === sourceEventSeqs.length &&
				sourceEventSeqs.every((seq) => seq < event.seq),
			"Invalid saved event references",
		);
	}
}
const text = z.object({ type: z.literal("text"), text: z.string() });
const texts = z.array(text);
const system = z.object({ role: z.literal("system"), content: texts });
const call = z.object({
	type: z.literal("tool-call"),
	id: z.string(),
	name: z.string(),
	arguments: z.string(),
});
const assistant = z.object({
	role: z.literal("assistant"),
	content: z.array(
		z.union([
			text,
			z.object({ type: z.literal("reasoning"), text: z.string() }),
			call,
		]),
	),
});
const toolReply = z.object({
	role: z.literal("tool"),
	toolCallId: z.string(),
	isError: z.boolean(),
	content: z.tuple([text]),
});
const header = z.object({
	system: z.never().optional(),
	config: z.object({ maxTokens: z.int().positive() }),
	tools: z
		.array(
			z.object({
				name: z.string(),
				description: z.string(),
				parameters: z.record(z.string(), z.json()),
			}),
		)
		.optional(),
});
const changes = z.object({
	role: z.literal("developer"),
	content: z.array(
		z.object({
			type: z.enum(["tool-removal", "tool-addition"]),
			toolName: z.string(),
		}),
	),
});

type Node = {
	seq: number;
	cost: number;
	message?: ModelMessage;
	original?: Node[];
	restored?: ModelMessage[];
};
type History = {
	sessionId: string;
	events: Entry[];
	nodes: Node[];
	last?: z.infer<typeof header>;
	batch: number;
};
type RecordedCall = {
	turn: number;
	step: number;
	callId: string;
	name: string;
	arguments: string;
};
type Pending = { seq: number; data: RecordedCall };

function readAssistant(raw: Json) {
	const parsed = assistant.safeParse(raw);
	ensure(parsed.success, "Invalid assistant message or role");
	const parts: string[] = [];
	const reasoning: string[] = [];
	const calls: ToolCall[] = [];
	let cost = framing;
	for (const block of parsed.data.content) {
		cost += framing;
		if (block.type === "tool-call") {
			cost += density(block.name) + density(block.arguments);
			calls.push(asCall(block.id, block.name, block.arguments));
		} else {
			cost += density(block.text);
			if (block.type === "reasoning") reasoning.push(block.text);
			else parts.push(block.text);
		}
	}
	ensure(calls.length, "Missing saved calls");
	const message: ModelMessage = {
		role: "assistant",
		content: parts.join("\n"),
		calls,
		...(reasoning.length ? { reasoning: reasoning.join("\n") } : {}),
	};
	return { message, calls, cost };
}

export function checkedCall({ id, name, arguments: input }: ToolCall) {
	const call = asCall(id, name, JSON.stringify(input));
	ensure(isDeepStrictEqual(call.arguments, input), "Invalid tool arguments");
	return call;
}

function record(call: ToolCall, turn: number): RecordedCall {
	return {
		turn,
		step: 1,
		callId: call.id,
		name: call.name,
		arguments: JSON.stringify(call.arguments),
	};
}

function isError({ outcome }: ToolResult) {
	return outcome.kind === "denied" || outcome.kind === "failed";
}

function readResult(
	event: Entry,
	request: Pending,
	result: ToolResult,
	kind: string,
) {
	const { data, sourceEventSeqs } = event;
	const parsed = toolReply.safeParse(data.message);
	ensure(parsed.success, "Mismatched saved result or role");
	const message = parsed.data;
	const value = message.content[0].text;
	ensure(
		isDeepStrictEqual(sourceEventSeqs, [request.seq]) &&
			data.turn === request.data.turn &&
			data.step === request.data.step &&
			kind === outcomeKind(result) &&
			message.toolCallId === request.data.callId &&
			matchesContent(value, result.outcome) &&
			message.isError === isError(result) &&
			(!("error" in data) || message.isError),
		"Mismatched saved result",
	);
	return resultNode(event.seq, message.toolCallId, value);
}

function resultNode(seq: number, callId: string, value: string): Node {
	return {
		seq,
		cost: tokens(value),
		message: { role: "tool", content: value, callId },
	};
}

function userNode(seq: number, parts: string[]): Node {
	return {
		seq,
		cost:
			framing + parts.reduce((sum, item) => sum + framing + density(item), 0),
		message: { role: "user", content: parts.join("\n") },
	};
}

function readUser(history: History, event: Entry, input: string) {
	const { data, seq, surfaceOp } = event;
	const blocks = texts.safeParse(data.content);
	ensure(
		data.role === "user" && blocks.success,
		"Invalid user message or role",
	);
	const parts = blocks.data.map((block) => block.text);
	const node = userNode(seq, parts);
	const { nodes } = history;
	if (surfaceOp === "append") {
		ensure(
			parts.length === 1 && parts[0] === (history.batch ? continuation : input),
			"Mismatched saved input",
		);
		nodes.push(node);
		return false;
	}
	const end = nodes.findIndex((node) => node.seq === surfaceOp?.endSeq);
	const selected = nodes.slice(0, end + 1).map((n) => n.seq);
	const sources = event.sourceEventSeqs;
	if (event.time !== undefined) {
		const prior = history.events[seq - 1];
		ensure(
			history.events[seq - 2]?.type === "compaction/start" &&
				prior?.type === "compaction/summary" &&
				isDeepStrictEqual(prior.data.shadowedSeqs, selected) &&
				isDeepStrictEqual(prior.data.summary, [blocks.data[1]]),
			"Invalid saved summary",
		);
		selected.unshift(seq - 2, seq - 1);
	}
	ensure(
		surfaceOp?.op === "replace" &&
			nodes[0]?.seq === surfaceOp.startSeq &&
			end >= 0 &&
			end + 1 < nodes.length &&
			nodes[end + 1].message?.role !== "tool" &&
			parts.length === 3 &&
			parts[0] === preamble &&
			parts[1].trim() &&
			parts[2] === closing &&
			isDeepStrictEqual(sources, selected),
		"Invalid summary replacement",
	);
	node.original = nodes.splice(0, end + 1, node);
	return true;
}

export function restore(
	turn: Turn,
	value: Json | undefined,
	waiting: ToolCall[] = [],
): { history: History; pending: Pending[] } {
	if (value === undefined) {
		ensure(
			!turn.results.length && !waiting.length,
			"Missing engine checkpoint",
		);
		return {
			history: { sessionId: randomUUID(), events: [], nodes: [], batch: 0 },
			pending: [],
		};
	}
	const parsed = checkpoint.safeParse(value);
	ensure(
		parsed.success && parsed.data.runId === turn.runId,
		"Invalid engine checkpoint",
	);
	const { events, resultKinds, sessionId } = parsed.data;
	const history: History = { events, nodes: [], sessionId, batch: 0 };
	const pending: Pending[] = [];
	let expected: RecordedCall[] = [];
	let accepted = 0;
	let phase: "user" | "header" | "assistant" | "calls" | "results" = "user";
	const invalid = "Invalid checkpoint sequence";
	for (const [i, event] of events.entries()) {
		const { type, data, seq } = event;
		ensure(seq === i, invalid);
		validateEntry(event);
		switch (type) {
			case "system/message": {
				const prompt = system.safeParse(data.message);
				ensure(
					phase === "user" &&
						!history.batch &&
						prompt.success &&
						prompt.data.content.map((b) => b.text).join("\n") ===
							turn.instructions,
					"Mismatched saved instructions",
				);
				break;
			}
			case "user/message":
				ensure(phase === "user", invalid);
				if (!readUser(history, event, turn.input)) phase = "header";
				break;
			case "request/header": {
				const parsed = header.safeParse(data.header);
				ensure(
					phase === "header" && parsed.success,
					"Invalid checkpoint header",
				);
				history.last = parsed.data;
				phase = "assistant";
				break;
			}
			case "developer/message": {
				const parsed = changes.safeParse(data.message);
				ensure(phase === "assistant" && parsed.success, "Invalid tool changes");
				history.nodes.push(changeNode(seq, parsed.data.content));
				break;
			}
			case "assistant/message": {
				ensure(
					phase === "assistant" &&
						data.turn === history.batch + 1 &&
						data.step === 1,
					invalid,
				);
				history.batch++;
				const { message, calls, cost } = readAssistant(data.message);
				history.nodes.push({ seq, message, cost });
				expected = calls.map((c) => record(c, history.batch));
				phase = "calls";
				break;
			}
			case "tool/call": {
				const request = expected[pending.length];
				ensure(phase === "calls" && request, invalid);
				const index = accepted + pending.length;
				const actual = asCall(request.callId, request.name, data.arguments);
				ensure(
					isDeepStrictEqual(request, data) &&
						isDeepStrictEqual(
							actual,
							turn.results[index]?.call ?? waiting[index - turn.results.length],
						),
					"Mismatched saved call",
				);
				pending.push({ seq, data: request });
				if (pending.length === expected.length) phase = "results";
				break;
			}
			case "tool/result": {
				const request = pending.shift();
				const result = turn.results[accepted];
				ensure(phase === "results" && request && result, invalid);
				history.nodes.push(
					readResult(event, request, result, resultKinds[accepted++]),
				);
				if (!pending.length) phase = "user";
				break;
			}
			case "agent/inbox/spliced":
			case "session/end-seed":
			case "turn/start":
			case "turn/end":
			case "step/start":
			case "step/end":
			case "request/context":
			case "compaction/start":
			case "compaction/summary":
			case "compaction/end":
				break;
			default:
				throw new Error("Invalid engine checkpoint");
		}
	}
	ensure(
		phase === "results" &&
			pending.length === expected.length &&
			pending[0].seq === events.length - pending.length &&
			(!waiting.length || pending.length === waiting.length) &&
			resultKinds.length === accepted &&
			accepted + pending.length === turn.results.length + waiting.length,
		invalid,
	);
	return { history, pending };
}

function append(
	history: History,
	type: string,
	data: Entry["data"],
	fields: Partial<Pick<Entry, "surfaceOp" | "sourceEventSeqs">> = {},
) {
	const seq = history.events.length;
	history.events.push({ type, seq, data, ...fields });
	return seq;
}

export function appendResults(
	history: History,
	pending: Pending[],
	results: ToolResult[],
) {
	for (const [i, request] of pending.entries()) {
		const { turn, step, callId } = request.data;
		const result = results[results.length - pending.length + i];
		const value = content(result.outcome);
		const message = {
			role: "tool",
			toolCallId: callId,
			content: [{ type: "text", text: value }],
			isError: isError(result),
		};
		const seq = append(
			history,
			"tool/result",
			{ turn, step, message },
			{ surfaceOp: "append", sourceEventSeqs: [request.seq] },
		);
		history.nodes.push(resultNode(seq, callId, value));
	}
}

function changeNode(
	seq: number,
	blocks: z.infer<typeof changes>["content"],
): Node {
	return {
		seq,
		cost: framing + blocks.reduce((sum, block) => sum + structure(block), 0),
	};
}

function definitions(tools: Tool[]) {
	return tools.map(({ name, description, schema }) => ({
		name,
		description,
		parameters: schema,
	}));
}

export function begin(history: History, turn: Turn, outputTokens: number) {
	const value = history.batch ? continuation : turn.input;
	const seq = append(
		history,
		"user/message",
		{ role: "user", content: [{ type: "text", text: value }] },
		{ surfaceOp: "append" },
	);
	history.nodes.push(userNode(seq, [value]));
	const tools = definitions(turn.tools);
	append(history, "request/header", {
		header: { config: { maxTokens: outputTokens }, tools },
	});
	if (!history.last) return;
	const old = new Set(history.last.tools?.map((t) => t.name));
	const current = new Set(tools.map((t) => t.name));
	const content: z.infer<typeof changes>["content"] = [];
	for (const toolName of old)
		if (!current.has(toolName))
			content.push({ type: "tool-removal", toolName });
	for (const toolName of current)
		if (!old.has(toolName)) content.push({ type: "tool-addition", toolName });
	if (content.length) {
		const seq = append(
			history,
			"developer/message",
			{ message: { role: "developer", content } },
			{ surfaceOp: "append" },
		);
		history.nodes.push(changeNode(seq, content));
	}
}

export function handoff(
	history: History,
	turn: Turn,
	calls: ToolCall[],
	text?: string,
	reasoning?: string,
): Json {
	const batch = history.batch + 1;
	const requests = calls.map((c) => record(c, batch));
	const content: Json[] = [];
	if (reasoning) content.push({ type: "reasoning", text: reasoning });
	if (text) content.push({ type: "text", text });
	for (const { callId, name, arguments: args } of requests)
		content.push({ type: "tool-call", id: callId, name, arguments: args });
	append(
		history,
		"assistant/message",
		{ turn: batch, step: 1, message: { role: "assistant", content } },
		{ surfaceOp: "append" },
	);
	for (const request of requests) append(history, "tool/call", request);
	return {
		engine: "theseus",
		version: 1,
		runId: turn.runId,
		sessionId: history.sessionId,
		resultKinds: turn.results.map(outcomeKind),
		events: history.events,
	};
}

function visible(node: Node) {
	return node.restored ?? (node.message ? [node.message] : []);
}

export function summaryInputs(
	history: History,
	changes: ReadonlyMap<string, number>,
) {
	const edits = history.events.filter((event) => event.type === "tool/result");
	function project(node: Node): string[] {
		if (!node.original)
			return node.message?.callId ? [node.message.callId] : [];
		const ids = node.original.flatMap(project);
		if (
			ids.some((id) => {
				const change = changes.get(id);
				return change !== undefined && edits[change]?.seq > node.seq;
			})
		) {
			node.restored = node.original.flatMap(visible);
			node.cost = node.original.reduce((sum, prior) => sum + prior.cost, 0);
		}
		return ids;
	}
	return history.nodes.flatMap((node) => (node.original ? project(node) : []));
}

export function messages(history: History, turn: Turn, end?: number) {
	const messages: ModelMessage[] = turn.instructions
		? [{ role: "system", content: turn.instructions }]
		: [];
	for (const node of history.nodes.slice(0, end))
		messages.push(...visible(node));
	if (
		end === undefined &&
		!messages.some((m) => m.role === "user" && m.content === turn.input)
	) {
		messages.splice(-1, 0, { role: "user", content: turn.input });
	}
	return structuredClone(messages);
}

export function planSummary(
	history: History,
	turn: Turn,
	contextTokens: number,
	outputTokens: number,
	context?: Pick<ModelContext, "history" | "preferences" | "temporary">,
) {
	const { last, nodes } = history;
	if (!last) return;
	const reserved = last.config.maxTokens;
	const threshold = pressure(contextTokens, outputTokens, reserved);
	const retain = Math.floor((contextTokens - reserved) * 0.16);
	const tools = last.tools ?? [];
	const { stable, transient } = preferenceMessages(context ?? {});
	const overhead =
		(turn.instructions ? framing + density(turn.instructions) : 0) +
		size(context?.history ?? []) +
		size(stable) +
		size(transient) +
		(tools.length ? structure(tools) : 0);
	const total = nodes.reduce((sum, n) => sum + n.cost, 0);
	if (total + overhead < threshold || retain >= threshold) return;
	let end = nodes.length;
	let kept = 0;
	do {
		kept += nodes[--end].cost;
	} while (end > 0 && (kept < retain || nodes[end].message?.role === "tool"));
	if (!end) return;
	return {
		tools: tools.map(({ name, description, parameters }) => ({
			name,
			description,
			schema: parameters,
		})),
		messages: messages(history, turn, end),
		replace(summary: string) {
			const parts = [preamble, summary, closing];
			const node = userNode(history.events.length, parts);
			if (node.cost >= total - kept) return false;
			append(
				history,
				"user/message",
				{
					role: "user",
					content: parts.map((text) => ({ type: "text", text })),
				},
				{
					surfaceOp: {
						op: "replace",
						startSeq: nodes[0].seq,
						endSeq: nodes[end - 1].seq,
					},
					sourceEventSeqs: nodes.slice(0, end).map((n) => n.seq),
				},
			);
			nodes.splice(0, end, node);
			return true;
		},
	};
}
