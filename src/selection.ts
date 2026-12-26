import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	activeChecklists,
	shownObservations,
	type ActiveChecklist,
} from "./checklist.ts";
import {
	copyContext,
	fileEvidenceModel,
	filePresentation,
	provideReads,
	retiredSelections,
	suppliedReads,
	trackSelections,
	unavailableFile,
} from "./file-evidence.ts";
import { fileTitle, fileTools } from "./files.ts";
import { createToolPolicy, type ApproveTool } from "./permissions.ts";
import { createToolSettings } from "./tool-settings.ts";
import type {
	Adapters,
	Engine,
	EngineSession,
	Json,
	Model,
	ModelContext,
	ModelReply,
	Request,
	Tool,
	ToolCall,
	ToolResult,
	Turn,
} from "./index.js";
import { binding, fingerprint, restore } from "./selection-checkpoint.ts";
import { validateBatch } from "./validation.ts";

type Awaitable<T> = T | Promise<T>;

export type FileReaderOptions = {
	project: string;
	directory: string;
	worker: string;
	access(target?: string): "allowed" | "ask" | "denied";
	approve?: ApproveTool;
};

export function createFileReader({
	project,
	directory,
	worker,
	access,
	approve,
}: FileReaderOptions) {
	if (!worker.trim()) throw new Error("Identify the worker reading this file.");
	const settings = createToolSettings({
		project,
		directory,
		host: JSON.stringify(["files", worker]),
	});
	const files = fileTools({
		project,
		directory,
		worker,
		settings,
		access: (_, target) => access(target),
	}).filter(({ handler }) => handler.tool.name === "read_file");
	const policy = createToolPolicy({ tools: () => files, settings, approve });
	return {
		...policy,
		model: (model: Model) =>
			fileEvidenceModel(model, policy.verifyResult, true),
	};
}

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
	checklist?: ActiveChecklist;
	verify: Adapters["verifyResult"];
	previous: ReturnType<typeof trackSelections>;
	evidence?: ToolResult[];
	group: ToolCall[];
	replacements: ToolCall[];
	repeated: ToolCall[];
	redirected?: boolean;
	unconfirmed?: boolean;
	grants: { result: ToolResult; grant: AbortSignal }[];
	recheck?: ToolCall[];
	access?: AbortSignal;
	retry?: () => ToolCall[];
};
type Continuation = {
	kind: "continue";
	observations: ToolResult[];
	access: AbortSignal;
	retry(): ToolCall[];
	advice?: string;
};

function unconfirmed(plan: Plan): Decision {
	plan.unconfirmed = true;
	return {
		kind: "candidate",
		text: "I couldn’t verify the current information.",
	};
}

function sameRequest(a: ToolCall, b: ToolCall) {
	return a.name === b.name && isDeepStrictEqual(a.arguments, b.arguments);
}

