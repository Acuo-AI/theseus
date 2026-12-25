import { Context } from "@deepseek-ai/cordis";
import Agents, { type AgentHandle } from "@deepseek-ai/dsh-agent";
import AgentLoop from "@deepseek-ai/dsh-agent-loop";
import BasicCompaction from "@deepseek-ai/dsh-compaction-basic";
import LlmRuntime, {
	type GenerateOptions,
	LlmAdapter,
	type RequestMessage,
	type StreamChunk,
	type ContentBlock,
	ToolCallId,
	createToolResultMessage,
	createUserMessage,
} from "@deepseek-ai/dsh-llm";
import SessionStore, {
	adoptSessionEvent,
	interruptedTurnClosers,
	SessionId,
	type SessionEvent,
} from "@deepseek-ai/dsh-session";
import SessionProjections from "@deepseek-ai/dsh-session-projection";
import SystemPrompt, { TOOL_ORDER_REST } from "@deepseek-ai/dsh-system-prompt";
import TokenMeter from "@deepseek-ai/dsh-token-meter";
import Tools from "@deepseek-ai/dsh-tools";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { protocolVersion } from "./index.ts";
import type {
	Engine,
	EngineSession,
	Json,
	Model,
	ModelMessage,
	ModelReply,
	Proposal,
	RunState,
	ToolCall,
	ToolResult,
	Turn,
} from "./index.js";

export type EngineOptions = { contextTokens: number; outputTokens: number };
const continuation =
	"Continue the assignment using the saved tool results. Do not repeat completed actions.";

function ensure(value: unknown, message: string): asserts value {
	if (!value) throw new Error(message);
}

