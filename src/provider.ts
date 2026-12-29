import { knownKeys, readKey } from "./model-credentials.ts";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { fitHistory, structure, tokens } from "./budget.ts";
import { modelMessages } from "./engine.ts";
import { exchanges, visibleMessages } from "./engine-history.ts";
import { retainHistory } from "./file-evidence.ts";
import { responseInput, responseOutput } from "./responses.ts";
import { pendingProjection, projectMessages } from "./preferences.ts";
import { publicText } from "./output.ts";
import { validateBatch } from "./validation.ts";
import type {
	Model,
	ModelContext,
	ModelMessage,
	ModelReply,
	ToolCall,
	Turn,
} from "./index.js";

const errors = {
	vault:
		"Unlock your credential store or choose an environment variable in /model.",
	setup: "Check the model name, API settings and token budgets in /model.",
	credentials: "Check the API key and account access in /model.",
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
		"The model sent an invalid reply. Check that the endpoint supports the selected API.",
	rejected:
		"The model rejected the request. Check the model and its supported settings.",
	limited:
		"The service reached a usage limit. Check your quota or try again later.",
	sensitive:
		"Remove the connection credential from the request or settings before retrying.",
	private:
		"The reply contained the connection's credential. Check the endpoint and replace the key.",
	storage:
		"Couldn't use the saved connections. Check the model settings file and its permissions.",
	missing: "Select a saved model or add a connection with /model.",
	usage: "Open /model to choose a model or add a connection.",
};

export class ConnectionError extends Error {
	readonly code: keyof typeof errors;
	constructor(code: keyof typeof errors) {
		super(errors[code]);
		this.code = code;
	}
}

export const openAIUrl = "https://api.openai.com/v1";

export const providers = {
	openai: { name: "OpenAI", url: openAIUrl, keyEnv: "OPENAI_API_KEY" },
	anthropic: {
		name: "Anthropic",
		url: "https://api.anthropic.com/v1",
		keyEnv: "ANTHROPIC_API_KEY",
	},
	openrouter: {
		name: "OpenRouter",
		url: "https://openrouter.ai/api/v1",
		keyEnv: "OPENROUTER_API_KEY",
	},
} as const;
export type Provider = keyof typeof providers;

export function preset(name: string) {
	return Object.hasOwn(providers, name)
		? providers[name as Provider]
		: undefined;
}

const word = z.string().regex(/^[^\s\p{Cc}]+$/u);
const profile = z.strictObject({
	name: word,
	model: word,
	provider: z.enum(["local", "openai", "anthropic", "openrouter"]),
	api: z.literal("responses").optional(),
	reasoningEffort: z
		.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
		.optional(),
	store: z.boolean().optional(),
	url: word,
	keyId: z.uuid().optional(),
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
		(config.api && config.provider !== "openai") ||
		(!config.api && (config.store !== undefined || config.reasoningEffort)) ||
		(config.keyId && config.keyEnv) ||
		!["https:", "http:"].includes(url.protocol) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		(config.provider !== "local" &&
			((!config.keyEnv && !config.keyId) ||
				(url.protocol !== "https:" &&
					!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))))
	)
		throw new ConnectionError("setup");
	config.url = url.href.replace(/\/+$/, "");
	return config;
}

