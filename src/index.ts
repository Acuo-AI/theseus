import {
	checkDeliveries,
	priorFacts,
	type CheckedPolicy,
	type Deliverable,
	type DeliveryCheck,
	type DeliveryEvidence,
} from "./deliverables.ts";
export type { Deliverable, DeliveryEvidence } from "./deliverables.ts";
import { activeInspection, measuredModel } from "./inspection.ts";
import { harnessStores } from "./validation.ts";
import { pendingProjection, projectMessages } from "./preferences.ts";
import {
	afterEdits,
	answerReads,
	type AnswerStore,
	currentReads,
	fileView,
	historyReads,
	noteInputs,
	observedReads,
	recordBatch,
	type Replay,
	readHistory,
	proposalInput,
	resolvedTarget,
	restoredReads,
	saveReads,
	saveInputs,
	unavailableFile,
} from "./file-evidence.ts";
import { isDeepStrictEqual } from "node:util";

export function collectText(chunks: readonly string[]): string {
	return chunks.join("");
}

export const protocolVersion = 1;

export type Json =
	string | number | boolean | null | Json[] | { [key: string]: Json };
type Fields = { [key: string]: Json };
type Identity = { version: typeof protocolVersion; runId: string };
type Position = Identity & { revision: number };

export type Tool = { name: string; description: string; schema: Fields };
export type ToolCall = { id: string; name: string; arguments: Fields };
export type ToolResult = {
	runId: string;
	call: ToolCall;
	outcome:
		| { kind: "value"; value: Json }
		| { kind: "effect"; receipt: Fields }
		| { kind: "denied" | "failed"; reason: string };
};
export type Request = { input: string; instructions: string; tools: Tool[] };
export type Command =
	| (Identity & Request & { kind: "start" })
	| (Position & { kind: "cancel" | "suspend" | "resume" })
	| (Position & { kind: "results"; results: ToolResult[] });

export type Proposal =
	| { kind: "progress"; text: string }
	| { kind: "calls"; calls: ToolCall[] }
	| { kind: "candidate"; text: string };

export type Event = Position &
	(
		| Proposal
		| { kind: "started" | "suspended" | "cancelled" }
		| { kind: "resumed"; pending: ToolCall[] }
		| { kind: "accepted"; results: ToolResult[] }
	);
export type Turn = Identity & Request & { results: ToolResult[] };
export type RunState = Turn &
	Position & {
		status: "running" | "waiting" | "suspended" | "cancelled" | "answered";
		pending: ToolCall[];
		candidate?: string;
		fileBatches?: string[][];
		fileInputs?: {
			first: string;
			reads: string[];
			previous?: {
				runId: string;
				callId: string;
				digest: string;
				external?: true;
			}[];
			repeated?: { id: string; original: string }[];
		}[];
		fileTargets?: { id: string; target: string }[];
		fileDependencies?: {
			runId: string;
			callId: string;
			digest: string;
			position: number;
			external?: true;
			target?: string;
			parents?: string[];
		}[];
		deliveries?: DeliveryCheck[];
		checkpoint?: Json;
	};
type Awaitable<T> = T | Promise<T>;
export interface Store {
	load(runId: string): Awaitable<RunState | undefined>;
	commit(state: RunState, previousRevision: number): Awaitable<boolean>;
}
export type ModelMessage = {
	role: "system" | "user" | "assistant" | "tool";
	content: string;
	callId?: string;
	calls?: ToolCall[];
	reasoning?: string;
};
export type ModelContext = {
	messages: ModelMessage[];
	history?: ModelMessage[];
	preferences?: {
		saved: string[];
		conversation: string[];
		memories: string[];
		reminders?: string[];
	};
	temporary?: string[];
	purpose: "conversation" | "compaction";
	toolChoice: "auto" | "none";
	contextTokens: number;
	outputTokens: number;
};
export type ModelReply = Proposal & {
	truncated?: boolean;
	reasoning?: string;
	text?: string;
};
export type Model = (
	turn: Turn,
	signal: AbortSignal,
	context?: ModelContext,
) => AsyncIterable<ModelReply>;
export interface Compaction {
	contextTokens: number;
	outputTokens: number;
	summarize(messages: ModelMessage[], signal: AbortSignal): Promise<string>;
}
export interface EngineSession {
	candidateAccess?: AbortSignal;
	candidateEvidence?: ToolResult[];
	checkHistory?(messages?: ModelMessage[]): Promise<boolean>;
	checkpoint?: Json;
	additionalInput?: readonly string[];
	originalTools?: Tool[];
	save(checkpoint: Json): void;
}
export interface Engine {
	(
		turn: Turn,
		model: Model,
		signal: AbortSignal,
		session?: EngineSession,
	): AsyncIterable<Proposal>;
	validate?(state: RunState): void;
	compaction?(model: Model): Compaction;
}
export type FactSource =
	| { document: string; value: string }
	| { callId: string; runId?: string; path?: string[] };
