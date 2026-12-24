import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
	Adapters,
	Engine,
	EngineSession,
	Json,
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
type Decision = Exclude<ModelReply, { kind: "progress" }>;
type Plan = {
	group: ToolCall[];
	access?: AbortSignal;
	retry?: () => ToolCall[];
};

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

function restore(turn: Turn, checkpoint?: Json) {
	if (
		!checkpoint ||
		typeof checkpoint !== "object" ||
		Array.isArray(checkpoint) ||
		checkpoint.engine !== "selection"
	)
		return { group: [], checkpoint };
	const group = checkpoint.group as ToolCall[];
	if (
		checkpoint.runId !== turn.runId ||
		!Array.isArray(group) ||
		!validateBatch({ ...turn, results: [] }, group)
	)
		throw new Error("Invalid selection checkpoint");
	return { group, checkpoint: checkpoint.inner };
}

function checked(turn: Turn, reply: Decision): ToolCall[] {
	if (reply.kind === "candidate") return [];
	const proposed: ToolCall[] = JSON.parse(JSON.stringify(reply.calls));
	if (
		!Array.isArray(proposed) ||
		!isDeepStrictEqual(reply.calls, proposed) ||
		!validateBatch(turn, proposed)
	)
		throw new Error("Invalid proposed tool calls");
	return proposed;
}

async function selectReads(
	turn: Turn,
	reply: Decision,
	options: Reads,
	signal: AbortSignal,
	plan: Plan,
): Promise<ModelReply> {
	const matches = (call: ToolCall, tools: readonly Tool[]) =>
		tools.find(
			(tool) =>
				tool.name === call.name &&
				turn.tools.some((entry) => isDeepStrictEqual(entry, tool)),
		);
	const proposed = checked(turn, reply);
	const resolved =
		options.resolved && proposed.some((call) => matches(call, options.reads));
	const incoming = proposed.filter(
		(call) => !resolved || !matches(call, options.discovery ?? []),
	);
	const read = (call: ToolCall) => matches(call, options.reads);
	const group =
		plan.group.every(read) && incoming.every(read) ? plan.group : [];
	if (reply.kind === "candidate" && !group.length) return reply;
	const ids = new Set([
		...incoming.map((call) => call.id),
		...turn.results.map((result) => result.call.id),
	]);
	const requested = group.map(
		(member) =>
			incoming.find((call) => sameRequest(call, member)) ??
			(ids.has(member.id) ? { ...member, id: randomUUID() } : member),
	);
	for (const call of incoming)
		if (!group.some((member) => sameRequest(call, member)))
			requested.push(call);
	const seen: ToolCall[] = [];
	const selected: { call: ToolCall; grant?: AbortSignal }[] = [];
	const observations: ToolResult[] = [];
	let reuse = true;
	for (const call of requested) {
		signal.throwIfAborted();
		const tool = read(call);
		if (!tool) {
			reuse = false;
			seen.length = 0;
			selected.push({ call });
			continue;
		}
		if (seen.some((entry) => sameRequest(entry, call))) continue;
		seen.push(call);
		const result = reuse && observation(turn, options, tool, call);
		if (result && turn.results.includes(result) && !incoming.includes(call)) {
			const fresh =
				reply.kind === "candidate" &&
				group.some((member) => isDeepStrictEqual(result.call, member));
			if (
				fresh ||
				result.outcome.kind === "denied" ||
				result.outcome.kind === "failed"
			) {
				observations.push(result);
				continue;
			}
		}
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
	plan.group = reuse && seen.length > 1 ? seen : [];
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
			if (!active.aborted) {
				plan.access = active;
				plan.retry = pending;
				return { kind: "candidate", text };
			}
		} catch (error) {
			if (!active.aborted) throw error;
		}
		signal.throwIfAborted();
		calls = pending();
	}
	return reply.kind === "calls"
		? { ...reply, calls }
		: { kind: "calls", calls };
}

function selectedModel(
	turn: Turn,
	model: Model,
	choose: Choose,
	signal: AbortSignal,
	plan: Plan,
): Model {
	const { input, instructions, tools, runId } = turn;
	const options = choose(
		structuredClone({ input, instructions, tools, runId }),
	);
	if (options?.kind !== "reads") plan.group = [];
	if (!options) return model;
	return async function* (request, step, context) {
		if (context?.purpose === "compaction") {
			yield* model(request, step, context);
			return;
		}
		step.throwIfAborted();
		if (options.kind === "background") {
			yield delegate(turn, options);
			return;
		}
		for await (const reply of model(structuredClone(request), step, context)) {
			step.throwIfAborted();
			if (
				!reply.truncated &&
				(reply.kind === "calls" || reply.kind === "candidate")
			)
				yield await selectReads(turn, reply, options, signal, plan);
			else yield reply;
		}
	};
}

export function selectTools(adapters: Adapters, choose: Choose): Adapters {
	const { engine } = adapters;
	const selected: Engine = async function* (turn, model, signal, session) {
		const { group, checkpoint } = restore(turn, session?.checkpoint);
		const plan: Plan = { group };
		let next = selectedModel(turn, model, choose, signal, plan);
		for (;;) {
			let saved: Json | undefined;
			const inner: EngineSession = {
				checkpoint: structuredClone(checkpoint),
				save(value) {
					saved = structuredClone(value);
				},
			};
			const outputs = engine
				? engine(turn, next, signal, inner)
				: next(turn, signal);
			for await (const output of outputs) {
				if (!engine && "truncated" in output && output.truncated)
					throw new Error("Model response cut short");
				if (session && output.kind === "calls") {
					if (plan.group.length)
						session.save({
							engine: "selection",
							runId: turn.runId,
							group: plan.group,
							...(saved === undefined ? {} : { inner: saved }),
						});
					else if (saved !== undefined) session.save(saved);
				}
				if (session && output.kind === "candidate")
					session.candidateAccess = plan.access;
				yield output;
				if (output.kind !== "progress") break;
			}
			signal.throwIfAborted();
			if (!plan.access?.aborted || !plan.retry) return;
			const calls = plan.retry();
			plan.access = undefined;
			next = async function* (request, step, context) {
				if (context?.purpose === "compaction")
					yield* model(request, step, context);
				else yield { kind: "calls", calls };
			};
		}
	};
	selected.validate = (state) => {
		const { group, checkpoint } = restore(state, state.checkpoint);
		if (
			group.length &&
			!state.pending.every((call) =>
				group.some((member) => isDeepStrictEqual(member, call)),
			)
		)
			throw new Error("Mismatched selection checkpoint");
		engine?.validate?.(group.length ? { ...state, checkpoint } : state);
	};
	return { ...adapters, engine: selected };
}