function credential(config: Connection, env: NodeJS.ProcessEnv) {
	if (config.keyId) {
		try {
			const saved = readKey({ ...config, keyId: config.keyId });
			if (!/^[\x21-\x7e]+$/.test(saved)) throw new Error();
			return saved;
		} catch {
			throw new ConnectionError("vault");
		}
	}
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

export function protect(
	profiles: readonly Connection[],
	env = process.env,
	extraNames: Iterable<string> = [],
) {
	const keys = new Set<string>(knownKeys());
	const names = new Set(["THESEUS_SEARCH_KEY", ...extraNames]);
	for (const { keyEnv } of profiles) if (keyEnv) names.add(keyEnv);
	for (const keyEnv of names) {
		const key = Object.hasOwn(env, keyEnv) ? env[keyEnv] : undefined;
		if (key) keys.add(key);
	}
	function normalized(plain: string) {
		return plain.normalize("NFKC").replace(/[\p{Cc}\p{Cf}]/gu, "");
	}
	function inspect(
		value: unknown,
		code: "private" | "sensitive" = "sensitive",
	) {
		for (const value of knownKeys()) keys.add(value);
		if (!keys.size) return;
		if (typeof value === "string") {
			const plain = publicText(value);
			const visible = normalized(plain);
			for (const key of keys) {
				if (value.includes(key) || plain.includes(key) || visible.includes(key))
					throw new ConnectionError(code);
			}
		} else if (Array.isArray(value)) {
			for (const item of value) inspect(item, code);
		} else if (value && typeof value === "object") {
			for (const [field, item] of Object.entries(value)) {
				inspect(field, code);
				inspect(item, code);
			}
		}
	}
	function visible(value: string) {
		if (value.includes("\x1b") || value.includes("\x9b")) return 0;
		for (const value of knownKeys()) keys.add(value);
		if (!keys.size) return value.length;
		inspect(value, "private");
		const text = normalized(publicText(value));
		let end = value.length;
		for (const key of keys) {
			for (let n = Math.min(key.length - 1, text.length); n > 0; n--) {
				if (!text.endsWith(key.slice(0, n))) continue;
				if (text !== value) return 0;
				end = Math.min(end, value.length - n);
				break;
			}
		}
		return end;
	}
	for (const { name, model, url, keyEnv } of profiles) {
		inspect([
			name,
			model,
			url,
			keyEnv,
			new URLSearchParams(
				`url=${url.replaceAll("+", "%2B").replaceAll("&", "%26")}`,
			).get("url"),
		]);
	}
	return { inspect, visible };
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
	after?: string,
) {
	const endpoint = body
		? (config.api ?? "chat/completions")
		: after
			? "models?after_id=" + encodeURIComponent(after)
			: "models";
	signal.throwIfAborted();
	let res: Response;
	try {
		res = await fetch(`${config.url}/${endpoint}`, {
			method: body ? "POST" : "GET",
			redirect: "error",
			signal,
			headers: {
				...(config.provider === "anthropic" && !body
					? { "anthropic-version": "2023-06-01" }
					: {}),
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
		const payload = await readPayload(res).catch(() => undefined);
		signal.throwIfAborted();
		onFailureUsage?.(payload?.usage);
		throw rejection(payload?.error, res.status);
	}
	return res;
}

export async function availableModels(
	config: Connection,
	signal: AbortSignal,
	env = process.env,
) {
	const current = connection(config);
	const key = credential(current, env);
	const guard = protect(
		[current],
		env,
		Object.values(providers).map((p) => p.keyEnv),
	);
	const models = new Set<string>();
	const pages = new Set<string>();
	let after: string | undefined;
	do {
		const response = await request(
			current,
			key,
			signal,
			undefined,
			undefined,
			after,
		);
		if (!response) return;
		const value = await readPayload(response).catch(() => undefined);
		signal.throwIfAborted();
		const list = z.array(z.object({ id: z.string() })).safeParse(value?.data);
		if (!list.success) throw new ConnectionError("invalid");
		for (const { id } of list.data) {
			if (!word.safeParse(id).success || /[\p{Cf}]/u.test(id)) continue;
			guard.inspect(id, "private");
			models.add(id);
		}
		if (current.provider !== "anthropic" || !value?.has_more) break;
		const cursor = value.last_id;
		if (typeof cursor !== "string" || !cursor || pages.has(cursor))
			throw new ConnectionError("invalid");
		pages.add(cursor);
		after = cursor;
	} while (after);
	return [...models];
}

export async function checkConnection(
	config: Connection,
	signal: AbortSignal,
	env = process.env,
) {
	const models = await availableModels(config, signal, env);
	if (!models || (!models.length && config.provider === "local")) return false;
	if (!models.includes(config.model)) throw new ConnectionError("model");
	return true;
}

export type Usage = {
	purpose: ModelContext["purpose"];
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	cachedTokens?: number;
	cacheWriteTokens?: number;
	uncachedTokens?: number;
	reasoningTokens?: number;
	cost?: number;
};
export type ProviderOptions = {
	env?: NodeJS.ProcessEnv;
	guard?: ReturnType<typeof protect>;
	history?: ModelMessage[];
	userContext?(): Pick<ModelContext, "preferences">;
	requestHistory?(
		tools: Turn["tools"],
		signal: AbortSignal,
	): Promise<ModelMessage[]>;
	compactHistory?(
		limit: number,
		signal: AbortSignal,
		historyTokens: number,
		evidence: readonly number[],
	): Promise<ModelMessage[] | undefined>;
	context?: string;
	onUsage?: (usage: Usage) => void;
};

const count = z.int().nonnegative().nullish();
const usage = z.object({
	prompt_tokens: count,
	completion_tokens: count,
	total_tokens: count,
	prompt_tokens_details: z
		.object({ cached_tokens: count, cache_write_tokens: count })
		.nullish(),
	cache_read_input_tokens: count,
	cache_creation_input_tokens: count,
	completion_tokens_details: z.object({ reasoning_tokens: count }).nullish(),
	cost: z.number().nonnegative().nullish(),
});

const responseUsage = z.object({
	input_tokens: count,
	output_tokens: count,
	total_tokens: count,
	input_tokens_details: z
		.object({ cached_tokens: count, cache_write_tokens: count })
		.nullish(),
	output_tokens_details: z.object({ reasoning_tokens: count }).nullish(),
	cost: z.number().nonnegative().nullish(),
});

function reported(
	value: unknown,
	purpose: Usage["purpose"],
	api?: Connection["api"],
): Usage | undefined {
	if (api === "responses") {
		const counts = responseUsage.safeParse(value).data;
		if (!counts) return;
		value = {
			prompt_tokens: counts.input_tokens,
			completion_tokens: counts.output_tokens,
			total_tokens: counts.total_tokens,
			prompt_tokens_details: counts.input_tokens_details,
			completion_tokens_details: counts.output_tokens_details,
			cost: counts.cost,
		};
	}
	const tokens = usage.safeParse(value).data;
	if (!tokens) return;
	const counts = Object.entries({
		inputTokens: tokens.prompt_tokens,
		outputTokens: tokens.completion_tokens,
		totalTokens: tokens.total_tokens,
		cachedTokens:
			tokens.prompt_tokens_details?.cached_tokens ??
			tokens.cache_read_input_tokens,
		cacheWriteTokens:
			tokens.prompt_tokens_details?.cache_write_tokens ??
			tokens.cache_creation_input_tokens,
		reasoningTokens: tokens.completion_tokens_details?.reasoning_tokens,
		cost: tokens.cost,
	}).filter(([, amount]) => amount != null);
	if (counts.length) return { purpose, ...Object.fromEntries(counts) };
}

function withUncached(stats: Usage) {
	const { inputTokens, cachedTokens, cacheWriteTokens } = stats;
	if (
		inputTokens === undefined ||
		cachedTokens === undefined ||
		cacheWriteTokens === undefined
	)
		return stats;
	const uncachedTokens = inputTokens - cachedTokens - cacheWriteTokens;
	return uncachedTokens < 0 ? stats : { ...stats, uncachedTokens };
}

type Material = Pick<Turn, "input" | "instructions" | "tools" | "results"> & {
	runId?: string;
};

function messagesFor(turn: Material, context?: ModelContext) {
	if (context) return context.messages;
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
	turn: Material,
	context: ModelContext | undefined,
	history: ModelMessage[],
	attachment?: string,
	preferences?: ModelContext["preferences"],
) {
	const compact = context?.purpose === "compaction";
	const current = messagesFor(turn, context);
	const messages = modelMessages(turn, {
		messages: current,
		purpose: context?.purpose ?? "conversation",
		history:
			attachment === undefined
				? history
				: [...history, { role: "user", content: attachment }],
		preferences,
		temporary: context?.temporary,
	});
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
	const contextTokens = Math.min(
		config.contextTokens,
		context?.contextTokens ?? config.contextTokens,
	);
	const output = Math.min(
		config.outputTokens,
		context?.outputTokens ?? config.outputTokens,
	);
	if (
		!Number.isSafeInteger(output) ||
		output < 1 ||
		!Number.isSafeInteger(contextTokens) ||
		output >= contextTokens
	)
		throw new ConnectionError("setup");
	if (config.api === "responses") {
		const input = responseInput(config, messages, current, names);
		const body = {
			model: config.model,
			stream: true,
			store: config.store ?? false,
			include: ["reasoning.encrypted_content"],
			max_output_tokens: output,
			...(config.reasoningEffort
				? { reasoning: { effort: config.reasoningEffort } }
				: {}),
			input,
			...(tools.length
				? {
						tools: tools.map((tool) => ({
							type: "function",
							...tool.function,
							strict: false,
						})),
						tool_choice: "auto",
					}
				: {}),
		};
		let remaining = contextTokens - output;
		for (const item of input) {
			if ("content" in item && typeof item.content === "string")
				remaining -= tokens(item.content);
			else if (
				"output" in item &&
				typeof item.output === "string" &&
				"call_id" in item
			)
				remaining -= tokens(item.output) + structure(item.call_id);
			else remaining -= structure(item);
		}
		if (body.tools) remaining -= structure(body.tools);
		return {
			body,
			available,
			compact,
			contextTokens,
			outputTokens: output,
			remaining,
		};
	}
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
	let remaining = contextTokens - output;
	for (const message of body.messages) {
		remaining -= tokens(message.content ?? "");
		if (message.tool_calls) remaining -= structure(message.tool_calls);
		if (message.tool_call_id) remaining -= structure(message.tool_call_id);
	}
	if (body.tools) remaining -= structure(body.tools);
	return {
		body,
		available,
		compact,
		contextTokens,
		outputTokens: output,
		remaining,
	};
}

const piece = z.string().nullish();
const position = z.int().nonnegative().optional();
const fragment = z.object({
	index: position,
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
				index: position,
				delta: z.unknown().optional(),
				message: z.unknown().optional(),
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
			yield parsePayload(payload);
		}
	}
	throw new ConnectionError("interrupted");
}

async function* frames(response: Response) {
	if (!response.body) throw new ConnectionError("interrupted");
	if (response.headers.get("content-type")?.includes("application/json")) {
		yield await readPayload(response);
	} else yield* events(response.body);
}

type PartialCall = { id?: string; name: string; args: string };
type Choice = z.infer<typeof frame>["choices"][number];

function append(calls: Map<number, PartialCall>, choice: Choice) {
	const raw = choice.delta ?? choice.message;
	if (raw == null) return;
	const parsed = message.safeParse(raw);
	if (!parsed.success)
		throw new ConnectionError(
			parsed.error.issues.some(({ path }) => path.includes("tool_calls"))
				? "arguments"
				: "invalid",
		);
	const update = parsed.data;
	if (update.role != null && update.role !== "assistant")
		throw new ConnectionError("invalid");
	if (update.refusal) throw new ConnectionError("rejected");
	if (update.function_call != null) throw new ConnectionError("tools");
	const full = choice.message != null;
	const parts = update.tool_calls ?? [];
	if (
		full &&
		(calls.size || (parts.length && choice.finish_reason !== "tool_calls"))
	)
		throw new ConnectionError("arguments");
	const indexes = new Set<number>();
	for (const [i, part] of parts.entries()) {
		const index = part.index ?? i;
		if (indexes.has(index) || (full ? index !== i : part.index == null))
			throw new ConnectionError("arguments");
		indexes.add(index);
		const prior = calls.get(index);
		if (
			(full && part.type == null) ||
			(part.type === null && !prior) ||
			(part.type != null && !part.type.trim()) ||
			(part.id != null &&
				(!part.id.trim() || (prior?.id && part.id !== prior.id)))
		)
			throw new ConnectionError("arguments");
		if (part.type != null && part.type !== "function")
			throw new ConnectionError("tools");
		const call = prior ?? { name: "", args: "" };
		if (part.id != null) call.id = part.id;
		call.name += part.function?.name ?? "";
		call.args += part.function?.arguments ?? "";
		calls.set(index, call);
	}
	return update.content;
}

async function readPayload(response: Response) {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	return parsePayload(decoder.decode(await response.arrayBuffer()));
}

function decimal(source: string) {
	const [mantissa, exponent = "0"] = source.toLowerCase().split("e");
	const sign = mantissa.startsWith("-") ? "-" : "";
	const [whole, fraction = ""] = mantissa.slice(sign.length).split(".");
	const digits = (whole + fraction).replace(/^0+/, "");
	if (!digits) return "0";
	let end = digits.length;
	while (digits[end - 1] === "0") end--;
	const power = Number(exponent) - fraction.length + digits.length - end;
	return `${sign}${digits.slice(0, end)}e${power}`;
}

function preservesNumber(value: number, source?: string) {
	if (!source) return false;
	const written = decimal(String(value));
	if (decimal(source) !== written) return false;
	return (
		!Number.isInteger(value) ||
		Number.isSafeInteger(value) ||
		decimal(String(BigInt(value))) === written
	);
}

function parsePayload(raw: string, code: "invalid" | "arguments" = "invalid") {
	let fields = 0;
	try {
		const value = JSON.parse(
			raw,
			(name, part: unknown, context?: { source?: string }) => {
				if (typeof part === "number") {
					if (
						!Number.isFinite(part) ||
						((code === "arguments" || name === "index") &&
							!preservesNumber(part, context?.source))
					)
						throw new ConnectionError(code);
					return part === 0 ? 0 : part;
				}
				if (part && typeof part === "object" && !Array.isArray(part))
					fields += Object.keys(part).length;
				return part;
			},
		);
		for (const [token] of raw.matchAll(/"(?:[^"\\]|\\.)*"|:/g))
			if (token === ":") fields--;
		if (fields !== 0) throw new ConnectionError(code);
		return value;
	} catch {
		throw new ConnectionError(code);
	}
}

function parseArguments(raw: string): ToolCall["arguments"] {
	const value = parsePayload(raw, "arguments");
	if (!value || Array.isArray(value) || typeof value !== "object")
		throw new ConnectionError("arguments");
	return value as ToolCall["arguments"];
}

function complete(
	calls: Map<number, PartialCall>,
	available: Map<string, string>,
	turn: Material,
	guard: ReturnType<typeof protect>,
) {
	const proposed = Array.from({ length: calls.size }, (_, index) => {
		const current = calls.get(index);
		if (!current?.id?.trim() || !current.name.trim())
			throw new ConnectionError("arguments");
		const name = available.get(current.name);
		if (!name) throw new ConnectionError("tools");
		return { id: current.id, name, arguments: parseArguments(current.args) };
	});
	guard.inspect(proposed, "private");
	if (!validateBatch(turn, proposed)) throw new ConnectionError("arguments");
	return proposed;
}

export function prepareProvider(
	selected: Connection,
	{
		env = process.env,
		guard = protect([selected], env),
		history = [],
		userContext,
		requestHistory,
		compactHistory,
		context: attachment,
		onUsage,
	}: ProviderOptions = {},
) {
	const current = connection(selected);
	const key = credential(current, env);
	guard.inspect([history, attachment]);
	let past = structuredClone(history);
	let checked = false;
	async function plan(
		turn: Material,
		signal: AbortSignal,
		context?: ModelContext,
	) {
		signal.throwIfAborted();
		const read = async (fallback: ModelMessage[]) => {
			const current = requestHistory
				? await requestHistory(turn.tools, signal)
				: fallback;
			signal.throwIfAborted();
			return visibleMessages(current, turn.tools);
		};
		const previous =
			context?.purpose === "compaction"
				? []
				: (context?.history ?? (await read(past)));
		let preferences = context?.preferences;
		function refresh() {
			if (!userContext || context?.purpose === "compaction") return;
			preferences = userContext().preferences;
			const project = turn.runId && pendingProjection(turn.runId, preferences);
			if (project) {
				turn = { ...turn, input: project(turn.input) };
				if (context)
					context = {
						...context,
						messages: projectMessages(context.messages, project),
					};
			}
		}
		if (!preferences) refresh();
		const prepareWith = (messages: ModelMessage[]) =>
			prepare(current, turn, context, messages, attachment, preferences);
		const inspect = (prepared: ReturnType<typeof prepare>) => {
			guard.inspect([preferences, context?.temporary]);
			guard.inspect(prepared.body);
		};
		let prepared = prepareWith(previous);
		inspect(prepared);
		const measure = () => {
			const limit = prepareWith([]).remaining;
			const { messages, batches } = exchanges(previous);
			const evidence = messages.map((message) => {
				const group = batches.get(message);
				return group ? limit - prepareWith(group).remaining : 0;
			});
			return { limit, messages, evidence };
		};
		if (
			compactHistory &&
			!prepared.compact &&
			previous.length &&
			(!checked || previous.length !== past.length || prepared.remaining < 0)
		) {
			const { limit, evidence } = measure();
			const next = await compactHistory(
				limit,
				signal,
				limit - prepared.remaining,
				evidence,
			);
			signal.throwIfAborted();
			checked = true;
			if (
				next ||
				(userContext &&
					!isDeepStrictEqual(userContext().preferences, preferences))
			) {
				past = await read(next ?? previous);
				refresh();
				retainHistory(context?.history, past);
				prepared = prepareWith(past);
				inspect(prepared);
			}
		}
		if (prepared.remaining < 0) {
			const { compact, contextTokens, outputTokens } = prepared;
			if (compact || !previous.length || compactHistory)
				throw new ConnectionError("context");
			const { limit, messages, evidence } = measure();
			const kept = await fitHistory(
				messages,
				limit,
				{
					contextTokens,
					outputTokens,
					async summarize(messages, signal) {
						for await (const event of model(turn, signal, {
							purpose: "compaction",
							toolChoice: "none",
							contextTokens,
							outputTokens,
							messages,
						})) {
							if (event.kind === "candidate") return event.text;
						}
						throw new ConnectionError("invalid");
					},
				},
				signal,
				evidence,
			);
			if (!kept) throw new ConnectionError("context");
			const refreshed = await read(previous);
			refresh();
			const current = exchanges(refreshed);
			const restored = new Map(
				messages.map((message, i) => [
					message,
					current.batches.get(current.messages[i]),
				]),
			);
			const fitted = isDeepStrictEqual(messages, current.messages)
				? kept.flatMap((message) => [...(restored.get(message) ?? []), message])
				: refreshed;
			retainHistory(context?.history, fitted);
			prepared = prepareWith(fitted);
			if (prepared.remaining < 0) throw new ConnectionError("context");
			inspect(prepared);
			past = fitted;
		}
		return prepared;
	}

	async function preflight(
		input: string,
		tools: Material["tools"],
		signal: AbortSignal,
	) {
		await plan({ input, tools, instructions: "", results: [] }, signal);
	}

	async function* model(
		turn: Material,
		signal: AbortSignal,
		context?: ModelContext,
	): AsyncGenerator<ModelReply> {
		const { body, available, compact } = await plan(turn, signal, context);
		const purpose = context?.purpose ?? "conversation";
		const response = await request(current, key, signal, body, (value) => {
			const stats = reported(value, purpose, current.api);
			if (stats) onUsage?.(withUncached(stats));
		});
		if (!response) throw new ConnectionError("unreachable");
		let calls = new Map<number, PartialCall>();
		let reasoning: string | undefined;
		let malformed: ConnectionError | undefined;
		let text = "";
		let sent = 0;
		let finish: string | undefined;
		let stats: Usage | undefined;
		function extend(content: string, stream: boolean) {
			text += content;
			const offset = sent + guard.visible(text.slice(sent));
			const progress =
				!compact && stream ? publicText(text.slice(sent, offset)) : "";
			sent = offset;
			return progress;
		}
		try {
			for await (const raw of frames(response)) {
				signal.throwIfAborted();
				const counts = reported(
					current.api === "responses"
						? (raw?.response?.usage ?? raw?.usage)
						: raw?.usage,
					purpose,
					current.api,
				);
				if (counts) stats = { ...stats, ...counts };
				if (raw?.error) throw rejection(raw.error);
				if (current.api === "responses") {
					if (raw?.type === "error") throw rejection(raw);
					if (raw?.type === "response.output_text.delta") {
						if (typeof raw.delta !== "string")
							throw new ConnectionError("invalid");
						const progress = extend(raw.delta, true);
						if (progress) yield { kind: "progress", text: progress };
						continue;
					}
					const whole =
						raw?.object === "response" &&
						response.headers.get("content-type")?.includes("application/json");
					const result = whole ? raw : raw?.response;
					if (raw?.type === "response.failed" || result?.error)
						throw rejection(result?.error);
					if (
						raw?.type === "response.incomplete" ||
						result?.status === "incomplete"
					)
						throw new ConnectionError(
							result?.incomplete_details?.reason === "max_output_tokens"
								? "truncated"
								: "rejected",
						);
					if (raw?.type !== "response.completed" && !whole) {
						if (
							typeof raw?.type === "string" &&
							raw.type.startsWith("response.")
						)
							continue;
						throw new ConnectionError("invalid");
					}
					if (result?.status !== "completed")
						throw new ConnectionError("invalid");
					const output = responseOutput(current, result.output);
					if (output?.refused) throw new ConnectionError("rejected");
					if (!output?.text.startsWith(text))
						throw new ConnectionError("invalid");
					guard.inspect([output.text, output.reasoning], "private");
					calls = output.calls;
					reasoning = output.reasoning;
					finish = calls.size ? "tool_calls" : "stop";
					text = output.answer;
					sent = Math.max(0, sent - (output.text.length - text.length));
					break;
				}
				const result = frame.safeParse(raw);
				if (!result.success) throw new ConnectionError("invalid");
				const [choice] = result.data.choices;
				if (!choice) continue;
				if (
					finish ||
					choice.index ||
					(choice.delta != null && choice.message != null) ||
					choice.finish_reason === ""
				)
					throw new ConnectionError("invalid");
				finish = choice.finish_reason ?? undefined;
				if (malformed) continue;
				let content: string | null | undefined;
				try {
					content = append(calls, choice);
				} catch (error) {
					if (!(error instanceof ConnectionError)) throw error;
					malformed = error;
					continue;
				}
				if (content) {
					const progress = extend(content, !!choice.delta);
					if (progress) yield { kind: "progress", text: progress };
				}
			}
		} catch (error) {
			signal.throwIfAborted();
			if (error instanceof ConnectionError) throw error;
			throw new ConnectionError(
				error instanceof SyntaxError ? "invalid" : "interrupted",
			);
		} finally {
			if (stats) onUsage?.(withUncached(stats));
		}
		signal.throwIfAborted();
		if (!finish) throw new ConnectionError("interrupted");
		if (finish === "length") throw new ConnectionError("truncated");
		if (malformed) throw malformed;
		guard.inspect(text, "private");
		if (finish === "tool_calls" && calls.size) {
			yield {
				kind: "calls",
				calls: complete(calls, available, turn, guard),
				...(reasoning ? { reasoning } : {}),
			};
			return;
		}
		if (calls.size || finish === "tool_calls" || finish === "function_call")
			throw new ConnectionError("tools");
		if (finish !== "stop") throw new ConnectionError("rejected");
		const progress = publicText(text.slice(sent));
		text = publicText(text);
		if (!text.trim()) throw new ConnectionError("invalid");
		if (!compact && progress) yield { kind: "progress", text: progress };
		signal.throwIfAborted();
		yield { kind: "candidate", text };
	}
	return { model, preflight };
}

export function createProvider(
	selected: Connection,
	options?: ProviderOptions,
): Model {
	return prepareProvider(selected, options).model;
}