export type AnswerSubject =
	| Deliverable
	| { kind: "fact"; label: string; sources: FactSource[] }
	| { kind: "action"; label: string; callId?: string };
export type AnswerClaim =
	| { kind: "value"; label: string; value: string }
	| {
			kind:
				| "conflict"
				| "missing"
				| "completed"
				| "draft"
				| "failed"
				| "denied"
				| "unconfirmed";
			label: string;
	  };
export interface AnswerPolicy {
	inspectDelivery?(
		target: Deliverable,
		turn: Turn,
		signal: AbortSignal,
	): Awaitable<DeliveryEvidence | undefined>;
	subjects(turn: Turn): AnswerSubject[];
	claims(text: string, turn: Turn): AnswerClaim[] | undefined;
	correct?(
		input: { turn: Turn; draft: string; evidence: AnswerClaim[] },
		signal: AbortSignal,
	): Awaitable<string | undefined>;
}
export interface Adapters {
	answers?: AnswerPolicy;
	store: Store;
	model: Model;
	engine?: Engine;
	verifyResult(
		result: ToolResult,
		history?: { followingEdits: ToolCall[]; followingReads?: ToolCall[] },
	): Awaitable<boolean>;
}

function requireValid(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new Error(reason);
}

function copy<T>(value: T): T {
	const decoded = JSON.parse(JSON.stringify(value));
	requireValid(isDeepStrictEqual(value, decoded), "Use JSON-compatible data");
	return decoded;
}