function delegate(
	turn: Turn,
	{ tool, argument }: Extract<Selection, { kind: "background" }>,
	originalTools: readonly Tool[],
	checklist?: Plan["checklist"],
): ModelReply {
	const generated = {
		id: randomUUID(),
		name: tool.name,
		arguments: { [argument]: turn.input },
	};
	const request = checklist?.current()?.background(generated, argument);
	const call = request?.call ?? generated;
	const result = turn.results.findLast((result) =>
		sameRequest(result.call, call),
	);
	const tools = result ? originalTools : turn.tools;
	const matches = tools.some((entry) => isDeepStrictEqual(entry, tool));
	if (
		(!result || (request?.requested && result.outcome.kind === "effect")) &&
		matches &&
		validateBatch(turn, [call])
	)
		return { kind: "calls", calls: [call] };
	return {
		kind: "candidate",
		text:
			matches && result?.outcome.kind === "effect"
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

async function verifiedObservation(
	turn: Turn,
	result: ToolResult,
	verify: Plan["verify"],
	signal: AbortSignal,
) {
	try {
		return (
			result.runId !== turn.runId &&
			result.outcome.kind === "value" &&
			validateBatch({ ...turn, results: [] }, [result.call]) &&
			(await verify(structuredClone(result))) === true
		);
	} catch {
		signal.throwIfAborted();
		return false;
	}
}

function retryFailure(turn: Turn, result: ToolResult) {
	if (result.outcome.kind !== "failed") return false;
	const previous = turn.results.findLast(
		(entry) => entry !== result && sameRequest(entry.call, result.call),
	);
	return previous?.outcome.kind !== "failed";
}

function renewal(plan: Plan, pending: ToolCall[]) {
	if (
		!pending.every((call) =>
			plan.group.some((member) => isDeepStrictEqual(member, call)),
		)
	)
		return;
	const waiting = (call: ToolCall) =>
		pending.some((entry) => sameRequest(entry, call));
	if (!plan.replacements.some(waiting)) return;
	return fingerprint(
		plan.group.map((call) => {
			const current = plan.grants.findLast(
				({ result, grant }) => !grant.aborted && sameRequest(result.call, call),
			);
			return [
				call.name,
				call.arguments,
				waiting(call) ? "pending" : current?.result.outcome,
			];
		}),
	);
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
	reply: Decision | undefined,
	options: Reads,
	signal: AbortSignal,
	plan: Plan,
): Promise<Decision | Continuation> {
	const matches = (call: ToolCall, tools: readonly Tool[]) =>
		tools.find(
			(tool) =>
				tool.name === call.name &&
				turn.tools.some((entry) => isDeepStrictEqual(entry, tool)),
		);
	const read = (call: ToolCall) => matches(call, options.reads);
	const discovery = (call: ToolCall) => matches(call, options.discovery ?? []);
	const proposed = reply ? checked(turn, reply) : [];
	const incoming = proposed.filter(
		(call) => !options.resolved || !discovery(call),
	);
	const group = plan.group.every(read) ? plan.group : [];
	if (reply?.kind === "candidate" && !group.length) return reply;
	const ids = new Set([
		...incoming.map((call) => call.id),
		...turn.results.map((result) => result.call.id),
	]);
	const carried = group
		.filter((member) => !incoming.some((call) => sameRequest(member, call)))
		.map((member) =>
			ids.has(member.id) ? { ...member, id: randomUUID() } : member,
		);
	const boundary = turn.results.findLastIndex(
		({ call }) => !read(call) && !discovery(call),
	);
	const requested = [...group];
	const seen: ToolCall[] = [];
	const selected: { call: ToolCall; grant?: AbortSignal }[] = [];
	const observations: ToolResult[] = [];
	const files: ToolResult[] = [];
	plan.replacements = [];
	let reuse = true;
	for (const call of [...carried, ...incoming]) {
		signal.throwIfAborted();
		const tool = read(call);
		if (!tool) {
			if (!discovery(call)) {
				reuse = false;
				seen.length = 0;
			}
			selected.push({ call });
			continue;
		}
		if (seen.some((entry) => sameRequest(entry, call))) continue;
		seen.push(call);
		let position = requested.findIndex((entry) => sameRequest(entry, call));
		if (position < 0) position = requested.length;
		requested[position] = call;
		const result = reuse && observation(turn, options, tool, call);
		const explicit = incoming.includes(call);
		if (
			result &&
			((explicit && turn.results.indexOf(result) < boundary) ||
				(result.outcome.kind === "value" &&
					plan.checklist
						?.current()
						?.freshRead(result, explicit, options.previous)))
		) {
			selected.push({ call });
			continue;
		}
		if (
			result &&
			turn.results.includes(result) &&
			result.outcome.kind !== "value" &&
			(!explicit || !retryFailure(turn, result))
		) {
			observations[position] = result;
			continue;
		}
		if (result && result.outcome.kind === "value") {
			const saved = plan.grants.find((entry) =>
				isDeepStrictEqual(entry.result, result),
			);
			const file = tool.name === "read_file" && fileTitle(tool);
			if (
				plan.checklist?.current()?.expectsRead(call) &&
				!turn.results.includes(result)
			) {
				if (
					!(await plan.checklist.canUse(turn, result)) ||
					!(await verifiedObservation(turn, result, plan.verify, signal))
				) {
					selected.push({ call });
					continue;
				}
			} else if (file) {
				if (!(await plan.verify(structuredClone(result)))) {
					if (saved || turn.results.includes(result)) return unconfirmed(plan);
					selected.push({ call });
					continue;
				}
			}
			if (file) files.push(result);
			plan.replacements.push(call);
			let grant: AbortSignal | false;
			try {
				grant =
					saved?.grant ??
					(await options.current(structuredClone(result), signal));
			} catch {
				signal.throwIfAborted();
				grant = false;
			}
			if (!turn.results.includes(result)) plan.previous.register(result, grant);
			if (grant instanceof AbortSignal && !grant.aborted) {
				if (!saved) plan.grants.push({ result, grant });
				observations[position] = result;
				selected.push({ call, grant });
				continue;
			}
		}
		selected.push({ call });
	}
	signal.throwIfAborted();
	plan.group = requested;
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
		const more: Continuation = {
			kind: "continue",
			observations,
			access: active,
			retry: pending,
		};
		if (!reply || requested.length > group.length) {
			plan.repeated = [];
			plan.redirected = false;
			return more;
		}
		if (reply.kind === "calls") {
			if (!incoming.length && !plan.redirected) {
				plan.redirected = true;
				return {
					...more,
					advice:
						"The targets are already identified. Use the supplied context to request any missing observations or answer the question.",
				};
			}
			if (
				incoming.some(
					(call) =>
						!plan.repeated.some((previous) => sameRequest(previous, call)),
				)
			) {
				plan.repeated.push(...incoming);
				return {
					...more,
					advice:
						"These observations are already available. Request only the remaining observations or answer the question.",
				};
			}
			if (!observations.length) return unconfirmed(plan);
		}
		try {
			if (!(await plan.previous.current())) {
				active.throwIfAborted();
				return unconfirmed(plan);
			}
			const text = await options.answer(structuredClone(observations), active);
			if (!(await plan.previous.current())) {
				active.throwIfAborted();
				return unconfirmed(plan);
			}
			for (const file of files)
				if (!(await plan.verify(structuredClone(file))))
					return unconfirmed(plan);
			if (!active.aborted) {
				plan.evidence = files.filter(
					(result) => !turn.results.includes(result),
				);
				plan.access = active;
				plan.retry = pending;
				return { kind: "candidate", text };
			}
		} catch (error) {
			if (!active.aborted) throw error;
		}
		signal.throwIfAborted();
		plan.previous.retry();
		calls = pending();
	}
	return reply?.kind === "calls"
		? { ...reply, calls }
		: { kind: "calls", calls };
}

function showPrior(
	turn: Turn,
	view: Turn,
	context: ModelContext | undefined,
	observations: ToolResult[],
) {
	const messages = context?.messages ?? [];
	const ids = new Set(
		messages.flatMap((message) => message.calls?.map((call) => call.id) ?? []),
	);
	for (const [index, result] of observations.entries()) {
		if (turn.results.includes(result) || result.outcome.kind !== "value")
			continue;
		const following = observations
			.slice(index + 1)
			.find((entry) => turn.results.includes(entry));
		const before = view.results.findIndex(
			(entry) =>
				entry.runId === turn.runId && entry.call.id === following?.call.id,
		);
		view.results.splice(
			before < 0 ? view.results.length : before,
			0,
			structuredClone(result),
		);
		if (!context) continue;
		const call = structuredClone(result.call);
		while (ids.has(call.id)) call.id = randomUUID();
		ids.add(call.id);
		shownObservations.set(call, fingerprint(result));
		const { value } = result.outcome;
		const position = messages.findIndex((message) =>
			message.calls?.some((entry) => entry.id === following?.call.id),
		);
		messages.splice(
			position < 0 ? messages.length : position,
			0,
			{ role: "assistant", content: "", calls: [call] },
			{
				role: "tool",
				callId: call.id,
				content: typeof value === "string" ? value : JSON.stringify(value),
			},
		);
	}
}

function modelInput(
	turn: Turn,
	request: Turn,
	context: ModelContext | undefined,
	group: ToolCall[],
	observations: ToolResult[],
	advice?: string,
) {
	const view = structuredClone(request);
	const messages = copyContext(context);
	if (advice) {
		view.instructions = [view.instructions, advice].filter(Boolean).join("\n");
		messages?.messages.unshift({ role: "system", content: advice });
	}
	if (!group.length) return { view, messages };
	const member = ({ call }: ToolResult) =>
		group.some((entry) => sameRequest(entry, call));
	const hidden = new Set(
		turn.results
			.filter((result) => member(result) && !observations.includes(result))
			.map(({ call }) => call.id),
	);
	view.results = view.results.filter(({ call }) => !hidden.has(call.id));
	if (messages && hidden.size)
		messages.messages = messages.messages.filter((message) => {
			if (message.callId && hidden.has(message.callId)) return false;
			if (!message.calls) return true;
			message.calls = message.calls.filter((call) => !hidden.has(call.id));
			return message.calls.length > 0;
		});
	if (messages?.purpose !== "compaction") {
		const included = new Set(view.results.map(({ call }) => call.id));
		view.results = structuredClone(
			turn.results.filter(
				(result) =>
					included.has(result.call.id) || observations.includes(result),
			),
		);
		showPrior(turn, view, messages, observations);
	}
	return { view, messages };
}

async function selectedModel(
	turn: Turn,
	originalTools: readonly Tool[],
	model: Model,
	options: Selection | undefined,
	signal: AbortSignal,
	plan: Plan,
): Promise<Model> {
	if (options?.kind !== "reads") plan.group = [];
	if (!options) return model;
	const prepared =
		options.kind === "reads" && plan.group.length
			? await selectReads(turn, undefined, options, signal, plan)
			: undefined;
	return async function* (request, step, context) {
		if (context?.purpose === "compaction") {
			const visible = plan.grants.flatMap(({ grant, result }) =>
				grant.aborted ? [] : [result],
			);
			const { view, messages } = modelInput(
				turn,
				request,
				context,
				plan.group,
				visible,
			);
			yield* model(view, step, messages);
			return;
		}
		step.throwIfAborted();
		if (plan.recheck) {
			yield { kind: "calls", calls: plan.recheck };
			return;
		}
		if (options.kind === "background") {
			yield delegate(turn, options, originalTools, plan.checklist);
			return;
		}
		let next = prepared;
		while (!next || next.kind === "continue") {
			const current = next;
			const active = current ? AbortSignal.any([step, current.access]) : step;
			try {
				active.throwIfAborted();
				const observations = current?.observations ?? [];
				const valid = await plan.previous.observe(
					observations,
					context?.history,
				);
				active.throwIfAborted();
				if (!valid) {
					yield unconfirmed(plan);
					return;
				}
				const { view, messages } = modelInput(
					turn,
					request,
					context,
					plan.group,
					observations,
					current?.advice,
				);
				for await (const reply of model(view, active, messages)) {
					active.throwIfAborted();
					if (!(await plan.previous.current())) {
						active.throwIfAborted();
						yield unconfirmed(plan);
						return;
					}
					if (reply.truncated || reply.kind === "progress") {
						yield reply;
						continue;
					}
					if (reply.kind === "calls") plan.previous.requested();
					next = await selectReads(turn, reply, options, signal, plan);
					break;
				}
			} catch (error) {
				if (!active.aborted) throw error;
			}
			step.throwIfAborted();
			if (current?.access.aborted && next === current) {
				plan.previous.retry();
				next = { kind: "calls", calls: current.retry() };
			}
			if (next === current) return;
		}
		yield next;
	};
}

export function selectTools(adapters: Adapters, choose: Choose): Adapters {
	const { engine, answers } = adapters;
	const unverified = new Set<string>();
	function selections(
		session: EngineSession | undefined,
		{ input, instructions, tools, runId }: Turn,
		signal: AbortSignal,
	) {
		const options = choose(
			structuredClone({ input, instructions, tools, runId }),
		);
		const verify = adapters.verifyResult.bind(adapters);
		const previous = trackSelections(
			session,
			verify,
			signal,
			adapters.store,
			async (result, tool) => {
				if (
					options?.kind !== "reads" ||
					!tools.some((entry) => isDeepStrictEqual(entry, tool)) ||
					!options.reads.some((entry) => isDeepStrictEqual(entry, tool))
				)
					return false;
				return options.current(result, signal);
			},
		);
		return { options, verify, previous };
	}
	const selected: Engine = async function* (turn, model, signal, session) {
		const original = session?.originalTools
			? { ...turn, tools: session.originalTools }
			: turn;
		const { group, rechecking, checkpoint } = restore(
			original,
			session?.checkpoint,
		);
		const retired = retiredSelections(session, turn.results);
		const expired = session && filePresentation(session)?.expired;
		const { options, verify, previous } = selections(session, turn, signal);
		const plan: Plan = {
			checklist: session && activeChecklists.get(session),
			verify,
			previous,
			group: group.filter((call) => {
				const latest = turn.results.findLast((result) =>
					sameRequest(result.call, call),
				);
				if (latest) return !retired.has(latest);
				if (expired?.size && options?.kind === "reads") {
					const prior = options.previous?.findLast(({ result }) =>
						sameRequest(result.call, call),
					);
					if (prior && expired.has(fingerprint(prior.result))) return false;
				}
				return true;
			}),
			replacements: [],
			repeated: [],
			grants: [],
		};
		const prepared = await selectedModel(
			turn,
			original.tools,
			model,
			options,
			signal,
			plan,
		);
		const next: Model = plan.checklist
			? async function* (turn, step, context) {
					for await (const reply of prepared(turn, step, context))
						yield context?.purpose === "compaction"
							? reply
							: (plan.checklist?.current()?.propose(reply) ?? reply);
				}
			: prepared;
		if (!engine && session?.checkHistory && !(await session.checkHistory())) {
			yield { kind: "candidate", text: unavailableFile };
			return;
		}
		for (;;) {
			let saved: Json | undefined;
			const inner: EngineSession = {
				checkpoint: structuredClone(checkpoint),
				checkHistory: session?.checkHistory,
				additionalInput: session?.additionalInput,
				save(value) {
					saved = structuredClone(value);
				},
			};
			if (session) filePresentation(session, inner);
			const outputs = engine
				? engine(turn, next, signal, inner)
				: next(turn, signal);
			for await (const output of outputs) {
				if (!engine && "truncated" in output && output.truncated)
					throw new Error("Model response cut short");
				const renewed: string[] = [];
				if (output.kind === "calls" && plan.group.length) {
					const evidence = renewal(plan, output.calls);
					if (evidence) {
						if (group.length === plan.group.length) renewed.push(...rechecking);
						if (renewed.includes(evidence)) plan.unconfirmed = true;
						else renewed.push(evidence);
					}
				}
				if (plan.unconfirmed && output.kind !== "progress") {
					if (session) session.candidateAccess = undefined;
					unverified.add(turn.runId);
					try {
						yield unconfirmed(plan);
					} finally {
						unverified.delete(turn.runId);
					}
					return;
				}
				if (session && output.kind === "calls") {
					if (plan.group.length) {
						session.save({
							engine: "selection",
							runId: turn.runId,
							group: plan.group,
							...(renewed.length ? { rechecking: renewed } : {}),
							position: turn.results.length,
							binding: binding(
								original,
								plan.group,
								output.calls,
								turn.results.length,
								renewed,
							),
							...(saved === undefined ? {} : { inner: saved }),
						});
					} else if (saved !== undefined) session.save(saved);
				}
				if (session && output.kind === "candidate") {
					session.candidateAccess = plan.access;
					session.candidateEvidence = plan.evidence;
				}
				yield output;
				if (output.kind !== "progress") break;
			}
			signal.throwIfAborted();
			if (!plan.access?.aborted || !plan.retry) return;
			plan.previous.retry();
			plan.recheck = plan.retry();
			plan.access = undefined;
		}
	};
	selected.compaction = engine?.compaction;
	provideReads(
		selected,
		async (turn, signal) => {
			const history = await suppliedReads(engine, turn, signal);
			const { options, previous } = selections(undefined, turn, signal);
			return async (key) => {
				const prior =
					options?.kind === "reads" &&
					options.previous?.find(
						({ result }) => fingerprint(result) === key.digest,
					);
				if (prior) {
					const grant = await previous.access(prior.result, prior.tool);
					if (!grant || !(await grant.allowed(prior.result))) return;
				}
				return key.external ? previous.external(key) : history?.(key);
			};
		},
		(turn, signal) => {
			const { options, previous } = selections(undefined, turn, signal);
			return async (result, tool) => {
				if (
					options?.kind !== "reads" ||
					!options.reads.some((entry) => isDeepStrictEqual(entry, tool))
				)
					return true;
				if (options.refresh && result.runId !== turn.runId) return false;
				const grant = await previous.access(result, tool);
				return !!grant && (await grant.allowed(result));
			};
		},
		async (turn, signal, references, matches) => {
			const { options, verify, previous } = selections(undefined, turn, signal);
			if (
				options?.kind !== "reads" ||
				options.refresh ||
				!options.previous?.length
			)
				return [];
			const results: ToolResult[] = [];
			const requested = new Set(references);
			for (const item of options.previous) {
				const digest = fingerprint(item.result);
				if (!requested.delete(digest)) continue;
				const current = options.previous.findLast((entry) =>
					matches(item.result, entry.result),
				);
				const result = structuredClone(item.result);
				if (
					!isDeepStrictEqual(current, item) ||
					!(await verifiedObservation(turn, result, verify, signal))
				)
					continue;
				const grant = await previous.access(result, item.tool);
				if (
					grant &&
					(await grant.allowed(result)) &&
					(await previous.observe([result]))
				)
					results.push(result);
			}
			return results;
		},
	);
	selected.validate = (state) => {
		const { group, checkpoint } = restore(
			state,
			state.checkpoint,
			state.pending,
		);
		engine?.validate?.(group.length ? { ...state, checkpoint } : state);
	};
	return {
		...adapters,
		engine: selected,
		answers: answers && {
			subjects: (turn) =>
				unverified.has(turn.runId) ? [] : answers.subjects(turn),
			claims: (text, turn) => answers.claims(text, turn),
			inspectDelivery: answers.inspectDelivery?.bind(answers),
			correct: answers.correct?.bind(answers),
		},
	};
}
