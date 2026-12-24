import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
	Adapters,
	Engine,
	Model,
	ModelReply,
	Request,
	Tool,
	ToolCall,
	ToolResult,
	Turn,
} from "./index.js";
import { validateBatch } from "./validation.ts";

type Awaitable<T> = T | Promise<T>;
export type Observation = { tool: Tool; result: ToolResult };
export type Selection =
	| { kind: "background"; tool: Tool; argument: string }
	| {
			kind: "reads";
			reads: readonly Tool[];
			discovery?: readonly Tool[];
			resolved?: boolean;
			previous?: readonly Observation[];
			refresh?: boolean;
			current(
				result: ToolResult,
				signal: AbortSignal,
			): Awaitable<AbortSignal | false>;
			answer(results: ToolResult[], signal: AbortSignal): Awaitable<string>;
	  };

type Choose = (request: Request & { runId: string }) => Selection | undefined;
type Reads = Extract<Selection, { kind: "reads" }>;
type Calls = Extract<ModelReply, { kind: "calls" }>;

function sameRequest(a: ToolCall, b: ToolCall) {
	return a.name === b.name && isDeepStrictEqual(a.arguments, b.arguments);
}

function delegate(
	turn: Turn,
	{ tool, argument }: Extract<Selection, { kind: "background" }>,
): ModelReply {
	const call = {
		id: randomUUID(),
		name: tool.name,
		arguments: { [argument]: turn.input },
	};
	const available = turn.tools.some((entry) => isDeepStrictEqual(entry, tool));
	const result = turn.results.find((result) => sameRequest(result.call, call));
	if (!result && available && validateBatch(turn, [call]))
		return { kind: "calls", calls: [call] };
	return {
		kind: "candidate",
		text:
			available && result?.outcome.kind === "effect"
				? "I submitted the request for background research."
				: "I couldn’t start background research.",
	};
}

function observation(turn: Turn, options: Reads, tool: Tool, call: ToolCall) {
	const accepted = turn.results.findLast((result) =>
		sameRequest(result.call, call),
	);
	if (accepted || options.refresh) return accepted;
	const prior = options.previous?.findLast(({ result }) =>
		sameRequest(result.call, call),
	);
	if (prior && isDeepStrictEqual(tool, prior.tool))
		return structuredClone(prior.result);
}

async function selectReads(
	turn: Turn,
	reply: Calls,
	options: Reads,
	signal: AbortSignal,
): Promise<ModelReply> {
	const proposed: ToolCall[] = JSON.parse(JSON.stringify(reply.calls));
	if (
		!Array.isArray(proposed) ||
		!isDeepStrictEqual(reply.calls, proposed) ||
		!validateBatch(turn, proposed)
	)
		throw new Error("Invalid proposed tool calls");
	const matches = (call: ToolCall, tools: readonly Tool[]) =>
		tools.find(
			(tool) =>
				tool.name === call.name &&
				turn.tools.some((entry) => isDeepStrictEqual(entry, tool)),
		);
	const resolved =
		options.resolved && proposed.some((call) => matches(call, options.reads));
	const seen: ToolCall[] = [];
	const selected: { call: ToolCall; grant?: AbortSignal }[] = [];
	const observations: ToolResult[] = [];
	let reuse = true;
	for (const call of proposed) {
		signal.throwIfAborted();
		if (resolved && matches(call, options.discovery ?? [])) continue;
		const tool = matches(call, options.reads);
		if (!tool) {
			reuse = false;
			seen.length = 0;
			selected.push({ call });
			continue;
		}
		if (seen.some((read) => sameRequest(read, call))) continue;
		seen.push(call);
		const result = reuse && observation(turn, options, tool, call);
		if (result && result.outcome.kind === "value") {
			const grant = await options.current(structuredClone(result), signal);
			if (grant instanceof AbortSignal && !grant.aborted) {
				observations.push(result);
				selected.push({ call, grant });
				continue;
			}
		}
		selected.push({ call });
	}
	signal.throwIfAborted();
	const pending = () =>
		selected
			.filter(({ grant }) => !grant || grant.aborted)
			.map(({ call }) => call);
	let calls = pending();
	if (!calls.length) {
		const active = AbortSignal.any([
			signal,
			...selected.flatMap(({ grant }) => (grant ? [grant] : [])),
		]);
		try {
			const text = await options.answer(structuredClone(observations), active);
			if (!active.aborted) return { kind: "candidate", text };
		} catch (error) {
			if (!active.aborted) throw error;
		}
		signal.throwIfAborted();
		calls = pending();
	}
	return { ...reply, calls };
}

function selectedModel(turn: Turn, model: Model, choose: Choose): Model {
	const { input, instructions, tools, runId } = turn;
	const options = choose(
		structuredClone({ input, instructions, tools, runId }),
	);
	if (!options) return model;
	return async function* (request, signal, context) {
		if (context?.purpose === "compaction") {
			yield* model(request, signal, context);
			return;
		}
		signal.throwIfAborted();
		if (options.kind === "background") {
			yield delegate(turn, options);
			return;
		}
		for await (const reply of model(
			structuredClone(request),
			signal,
			context,
		)) {
			signal.throwIfAborted();
			if (!reply.truncated && reply.kind === "calls")
				yield await selectReads(turn, reply, options, signal);
			else yield reply;
		}
	};
}

export function selectTools(adapters: Adapters, choose: Choose): Adapters {
	const { engine, model } = adapters;
	if (!engine)
		return {
			...adapters,
			model(turn, signal, context) {
				return selectedModel(turn, model, choose)(turn, signal, context);
			},
		};
	const selected: Engine = (turn, model, signal, session) =>
		engine(turn, selectedModel(turn, model, choose), signal, session);
	if (engine.validate) selected.validate = (state) => engine.validate?.(state);
	return { ...adapters, engine: selected };
}