function object(value: unknown): value is Fields {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function identifier(value: unknown) {
	return typeof value === "string" && value.trim().length > 0;
}

function checkVersion(value: Identity) {
	requireValid(
		value?.version === protocolVersion,
		`Unsupported contract version. Use version ${protocolVersion}.`,
	);
	requireValid(identifier(value.runId), "Provide a run ID");
}

function checkRequest(request: Request) {
	requireValid(
		typeof request.input === "string" &&
			typeof request.instructions === "string" &&
			Array.isArray(request.tools),
		"Provide input, instructions and tools",
	);
	const seen = new Set<string>();
	for (const tool of request.tools) {
		requireValid(
			identifier(tool?.name) &&
				typeof tool.description === "string" &&
				object(tool.schema) &&
				!seen.has(tool.name),
			"Describe each available tool once",
		);
		seen.add(tool.name);
	}
}

function checkCalls(tools: Tool[], calls: ToolCall[]) {
	const names = new Set(tools.map((tool) => tool.name));
	const ids = new Set<string>();
	for (const call of calls) {
		requireValid(
			identifier(call?.id) && !ids.has(call.id),
			"Each call needs a unique ID",
		);
		requireValid(
			names.has(call.name) && object(call.arguments),
			"Use an available tool and an argument object",
		);
		ids.add(call.id);
	}
}

function checkOutcome(result: ToolResult, runId: string) {
	requireValid(result?.runId === runId, "Result belongs to another run");
	const outcome = result.outcome;
	switch (outcome?.kind) {
		case "value":
			requireValid(Object.hasOwn(outcome, "value"), "Supply the tool value");
			break;
		case "effect":
			requireValid(
				object(outcome.receipt) && Object.keys(outcome.receipt).length > 0,
				"Supply the host receipt",
			);
			break;
		case "failed":
		case "denied":
			requireValid(identifier(outcome.reason), "Supply the reason");
			break;
		default:
			throw new Error("Unrecognized tool outcome");
	}
}

function checkState(state: RunState, id: string) {
	checkVersion(state);
	checkRequest(state);
	requireValid(
		state.runId === id &&
			Number.isSafeInteger(state.revision) &&
			state.revision > 0,
		"Invalid stored run or revision",
	);
	requireValid(
		Array.isArray(state.pending) && Array.isArray(state.results),
		"Invalid stored calls",
	);
	for (const result of state.results) checkOutcome(result, id);
	if (state.fileBatches !== undefined)
		requireValid(
			Array.isArray(state.fileBatches) &&
				state.fileBatches.every(
					(batch) =>
						Array.isArray(batch) && batch.length > 0 && batch.every(identifier),
				),
			"Invalid saved file batches",
		);
	if (state.fileDependencies !== undefined)
		requireValid(
			Array.isArray(state.fileDependencies) &&
				state.fileDependencies.every(
					(key) =>
						key &&
						identifier(key.runId) &&
						identifier(key.callId) &&
						typeof key.digest === "string" &&
						(key.external === undefined || key.external === true) &&
						(key.parents === undefined ||
							(Array.isArray(key.parents) &&
								key.parents.every(
									(digest) =>
										typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest),
								))) &&
						(key.target === undefined ||
							(typeof key.target === "string" &&
								/^[0-9a-f]{64}$/.test(key.target))) &&
						/^[0-9a-f]{64}$/.test(key.digest) &&
						Number.isSafeInteger(key.position) &&
						key.position >= 0 &&
						key.position < state.results.length + state.pending.length,
				),
			"Invalid saved file records",
		);
	if (state.fileTargets !== undefined)
		requireValid(
			Array.isArray(state.fileTargets) &&
				state.fileTargets.every(
					(entry) =>
						entry &&
						identifier(entry.id) &&
						typeof entry.target === "string" &&
						/^[0-9a-f]{64}$/.test(entry.target),
				),
			"Invalid saved file targets",
		);
	if (state.fileInputs !== undefined)
		requireValid(
			Array.isArray(state.fileInputs) &&
				state.fileInputs.every(
					(input) =>
						input &&
						identifier(input.first) &&
						Array.isArray(input.reads) &&
						input.reads.every(identifier) &&
						(input.previous === undefined ||
							(Array.isArray(input.previous) &&
								input.previous.every(
									(key) =>
										key &&
										identifier(key.runId) &&
										identifier(key.callId) &&
										(key.external === undefined || key.external === true) &&
										typeof key.digest === "string" &&
										/^[0-9a-f]{64}$/.test(key.digest),
								))) &&
						(input.repeated === undefined ||
							(Array.isArray(input.repeated) &&
								input.repeated.every(
									(pair) =>
										pair && identifier(pair.id) && identifier(pair.original),
								))),
				),
			"Invalid saved file inputs",
		);
	checkCalls(state.tools, [
		...state.results.map((r) => r.call),
		...state.pending,
	]);
	requireValid(
		["running", "waiting", "suspended", "answered", "cancelled"].includes(
			state.status,
		),
		"Unknown run status",
	);
	requireValid(
		state.status === "answered"
			? typeof state.candidate === "string"
			: state.candidate === undefined,
		"Inconsistent answer",
	);
	if (state.status === "waiting")
		requireValid(state.pending.length > 0, "No saved calls");
	if (state.status === "running" || state.status === "answered")
		requireValid(!state.pending.length, "Unresolved calls");
}

async function verifyResults(
	results: ToolResult[],
	verify: Adapters["verifyResult"],
	pending: ToolCall[] = [],
) {
	const targets: NonNullable<RunState["fileTargets"]> = [];
	for (const [index, result] of results.entries()) {
		const done = activeInspection()?.verifying();
		try {
			const history = readHistory(result, () => [
				...results.slice(index + 1),
				...pending.map((call) => ({ call })),
			]);
			const original = pending.length
				? proposalInput(result, pending)
				: copy(result);
			requireValid(
				(await verify(original, history)) === true,
				"Host could not verify the result",
			);
			const target = resolvedTarget(original.call);
			if (
				target &&
				result.call.arguments.select === undefined &&
				result.call.arguments.reference === undefined
			)
				targets.push({ id: result.call.id, target });
		} finally {
			done?.();
		}
	}
	return targets;
}

