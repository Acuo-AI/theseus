import { z } from "zod";
import type {
	Model,
	ModelContext,
	ModelMessage,
	ModelReply,
	ToolCall,
	Turn,
} from "./index.js";

const errors = {
	setup: "Check the model name, API base URL and token budgets in /model.",
	credentials:
		"Check the model's API key environment variable and account access.",
	model: "The model wasn't found. Check the model ID and endpoint in /model.",
	tools:
		"The model couldn't use the available tools. Check its tool support or choose another model.",
	arguments:
		"The model returned invalid tool arguments. Check the request before retrying.",
	unreachable:
		"Couldn't reach the model. Check the server and API base URL in /model.",
	interrupted:
		"The model connection ended before the reply finished. Check the connection and retry.",
	truncated:
		"The reply reached its token limit. Increase the output budget or ask for a shorter answer.",
	context:
		"The request exceeds the context window. Shorten it or choose a larger window.",
	invalid:
		"The model sent an invalid reply. Check that the endpoint supports Chat Completions.",
	rejected:
		"The model rejected the request. Check the model and its supported settings.",
	limited:
		"The service reached a usage limit. Check your quota or try again later.",
	private:
		"The reply contained the connection's credential. Check the endpoint and replace the key.",
	storage:
		"Couldn't use the saved connections. Check the model settings file and its permissions.",
	missing: "Select a saved model or add a connection with /model.",
	usage:
		"Use /model NAME or /model add NAME local|openai MODEL [--url URL] [--key-env VARIABLE] [--context N] [--output N].",
};

export class ConnectionError extends Error {
	readonly code: keyof typeof errors;
	constructor(code: keyof typeof errors) {
		super(errors[code]);
		this.code = code;
	}
}

export const openAIUrl = "https://api.openai.com/v1";

const word = z.string().regex(/^[^\s\p{Cc}]+$/u);
const profile = z.strictObject({
	name: word,
	model: word,
	provider: z.enum(["local", "openai"]),
	url: word,
	keyEnv: z
		.string()
		.regex(/^[A-Za-z_][A-Za-z_0-9]*$/)
		.optional(),
	contextTokens: z.int().positive(),
	outputTokens: z.int().positive(),
});
export type Connection = z.infer<typeof profile>;

export function connection(value: unknown): Connection {
	const parsed = profile.safeParse(value);
	if (!parsed.success) throw new ConnectionError("setup");
	const config = parsed.data;
	if (!URL.canParse(config.url) || config.contextTokens <= config.outputTokens)
		throw new ConnectionError("setup");
	const url = new URL(config.url);
	if (
		!["https:", "http:"].includes(url.protocol) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		(config.provider === "openai" &&
			(!config.keyEnv ||
				(url.protocol !== "https:" &&
					!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))))
	)
		throw new ConnectionError("setup");
	config.url = url.href.replace(/\/+$/, "");
	return config;
}

function credential(config: Connection, env: NodeJS.ProcessEnv) {
	if (!config.keyEnv) return;
	const key = env[config.keyEnv];
	if (
		!Object.hasOwn(env, config.keyEnv) ||
		typeof key !== "string" ||
		!/^[\x21-\x7e]+$/.test(key)
	)
		throw new ConnectionError("credentials");
	return key;
}

const failure = z.object({
	code: z.string().nullish(),
	param: z.string().nullish(),
	message: z.string().nullish(),
});

function rejection(value: unknown, status = 400) {
	const problem = failure.safeParse(value).data;
	const { code, param } = problem ?? {};
	const message = typeof value === "string" ? value : (problem?.message ?? "");
	if (status === 401 || status === 403 || code === "invalid_api_key")
		return new ConnectionError("credentials");
	if (
		status === 404 ||
		code === "model_not_found" ||
		param === "model" ||
		/unknown model|model [^\n]*(not found|does not exist)/i.test(message)
	)
		return new ConnectionError("model");
	if (status === 429) return new ConnectionError("limited");
	if (
		code === "context_length_exceeded" ||
		/exceed(?:ed|s)? [^\n]*context (?:window|length)/i.test(message)
	)
		return new ConnectionError("context");
	if (
		param?.startsWith("tool") ||
		/(?:does not|doesn't|cannot) support (?:tools?|function calling)/i.test(
			message,
		) ||
		/tool|function.call/i.test(code ?? "") ||
		/(tools?|function calling) (?:are |is )?(?:unsupported|not supported)/i.test(
			message ?? "",
		)
	)
		return new ConnectionError("tools");
	return new ConnectionError(status >= 500 ? "unreachable" : "rejected");
}