function asCall(id: string, name: string, args: string): ToolCall {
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

function describe(message: RequestMessage): ModelMessage {
	const text: string[] = [];
	const reasoning: string[] = [];
	const calls: ToolCall[] = [];
	for (const block of message.content) {
		switch (block.type) {
			case "text":
				ensure(typeof block.text === "string", "Invalid message text");
				text.push(block.text);
				break;
			case "reasoning":
				ensure(typeof block.text === "string", "Invalid reasoning text");
				reasoning.push(block.text);
				break;
			case "tool-call":
				ensure(message.role === "assistant", "Unexpected tool call");
				calls.push(asCall(block.id, block.name, block.arguments));
				break;
			case "tool-addition":
				text.push(`Tool now available: ${block.toolName}`);
				break;
			case "tool-removal":
				text.push(`Tool no longer available: ${block.toolName}`);
				break;
			default:
				throw new Error("Unsupported message content");
		}
	}
	return {
		role: message.role === "developer" ? "user" : message.role,
		content: text.join("\n"),
		...(calls.length ? { calls } : {}),
		...(reasoning.length ? { reasoning: reasoning.join("\n") } : {}),
		...(message.role === "tool" ? { callId: message.toolCallId } : {}),
	};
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

const checkpoint = z.object({
	engine: z.enum(["theseus", "dsh"]),
	version: z.literal(1),
	runId: z.string(),
	sessionId: z.uuid(),
	resultKinds: z.array(z.enum(["text", "value", "effect", "denied", "failed"])),
	events: z.array(
		z.custom<SessionEvent>(
			(e) => !!e && typeof e === "object" && "data" in e && "type" in e,
		),
	),
});

type CallEvent = SessionEvent<"tool/call">;
function restore(
	turn: Turn,
	value: Json | undefined,
	waiting: ToolCall[] = [],
) {
	if (value === undefined) {
		ensure(
			!turn.results.length && !waiting.length,
			"Missing engine checkpoint",
		);
		return { sessionId: SessionId(randomUUID()), events: [], pending: [] };
	}
	const parsed = checkpoint.safeParse(value);
	ensure(
		parsed.success && parsed.data.runId === turn.runId,
		"Invalid engine checkpoint",
	);
	const { sessionId, events, resultKinds } = parsed.data;
	for (const event of events) adoptSessionEvent(event);
	const calls = events.filter((e): e is CallEvent => e.type === "tool/call");
	const returned = events.filter((e) => e.type === "tool/result");
	const pending = calls.slice(returned.length);
	const requested = events
		.filter((e) => e.type === "assistant/message")
		.flatMap(({ data }) =>
			data.message.content
				.filter((block) => block.type === "tool-call")
				.map((call) => ({
					callId: call.id,
					name: call.name,
					arguments: call.arguments,
					turn: data.turn,
					step: data.step,
				})),
		);
	ensure(
		pending.length &&
			(!waiting.length || pending.length === waiting.length) &&
			requested.length === calls.length &&
			resultKinds.length === returned.length &&
			calls.length === turn.results.length + waiting.length &&
			events.every((e, i) => e.seq === i),
		"Invalid checkpoint sequence",
	);
	for (const [i, event] of calls.entries()) {
		const { callId, name, arguments: args, turn: turnIndex, step } = event.data;
		const result = turn.results[i];
		const call = asCall(callId, name, args);
		ensure(
			Number.isSafeInteger(turnIndex) &&
				Number.isSafeInteger(step) &&
				isDeepStrictEqual(requested[i], event.data) &&
				isDeepStrictEqual(
					call,
					result ? result.call : waiting[i - turn.results.length],
				),
			"Mismatched saved call",
		);
		const saved = returned[i];
		if (saved) {
			const { message } = saved.data;
			const [reply] = message.content;
			ensure(
				isDeepStrictEqual(saved.sourceEventSeqs, [event.seq]) &&
					saved.data.turn === turnIndex &&
					saved.data.step === step &&
					resultKinds[i] === outcomeKind(result) &&
					message.toolCallId === callId &&
					message.content.length === 1 &&
					reply.type === "text" &&
					typeof reply.text === "string" &&
					matchesContent(reply.text, result.outcome) &&
					message.isError ===
						(result.outcome.kind === "denied" ||
							result.outcome.kind === "failed"),
				"Mismatched saved result",
			);
		} else
			ensure(
				event.seq === events.length - calls.length + i,
				"Invalid pending batch",
			);
	}
	return { sessionId: SessionId(sessionId), events, pending };
}

type Input = {
	turn: Turn;
	model: Model;
	budget: EngineOptions;
	signal: AbortSignal;
	progress: (text: string) => Promise<void>;
};

function blocks(reply: ModelReply): ContentBlock[] {
	const output: ContentBlock[] = [];
	ensure(
		(reply.text === undefined || typeof reply.text === "string") &&
			(reply.reasoning === undefined || typeof reply.reasoning === "string") &&
			(reply.kind === "calls" || !("calls" in reply)),
		"Invalid model response",
	);
	if (reply.reasoning)
		output.push({ type: "reasoning", text: reply.reasoning });
	if (reply.text) output.push({ type: "text", text: reply.text });
	if (reply.kind === "calls") {
		ensure(
			Array.isArray(reply.calls) && reply.calls.length,
			"Missing tool calls",
		);
		const ids = new Set<string>();
		for (const { id, name, arguments: args } of reply.calls) {
			ensure(
				typeof id === "string" &&
					id.trim() &&
					!ids.has(id) &&
					typeof name === "string" &&
					name.trim(),
				"Invalid tool identity",
			);
			ids.add(id);
			const raw = JSON.stringify(args);
			ensure(
				isDeepStrictEqual(asCall(id, name, raw).arguments, args),
				"Invalid tool arguments",
			);
			output.push({
				type: "tool-call",
				id: ToolCallId(id),
				name,
				arguments: raw,
			});
		}
	}
	return output;
}

async function summaryText(
	replies: AsyncIterable<ModelReply>,
	signal: AbortSignal,
) {
	let text: string | undefined;
	for await (const reply of replies) {
		signal.throwIfAborted();
		ensure(
			!reply.truncated && !("calls" in reply) && text === undefined,
			"Incomplete summary",
		);
		if (reply.kind === "progress") continue;
		ensure(
			reply.kind === "candidate" &&
				typeof reply.text === "string" &&
				reply.text.trim(),
			"Missing summary",
		);
		text = reply.text;
	}
	signal.throwIfAborted();
	ensure(text !== undefined, "Missing summary");
	return text;
}

class CallerModel extends LlmAdapter {
	private readonly input: Input;
	constructor(input: Input) {
		super();
		this.input = input;
	}
	async resolveModel(provider: string, model: string) {
		const { contextTokens, outputTokens } = this.input.budget;
		return {
			provider,
			id: model,
			name: model,
			inputModalities: ["text" as const],
			context: { contextWindow: contextTokens },
			defaultMaxTokens: outputTokens,
		};
	}
	async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
		const { turn, budget, model, progress } = this.input;
		const signal = options.signal
			? AbortSignal.any([this.input.signal, options.signal])
			: this.input.signal;
		signal.throwIfAborted();
		const messages = options.messages.map(describe);
		if (options.system)
			messages.unshift({ role: "system", content: options.system });
		const active = new Set(messages.map((m) => m.callId));
		const tools = (options.tools ?? []).map(
			({ name, description, parameters }) => ({
				name,
				description,
				schema: parameters as ToolCall["arguments"],
			}),
		);
		const request = structuredClone({
			...turn,
			tools,
			results: turn.results.filter((r) => active.has(r.call.id)),
		});
		const compact = options.purpose === "compaction";
		if (
			!compact &&
			!messages.some(
				({ role, content }) => role === "user" && content === turn.input,
			)
		) {
			messages.splice(-1, 0, { role: "user", content: turn.input });
		}
		const replies = model(request, signal, {
			...budget,
			messages,
			purpose: compact ? "compaction" : "conversation",
			toolChoice: compact ? "none" : "auto",
		});
		const responses: AsyncIterable<ModelReply> | ModelReply[] = compact
			? [
					{
						kind: "candidate",
						text: await summaryText(replies, signal),
					},
				]
			: replies;
		for await (const reply of responses) {
			signal.throwIfAborted();
			if (reply.truncated) {
				yield { type: "finish", reason: { kind: "max-tokens" } };
				return;
			}
			if (reply.kind === "progress") {
				await progress(reply.text);
				continue;
			}
			ensure(
				reply.kind === "calls" || reply.kind === "candidate",
				"Invalid model response",
			);
			for (const [index, block] of blocks(reply).entries()) {
				yield { type: "block-start", index, blockType: block.type };
				yield { type: "block-end", index, block };
			}
			yield {
				type: "finish",
				reason: { kind: reply.kind === "calls" ? "tool-calls" : "stop" },
			};
			return;
		}
		throw new Error("Missing model response");
	}
}
function appendResults(handle: AgentHandle, turn: Turn, pending: CallEvent[]) {
	const { session } = handle.agent;
	const results = turn.results.slice(-pending.length);
	for (const [i, { data, seq }] of pending.entries()) {
		const { outcome } = results[i];
		const message = createToolResultMessage({
			callId: data.callId,
			content: [{ type: "text", text: content(outcome) }],
			isError: outcome.kind === "denied" || outcome.kind === "failed",
		});
		session.append(
			"tool/result",
			{ turn: data.turn, step: data.step, message },
			{ surfaceOp: "append", sourceEventSeqs: [seq] },
		);
	}
	for (const closer of interruptedTurnClosers(session.snapshotEvents())) {
		ensure(closer.type !== "tool/result", "Incomplete tool results");
		session.append(closer.type, closer.data);
	}
}

async function advance(
	input: Input,
	storage: EngineSession,
): Promise<Proposal> {
	const { signal, turn, budget } = input;
	const { sessionId, events, pending } = restore(turn, storage.checkpoint);
	const ctx = new Context();
	const boundary = Promise.withResolvers<ToolCall[]>();
	let handle: AgentHandle | undefined;
	let end: string | undefined;
	let failed = false;
	const abort = () => handle?.agent.cancel({ kind: "parent" });
	try {
		signal.throwIfAborted();
		await ctx.plugin(SessionProjections);
		await ctx.plugin(SessionStore);
		await ctx.plugin(LlmRuntime);
		await ctx.plugin(SystemPrompt, {
			includeHarnessIdentity: false,
			includeRuntimeContext: false,
			personaPrefix: "",
			toolOrder: [...turn.tools.map((t) => t.name), TOOL_ORDER_REST],
		});
		await ctx.plugin(Tools);
		await ctx.plugin(Agents);
		await ctx.plugin(TokenMeter);
		ctx.llm.registerAdapter(["caller"], new CallerModel(input));
		ctx.on("session/event", (session, event) => {
			if (session.id === sessionId && event.type === "turn/end")
				end = event.data.reason.kind;
		});
		ctx.on("agent/error", () => {
			failed = true;
		});
		ctx.tools.setExecutor({
			describe(definitions) {
				return {
					schemas: definitions.map(({ name, description, parameters }) => ({
						name,
						description,
						parameters,
					})),
				};
			},
			async execute({ agent, log, calls, signal: step }) {
				ensure(agent && log && calls.length, "Invalid tool batch");
				signal.throwIfAborted();
				step.throwIfAborted();
				const batch = calls.map((call) => {
					agent.session.append("tool/call", {
						...log,
						callId: call.id,
						name: call.name,
						arguments: call.arguments,
					});
					return asCall(call.id, call.name, call.arguments);
				});
				storage.save(
					JSON.parse(
						JSON.stringify({
							engine: "theseus",
							version: 1,
							runId: turn.runId,
							sessionId,
							resultKinds: turn.results.map(outcomeKind),
							events: agent.session.snapshotEvents(),
						}),
					),
				);
				boundary.resolve(batch);
				return new Promise<never>((_, reject) =>
					step.addEventListener("abort", () => reject(step.reason), {
						once: true,
					}),
				);
			},
		});
		await ctx.plugin(BasicCompaction, {
			auto: true,
			maxTokens: budget.outputTokens,
			headroomTokens: Math.min(
				65536,
				Math.floor((budget.contextTokens - budget.outputTokens) / 4),
			),
		});
		await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 });
		handle = await ctx.agents.create({
			sessionId,
			...(events.length ? { seed: events } : {}),
			agentOptions: {
				provider: "caller",
				model: "selected",
				maxTokens: budget.outputTokens,
			},
			setup(owner) {
				owner.systemPrompt.section({
					name: "instructions",
					order: 0,
					text: turn.instructions,
					interpolate: false,
					complete: true,
				});
				for (const { name, description, schema } of turn.tools)
					owner.tools.register({
						name,
						description,
						parameters: schema,
						output: {
							schema: {},
							render: (_args, value) => [
								{ type: "text", text: JSON.stringify(value) },
							],
						},
						async execute() {
							throw new Error("Tool execution belongs to the caller");
						},
					});
			},
		});
		const { agent } = handle;
		signal.addEventListener("abort", abort, { once: true });
		signal.throwIfAborted();
		if (pending.length) appendResults(handle, turn, pending);
		agent.followup(
			createUserMessage({
				source: { kind: "user" },
				content: [
					{ type: "text", text: events.length ? continuation : turn.input },
				],
			}),
		);
		const calls = await Promise.race([
			boundary.promise,
			agent.whenIdle().then(() => undefined),
		]);
		signal.throwIfAborted();
		const message = agent.session
			.deriveMessages()
			.findLast((m) => m.role === "assistant");
		if (calls) {
			if (message) {
				const text = describe(message).content;
				if (text) await input.progress(text);
			}
			return { kind: "calls", calls };
		}
		ensure(end !== "max-tokens", "Model response cut short");
		ensure(!failed && end === "completed" && message, "Model turn failed");
		const { content: text, calls: unresolved } = describe(message);
		ensure(text.trim() && !unresolved, "Incomplete model response");
		return { kind: "candidate", text };
	} finally {
		signal.removeEventListener("abort", abort);
		if (handle) {
			handle.agent.cancel({ kind: "disposed" });
			await handle.agent.whenIdle();
			await handle.dispose();
		}
		await ctx.fiber.dispose();
	}
}