async function transition(
	command: Command,
	current: RunState | undefined,
	verify: Adapters["verifyResult"],
): Promise<[RunState, Event]> {
	const { version, runId } = command;
	if (command.kind === "start") {
		requireValid(current === undefined, "Run already exists");
		checkRequest(command);
		const { input, instructions, tools } = command;
		const position = { version, runId, revision: 1 };
		return [
			{
				...position,
				input,
				instructions,
				tools,
				pending: [],
				results: [],
				status: "running",
			},
			{ ...position, kind: "started" },
		];
	}
	requireValid(current, "Run not found");
	requireValid(
		command.revision === current.revision,
		"Stale revision. Reload this run.",
	);
	requireValid(
		current.status !== "answered" && current.status !== "cancelled",
		"Run finished",
	);
	const position = { version, runId, revision: current.revision + 1 };
	const next = { ...current, ...position };
	switch (command.kind) {
		case "suspend":
			requireValid(current.status !== "suspended", "Run already suspended");
			return [
				{ ...next, status: "suspended" },
				{ ...position, kind: "suspended" },
			];
		case "resume":
			requireValid(
				current.status === "suspended",
				"Suspend the run before resuming it",
			);
			if (current.checkpoint !== undefined) {
				const targets = await verifyResults(
					current.results,
					verify,
					current.pending,
				);
				if (targets.length) next.fileTargets = targets;
			}
			return [
				{ ...next, status: next.pending.length ? "waiting" : "running" },
				{ ...position, kind: "resumed", pending: next.pending },
			];
		case "cancel":
			return [
				{ ...next, status: "cancelled" },
				{ ...position, kind: "cancelled" },
			];
		case "results": {
			const { results } = command;
			requireValid(
				current.status === "waiting" &&
					Array.isArray(results) &&
					results.length === current.pending.length,
				"Return one result per pending call",
			);
			for (const [index, result] of results.entries()) {
				checkOutcome(result, runId);
				requireValid(
					isDeepStrictEqual(result.call, current.pending[index]),
					"Match the original calls in order, including their arguments",
				);
			}
			const targets = await verifyResults(results, verify);
			if (targets.length)
				next.fileTargets = [...(next.fileTargets ?? []), ...targets];
			return [
				{
					...next,
					status: "running",
					...recordBatch(current, results),
					results: [...next.results, ...results],
					pending: [],
				},
				{ ...position, kind: "accepted", results },
			];
		}
		default:
			throw new Error("Unknown run command");
	}
}

function factValue(source: FactSource, results: ToolResult[]) {
	if ("document" in source) {
		requireValid(identifier(source.document), "Identify the supplied document");
		return source.value;
	}
	const matches = results.filter(
		(r) =>
			r.call.id === source.callId &&
			(source.runId === undefined || r.runId === source.runId),
	);
	if (matches.length !== 1) return;
	const [result] = matches;
	if (result?.outcome.kind !== "value") return;
	let value: Json = result.outcome.value;
	for (const key of source.path ?? []) {
		if (
			value === null ||
			typeof value !== "object" ||
			!Object.hasOwn(value, key)
		)
			return;
		if (Array.isArray(value)) {
			if (!/^(0|[1-9][0-9]*)$/.test(key)) return;
			value = value[Number(key)];
		} else value = value[key];
	}
	if (["string", "boolean", "number"].includes(typeof value))
		return String(value);
}