async function request(
	config: Connection,
	key: string | undefined,
	signal: AbortSignal,
	body?: object,
	onFailureUsage?: (value: unknown) => void,
) {
	const endpoint = body ? "chat/completions" : "models";
	signal.throwIfAborted();
	let res: Response;
	try {
		res = await fetch(`${config.url}/${endpoint}`, {
			method: body ? "POST" : "GET",
			redirect: "error",
			signal,
			headers: {
				...(key ? { authorization: `Bearer ${key}` } : {}),
				...(body ? { "content-type": "application/json" } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
		});
	} catch {
		signal.throwIfAborted();
		throw new ConnectionError("unreachable");
	}
	if (!res.ok) {
		if (
			!body &&
			config.provider === "local" &&
			[404, 405, 501].includes(res.status)
		) {
			await res.body?.cancel();
			return;
		}
		const payload = await res.json().catch(() => undefined);
		signal.throwIfAborted();
		onFailureUsage?.(payload?.usage);
		throw rejection(payload?.error, res.status);
	}
	return res;
}

export async function checkConnection(
	config: Connection,
	signal: AbortSignal,
	env = process.env,
) {
	const current = connection(config);
	const response = await request(current, credential(current, env), signal);
	if (!response) return false;
	const value = await response.json().catch(() => undefined);
	signal.throwIfAborted();
	const list = z.array(z.object({ id: z.string() })).safeParse(value?.data);
	if (!list.success) throw new ConnectionError("invalid");
	if (!list.data.some(({ id }) => id === current.model))
		throw new ConnectionError("model");
	return true;
}

export type Usage = {
	purpose: ModelContext["purpose"];
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	cachedTokens?: number;
	reasoningTokens?: number;
	cost?: number;
};
export type ProviderOptions = {
	env?: NodeJS.ProcessEnv;
	history?: ModelMessage[];
	context?: string;
	onUsage?: (usage: Usage) => void;
};

const count = z.int().nonnegative().nullish();
const usage = z.object({
	prompt_tokens: count,
	completion_tokens: count,
	total_tokens: count,
	prompt_tokens_details: z.object({ cached_tokens: count }).nullish(),
	completion_tokens_details: z.object({ reasoning_tokens: count }).nullish(),
	cost: z.number().nonnegative().nullish(),
});

function reported(
	value: unknown,
	purpose: Usage["purpose"],
): Usage | undefined {
	const tokens = usage.safeParse(value).data;
	if (!tokens) return;
	const counts = Object.entries({
		inputTokens: tokens.prompt_tokens,
		outputTokens: tokens.completion_tokens,
		totalTokens: tokens.total_tokens,
		cachedTokens: tokens.prompt_tokens_details?.cached_tokens,
		reasoningTokens: tokens.completion_tokens_details?.reasoning_tokens,
		cost: tokens.cost,
	}).filter(([, amount]) => amount != null);
	if (counts.length) return { purpose, ...Object.fromEntries(counts) };
}

function messagesFor(turn: Turn, context?: ModelContext) {
	if (context) {
		const effects = new Set(
			turn.results
				.filter(({ outcome }) => outcome.kind === "effect")
				.map(({ call }) => call.id),
		);
		return context.messages.map((message) =>
			message.role === "tool" && message.callId && effects.has(message.callId)
				? { ...message, content: JSON.stringify({ kind: "effect" }) }
				: message,
		);
	}
	const messages: ModelMessage[] = [];
	if (turn.instructions)
		messages.push({ role: "system", content: turn.instructions });
	messages.push({ role: "user", content: turn.input });
	for (const { call, outcome } of turn.results) {
		const value =
			outcome.kind === "value"
				? outcome.value
				: outcome.kind === "effect"
					? { kind: "effect" }
					: outcome;
		messages.push(
			{ role: "assistant", calls: [call], content: "" },
			{
				role: "tool",
				callId: call.id,
				content: typeof value === "string" ? value : JSON.stringify(value),
			},
		);
	}
	return messages;
}

function prepare(
	config: Connection,
	turn: Turn,
	context: ModelContext | undefined,
	history: ModelMessage[],
	attachment?: string,
) {
	const compact = context?.purpose === "compaction";
	const messages = messagesFor(turn, context);
	if (!compact) {
		const additional = [...history];
		if (attachment !== undefined)
			additional.push({ role: "user", content: attachment });
		const start = messages.findIndex((m) => m.role !== "system");
		messages.splice(start === -1 ? messages.length : start, 0, ...additional);
	}
	const names = new Map<string, string>();
	const used = new Set([
		...turn.tools.map((t) => t.name),
		...messages.flatMap((m) => m.calls?.map((c) => c.name) ?? []),
	]);
	let next = 1;
	for (const name of used) {
		let wire = name;
		if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
			do wire = `tool_${next++}`;
			while (used.has(wire));
		}
		names.set(name, wire);
	}
	const available = new Map<string, string>();
	const tools =
		compact || context?.toolChoice === "none"
			? []
			: turn.tools.map(({ name, description, schema }) => {
					const wire = names.get(name) ?? name;
					available.set(wire, name);
					return {
						type: "function",
						function: { name: wire, description, parameters: schema },
					};
				});
	const output = Math.min(
		config.outputTokens,
		context?.outputTokens ?? config.outputTokens,
	);
	if (
		!Number.isSafeInteger(output) ||
		output < 1 ||
		output >= (context?.contextTokens ?? config.contextTokens)
	)
		throw new ConnectionError("setup");
	const body = {
		model: config.model,
		stream: true,
		stream_options: { include_usage: true },
		...(config.provider === "openai"
			? { max_completion_tokens: output }
			: { max_tokens: output }),
		messages: messages.map(({ role, content, calls, callId }) => ({
			role,
			content: content || !calls?.length ? content : null,
			...(callId ? { tool_call_id: callId } : {}),
			...(calls?.length
				? {
						tool_calls: calls.map((call) => ({
							type: "function",
							id: call.id,
							function: {
								name: names.get(call.name),
								arguments: JSON.stringify(call.arguments),
							},
						})),
					}
				: {}),
		})),
		...(tools.length ? { tools, tool_choice: "auto" } : {}),
	};
	return { body, available, compact };
}

const piece = z.string().nullish();
const fragment = z.object({
	index: count,
	id: piece,
	type: piece,
	function: z.object({ name: piece, arguments: piece }).nullish(),
});
const message = z.object({
	role: piece,
	content: piece,
	refusal: piece,
	tool_calls: z.array(fragment).nullish(),
	function_call: z.unknown().optional(),
});
const frame = z.object({
	choices: z
		.array(
			z.object({
				index: count,
				delta: message.nullish(),
				message: message.nullish(),
				finish_reason: piece,
			}),
		)
		.max(1),
});

async function* events(body: ReadableStream<Uint8Array>) {
	let buffer = "";
	let data: string[] = [];
	const decoder = new TextDecoder("utf-8", { fatal: true });
	for await (const bytes of body) {
		const part = decoder.decode(bytes, { stream: true });
		const lines = (buffer + part).split(/\r\n|\n|\r(?!$)/);
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			if (line === "data" || line.startsWith("data:"))
				data.push(line.slice(5).replace(/^ /, ""));
			if (line !== "" || !data.length) continue;
			const payload = data.join("\n");
			data = [];
			if (payload.trim() === "[DONE]") return;
			try {
				yield JSON.parse(payload);
			} catch {
				throw new ConnectionError("invalid");
			}
		}
	}
	throw new ConnectionError("interrupted");
}