export function createEngine({
	contextTokens,
	outputTokens,
}: EngineOptions): Engine {
	ensure(
		Number.isSafeInteger(contextTokens) &&
			Number.isSafeInteger(outputTokens) &&
			outputTokens > 0 &&
			contextTokens > outputTokens,
		"Provide a context window larger than the positive output budget",
	);
	const budget = { contextTokens, outputTokens };
	const engine: Engine = async function* (turn, model, signal, session) {
		ensure(session, "Run this engine through the harness");
		const stop = new AbortController();
		const active = AbortSignal.any([signal, stop.signal]);
		const stream = new TransformStream<Proposal, Proposal>();
		const writer = stream.writable.getWriter();
		const progress = (text: string) => writer.write({ kind: "progress", text });
		const producer = advance(
			{ turn, model, budget, signal: active, progress },
			session,
		)
			.then(async (result) => {
				await writer.write(result);
				await writer.close();
			})
			.catch((error) => writer.abort(error));
		try {
			yield* stream.readable;
		} finally {
			stop.abort();
			await producer;
		}
	};
	engine.validate = (saved: RunState) => {
		restore(saved, saved.checkpoint, saved.pending);
	};
	engine.compaction = (model) => ({
		...budget,
		async summarize(messages, signal) {
			signal.throwIfAborted();
			const turn: Turn = {
				version: protocolVersion,
				runId: randomUUID(),
				input: messages.at(-1)?.content ?? "",
				instructions: "",
				tools: [],
				results: [],
			};
			const replies = model(turn, signal, {
				...budget,
				messages: structuredClone(messages),
				purpose: "compaction",
				toolChoice: "none",
			});
			return summaryText(replies, signal);
		},
	});
	return engine;
}