function establish(
	subject: Exclude<AnswerSubject, Deliverable>,
	results: ToolResult[],
): AnswerClaim {
	const { label } = subject;
	requireValid(identifier(label), "Name the subject of the answer");
	if (subject.kind === "action") {
		const outcome = results.find((r) => r.call.id === subject.callId)?.outcome;
		switch (outcome?.kind) {
			case "effect":
				return { label, kind: "completed" };
			case "denied":
			case "failed":
				return { label, kind: outcome.kind };
			default:
				return { label, kind: "unconfirmed" };
		}
	}
	const values = new Set(
		subject.sources
			.map((s) => factValue(s, results))
			.filter((v): v is string => identifier(v)),
	);
	if (values.size === 1) return { label, kind: "value", value: [...values][0] };
	return { label, kind: values.size ? "conflict" : "missing" };
}

function describeClaim(claim: AnswerClaim) {
	const { label } = claim;
	const subject = label.replace(/^The /, "the ");
	switch (claim.kind) {
		case "value":
			return `${label} is ${claim.value}.`;
		case "conflict":
			return `The sources disagree about ${subject}.`;
		case "missing":
			return `I can’t determine ${subject}.`;
		case "draft":
			return `I verified a draft. I can’t confirm the request to ${label}.`;
		case "completed":
			return `The request to ${label} succeeded.`;
		case "denied":
			return `Permission to ${label} was denied.`;
		case "failed":
			return `The request to ${label} failed.`;
		case "unconfirmed":
			return `I can’t confirm the request to ${label}.`;
	}
}

async function reconcile(
	policy: CheckedPolicy,
	turn: Turn,
	draft: string,
	signal: AbortSignal,
	facts: ToolResult[],
	current?: () => Promise<boolean>,
) {
	if (current && !(await current()))
		return { text: unavailableFile, deliveries: [] };
	const subjects = structuredClone(policy.subjects(copy(turn)));
	if (!subjects.length) return { text: draft, deliveries: [] };
	let deliveries = await checkDeliveries(policy, subjects, turn, signal);
	if (deliveries.length && current && !(await current()))
		return { text: unavailableFile, deliveries };
	function checked() {
		let index = 0;
		return subjects.map(
			(s): AnswerClaim =>
				s.kind === "deliverable"
					? { kind: deliveries[index++].verdict, label: s.label }
					: establish(s, s.kind === "fact" ? facts : turn.results),
		);
	}
	let evidence = checked();
	function supported(text: string) {
		try {
			const claims = policy.claims(text, copy(turn));
			if (claims?.length !== evidence.length) return false;
			const remaining = [...evidence];
			for (const claim of claims) {
				const index = remaining.findIndex((entry) =>
					isDeepStrictEqual(entry, claim),
				);
				if (index < 0) return false;
				remaining.splice(index, 1);
			}
			return true;
		} catch {
			return false;
		}
	}
	const observation = activeInspection();
	function describe(result: "supported" | "corrected" | "fallback") {
		const uncertain = evidence.find(
			({ kind }) =>
				kind === "conflict" || kind === "missing" || kind === "unconfirmed",
		)?.kind;
		observation?.evidence(
			uncertain === "conflict" ||
				uncertain === "missing" ||
				uncertain === "unconfirmed"
				? uncertain
				: result,
		);
	}
	if (supported(draft)) {
		describe("supported");
		return { text: draft, deliveries };
	}
	if (policy.correct) {
		signal.throwIfAborted();
		if (current && !(await current()))
			return { text: unavailableFile, deliveries };
		let revised: string | undefined;
		try {
			const correct = () =>
				policy.correct?.(copy({ turn, draft, evidence }), signal);
			revised = observation
				? await observation.correct(correct, signal)
				: await correct();
		} catch {
			signal.throwIfAborted();
		}
		if (current && !(await current()))
			return { text: unavailableFile, deliveries };
		if (deliveries.length) {
			deliveries = await checkDeliveries(policy, subjects, turn, signal);
			if (current && !(await current()))
				return { text: unavailableFile, deliveries };
			evidence = checked();
		}
		if (typeof revised === "string" && revised.trim() && supported(revised)) {
			describe("corrected");
			return { text: revised, deliveries };
		}
	}
	describe("fallback");
	return { text: evidence.map(describeClaim).join(" "), deliveries };
}