async function* frames(response: Response) {
	if (!response.body) throw new ConnectionError("interrupted");
	if (response.headers.get("content-type")?.includes("application/json")) {
		yield await response.json();
	} else yield* events(response.body);
}

type PartialCall = { id?: string; name: string; args: string };
function append(
	calls: Map<number, PartialCall>,
	part: z.infer<typeof fragment>,
	index: number,
) {
	const call = calls.get(index) ?? { name: "", args: "" };
	if (
		(part.type && part.type !== "function") ||
		(part.id && call.id && part.id !== call.id)
	)
		throw new ConnectionError("tools");
	if (part.id) call.id = part.id;
	call.name += part.function?.name ?? "";
	call.args += part.function?.arguments ?? "";
	calls.set(index, call);
}

function parseArguments(raw: string, key?: string): ToolCall["arguments"] {
	let fields = 0;
	let value: unknown;
	try {
		value = JSON.parse(raw, (name, part: unknown) => {
			if (typeof part === "number" && !Number.isFinite(part))
				throw new ConnectionError("arguments");
			if (part && typeof part === "object" && !Array.isArray(part))
				fields += Object.keys(part).length;
			if (
				key &&
				(name.includes(key) || (typeof part === "string" && part.includes(key)))
			)
				throw new ConnectionError("private");
			return part;
		});
	} catch (error) {
		if (error instanceof ConnectionError) throw error;
		throw new ConnectionError("arguments");
	}
	for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"|:/g))
		if (token === ":") fields--;
	if (
		fields !== 0 ||
		!value ||
		Array.isArray(value) ||
		typeof value !== "object"
	)
		throw new ConnectionError("arguments");
	return value as ToolCall["arguments"];
}

function complete(
	calls: Map<number, PartialCall>,
	available: Map<string, string>,
	used: Set<string>,
	key?: string,
): ToolCall[] {
	return Array.from({ length: calls.size }, (_, i) => {
		const current = calls.get(i);
		if (!current?.id?.trim() || used.has(current.id))
			throw new ConnectionError("arguments");
		const name = available.get(current.name);
		if (!name) throw new ConnectionError("tools");
		used.add(current.id);
		if (key && current.id.includes(key)) throw new ConnectionError("private");
		return {
			id: current.id,
			name,
			arguments: parseArguments(current.args, key),
		};
	});
}

function visible(text: string, key?: string) {
	if (!key) return text.length;
	if (text.includes(key)) throw new ConnectionError("private");
	for (let n = Math.min(key.length - 1, text.length); n > 0; n--) {
		if (text.endsWith(key.slice(0, n))) return text.length - n;
	}
	return text.length;
}

export function createProvider(
	selected: Connection,
	{
		env = process.env,
		history = [],
		context: attachment,
		onUsage,
	}: ProviderOptions = {},
): Model {
	const current = connection(selected);
	const key = credential(current, env);
	const past = structuredClone(history);
	return async function* (turn, signal, context): AsyncGenerator<ModelReply> {
		const { body, available, compact } = prepare(
			current,
			turn,
			context,
			past,
			attachment,
		);
		const purpose = context?.purpose ?? "conversation";
		const response = await request(current, key, signal, body, (value) => {
			const stats = reported(value, purpose);
			if (stats) onUsage?.(stats);
		});
		if (!response) throw new ConnectionError("unreachable");
		const calls = new Map<number, PartialCall>();
		let text = "";
		let sent = 0;
		let finish: string | undefined;
		let stats: Usage | undefined;
		try {
			for await (const raw of frames(response)) {
				signal.throwIfAborted();
				stats = reported(raw?.usage, purpose) ?? stats;
				if (raw?.error) throw rejection(raw.error);
				const result = frame.safeParse(raw);
				if (!result.success) throw new ConnectionError("invalid");
				const [choice] = result.data.choices;
				if (!choice) continue;
				if (finish || choice.index || (choice.delta && choice.message))
					throw new ConnectionError("invalid");
				const update = choice.delta ?? choice.message;
				if (update?.role && update.role !== "assistant")
					throw new ConnectionError("invalid");
				if (update?.refusal) throw new ConnectionError("rejected");
				if (update?.function_call) throw new ConnectionError("tools");
				for (const [i, part] of (update?.tool_calls ?? []).entries()) {
					if (!available.size) throw new ConnectionError("tools");
					if (choice.delta && part.index == null)
						throw new ConnectionError("arguments");
					append(calls, part, part.index ?? i);
				}
				if (update?.content) {
					text += update.content;
					const offset = sent + visible(text.slice(sent), key);
					if (!compact && choice.delta && offset > sent)
						yield { kind: "progress", text: text.slice(sent, offset) };
					sent = offset;
				}
				finish = choice.finish_reason ?? undefined;
			}
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof ConnectionError) throw error;
			throw new ConnectionError(
				error instanceof SyntaxError ? "invalid" : "interrupted",
			);
		} finally {
			if (stats) onUsage?.(stats);
		}
		signal.throwIfAborted();
		if (!finish) throw new ConnectionError("interrupted");
		if (finish === "length") throw new ConnectionError("truncated");
		if (finish === "tool_calls" && calls.size) {
			const used = new Set(turn.results.map((result) => result.call.id));
			yield { kind: "calls", calls: complete(calls, available, used, key) };
			return;
		}
		if (calls.size || finish === "tool_calls" || finish === "function_call")
			throw new ConnectionError("tools");
		if (finish !== "stop") throw new ConnectionError("rejected");
		if (!text.trim()) throw new ConnectionError("invalid");
		if (!compact && sent < text.length)
			yield { kind: "progress", text: text.slice(sent) };
		signal.throwIfAborted();
		yield { kind: "candidate", text };
	};
}