function finish(
	state: RunState,
	proposal: Exclude<Proposal, { kind: "progress" }>,
): [RunState, Event] {
	const position = {
		version: state.version,
		runId: state.runId,
		revision: state.revision + 1,
	};
	if (proposal.kind === "calls") {
		const { calls } = proposal;
		requireValid(
			Array.isArray(calls) && calls.length,
			"Propose at least one call",
		);
		checkCalls(state.tools, [
			...state.results.map((result) => result.call),
			...calls,
		]);
		return [
			{ ...state, ...position, status: "waiting", pending: calls },
			{ ...position, kind: "calls", calls },
		];
	}
	requireValid(
		proposal.kind === "candidate" && typeof proposal.text === "string",
		"Provide a candidate answer or calls",
	);
	return [
		{ ...state, ...position, status: "answered", candidate: proposal.text },
		{ ...position, kind: "candidate", text: proposal.text },
	];
}

const direct: Engine = async function* (turn, model, signal) {
	for await (const output of model(turn, signal)) {
		requireValid(!output.truncated, "Model response cut short");
		yield output;
	}
};

export function createHarness({
	answers,
	store,
	model: source,
	engine = direct,
	verifyResult,
}: Adapters) {
	const model = measuredModel(source);
	const active = new Map<
		string,
		{ revision: number; controller: AbortController }
	>();

	function commit(state: RunState) {
		return store.commit(copy(state), state.revision - 1);
	}

	async function* run(
		input: Command,
		visible?: () => ReadonlySet<string>,
	): AsyncGenerator<Event, void> {
		checkVersion(input);
		const command = copy(input);
		const { runId, version } = command;
		const saved = await store.load(runId);
		if (saved !== undefined) checkState(saved, runId);
		if (saved && (command.kind === "results" || command.kind === "resume"))
			engine.validate?.(copy(saved));
		const [state, event] = await transition(
			command,
			saved === undefined ? undefined : copy(saved),
			verifyResult,
		);
		requireValid(await commit(state), "Stale revision. Reload this run.");
		const prior = active.get(runId);
		if (prior && prior.revision >= state.revision) return;
		const controller = new AbortController();
		const { signal } = controller;
		async function current(position: Position) {
			const latest = await store.load(position.runId);
			if (latest !== undefined) checkVersion(latest);
			const matches =
				latest?.runId === position.runId &&
				latest.revision === position.revision;
			if (!matches) controller.abort();
			return matches;
		}
		const { revision, input: prompt, instructions, tools, results } = state;
		active.set(runId, { revision, controller });
		prior?.controller.abort();
		try {
			if (!(await current(state)) || signal.aborted) return;
			if (state.status !== "running") {
				active.delete(runId);
				yield copy(event);
				return;
			}
			yield copy(event);
			if (!(await current(state)) || signal.aborted) return;
			const turn = copy({
				version,
				runId,
				input: prompt,
				instructions,
				tools,
				results,
			});
			let checkpoint: Json | undefined;
			const session: EngineSession = {
				checkpoint:
					state.checkpoint === undefined ? undefined : copy(state.checkpoint),
				save(value) {
					checkpoint = copy(value);
				},
			};
			function currentTurn(request: Turn) {
				if (!visible) return request;
				const names = visible();
				return {
					...request,
					tools: request.tools.filter(({ name }) => names.has(name)),
				};
			}
			if (visible) session.originalTools = copy(turn.tools);
			const files = fileView(state, session);
			const { retired } = files;
			let dependencies = [...(state.fileDependencies ?? [])];
			let carried: (Replay | undefined)[] = dependencies.map(() => undefined);
			if (dependencies.length)
				session.checkHistory = async (messages) => {
					({ dependencies, carried } = await restoredReads(
						dependencies,
						messages,
						results,
						files,
						session,
					));
					const check = currentReads(
						[],
						verifyResult,
						signal,
						true,
						undefined,
						carried,
					);
					return !check || check();
				};
			let history: ReturnType<typeof historyReads>;
			const source: Model = (request, step, context) => {
				const project = pendingProjection(runId, store);
				if (project) {
					request = { ...request, input: project(request.input) };
					if (context)
						context = {
							...context,
							messages: projectMessages(context.messages, project),
						};
				}
				const view = afterEdits(
					currentTurn(request),
					context,
					retired,
					files.obsolete,
					files.comparison,
				);
				noteInputs(files.inputs, view.turn);
				if (context?.purpose === "conversation") {
					if (history?.reads.length) {
						saveReads(dependencies, results.length, history);
						carried.push(...history.reads);
					}
					history = historyReads(context.history);
				}
				const replies = model(files.present(view.turn), step, view.context);
				return retired.size ? files.renew(replies) : replies;
			};
			for await (const output of engine(
				currentTurn(turn),
				source,
				signal,
				session,
			)) {
				if (!(await current(state)) || signal.aborted) return;
				let proposal = copy(output);
				const observed = observedReads(session);
				const required = [...carried, ...observed];
				if (proposal.kind !== "candidate") {
					const currentHistory = currentReads(
						results.filter((result) => !retired.has(result)),
						verifyResult,
						signal,
						true,
						history,
						required,
					);
					if (
						currentHistory &&
						!(await currentHistory(
							proposal.kind === "calls" ? proposal.calls : undefined,
						))
					)
						proposal = { kind: "candidate", text: unavailableFile };
					if (signal.aborted) return;
				}
				if (proposal.kind === "progress") {
					requireValid(
						typeof proposal.text === "string",
						"Provide progress text",
					);
					yield {
						version,
						runId,
						revision,
						kind: "progress",
						text: proposal.text,
					};
					if (!(await current(state)) || signal.aborted) return;
					continue;
				}
				let deliveries: DeliveryCheck[] = [];
				if (
					proposal.kind === "candidate" &&
					typeof proposal.text === "string" &&
					!session.candidateAccess?.aborted
				) {
					const view = files.present(
						afterEdits(
							{
								version,
								runId,
								input: state.input,
								instructions: state.instructions,
								tools: state.tools,
								results: state.results,
							},
							undefined,
							retired,
						).turn,
					);
					const policy: CheckedPolicy | undefined = answers;
					const earlier = (policy?.[priorFacts]?.() ?? []).filter(
						files.eligible,
					);
					const facts = [...earlier, ...view.results];
					const checkFiles = currentReads(
						[...facts, ...(session.candidateEvidence ?? [])],
						verifyResult,
						signal,
						true,
						history,
						required,
					);
					if (policy) {
						const answer = await reconcile(
							policy,
							view,
							proposal.text,
							signal,
							facts,
							checkFiles,
						);
						proposal.text = answer.text;
						deliveries = answer.deliveries;
						if (signal.aborted || !(await current(state))) return;
					}
					if (checkFiles && !(await checkFiles())) {
						activeInspection()?.evidence("missing");
						proposal.text = unavailableFile;
					}
					if (signal.aborted) return;
				}
				if (proposal.kind === "candidate" && session.candidateAccess?.aborted)
					continue;
				const [next, update] = finish(state, proposal);
				const delivery: AnswerStore = store;
				if (next.status === "waiting") {
					saveInputs(next, files);
					saveReads(dependencies, results.length, history);
					saveReads(dependencies, results.length, { reads: observed });
					if (dependencies.length) next.fileDependencies = dependencies;
					else delete next.fileDependencies;
				} else if (
					delivery[answerReads] &&
					next.candidate !== unavailableFile
				) {
					saveReads(delivery[answerReads], results.length, history);
					saveReads(delivery[answerReads], results.length, { reads: observed });
				}
				if (deliveries.length) next.deliveries = deliveries;
				if (next.status === "waiting" && checkpoint !== undefined)
					next.checkpoint = checkpoint;
				else delete next.checkpoint;
				if (!(await commit(next))) controller.abort();
				else if ((await current(next)) && !signal.aborted) yield update;
				return;
			}
			if (await current(state))
				throw new Error("Engine stopped before proposing calls or an answer");
		} catch (error) {
			if (!signal.aborted) throw error;
		} finally {
			if (active.get(runId)?.controller === controller) active.delete(runId);
		}
	}
	const harness = {
		run,
		...(engine.compaction && { compaction: engine.compaction(model) }),
	};
	harnessStores.set(harness, store);
	return harness;
}
