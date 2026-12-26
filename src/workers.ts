import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assignmentFactory } from "./assignment-host.ts";
import { createAssignment } from "./assignments.ts";
import {
	inputsFor,
	savedInput,
	saveWorkerInputs,
	visibleInputs,
	workerChecks,
	type WorkerStore,
} from "./worker-inputs.ts";
import type {
	AssignmentCommand,
	AssignmentEvent,
	AssignmentOptions,
	AssignmentState,
	Delivery,
} from "./assignments.js";
import { visibleMessages } from "./engine-history.ts";
import {
	actionOnly,
	actionRecord,
	currentReads,
	fileView,
	historyReads,
	historySource,
	isFileRead,
	recordedAction,
	referenceFor,
	retainHistory,
	suppliedReads,
	unavailableFile,
} from "./file-evidence.ts";
import type {
	Json,
	Model,
	ModelContext,
	ModelMessage,
	RunState,
	Store,
	ToolResult,
} from "./index.js";
import type { ConversationQueue } from "./queue.js";
import type { PendingEvent, RecoveryJournal, ToolRequest } from "./tools.js";

export type ParentRequest = ToolRequest & { sessionId: string };
type Recovery = NonNullable<AssignmentOptions["recovery"]>;
type WorkerTurn = Parameters<AssignmentOptions["model"]>[0] & {
	history: ModelMessage[];
	sessionId: string;
};

export type WorkerOptions = Omit<
	AssignmentOptions,
	"store" | "model" | "recovery"
> & {
	parent?: ParentRequest;
	connection?: Json;
	recovery?: Omit<Recovery, "journal"> & { journal?: RecoveryJournal };
	model(
		turn: WorkerTurn,
		signal: AbortSignal,
		context?: ModelContext,
	): ReturnType<Model>;
};

type Session = {
	id: string;
	requests: ConversationQueue;
	journal: RecoveryJournal;
	forRun(id: string): AssignmentState | undefined;
	history(
		messages: ModelMessage[] | undefined,
		signal: AbortSignal,
		current: (state: AssignmentState) => Promise<boolean>,
	): Promise<{
		messages: ModelMessage[];
		history: Pick<RunState, "runId" | "revision">[];
	}>;
	recordModel(runId: string, context: ModelContext): void;
	parent(id: string): ParentRequest | undefined;
	visible(runId: string): RunState["status"] | undefined;
};
type Inputs = NonNullable<ReturnType<typeof inputsFor>>;

type Answer = Extract<
	AssignmentEvent | Delivery,
	{ kind: "candidate" | "saved" }
>;
type Scoped<T> = T & { sessionId: string };
type Sharing = {
	parent: ParentRequest;
	answer: string;
	result?: ToolResult;
};
type Grant =
	| {
			access: AbortSignal;
			outcome: Extract<ToolResult["outcome"], { kind: "value" | "effect" }>;
	  }
	| undefined;

function evidence(saved: AssignmentState) {
	const files = fileView(saved.current);
	const hidden = new Set(saved.proposal?.withheld);
	return [
		...(saved.proposal?.evidence ?? []),
		...(saved.proposal?.retained ?? saved.current.results),
	].flatMap((result) => {
		if (
			files.eligible(result) &&
			(!hidden.size || !hidden.has(referenceFor(result).digest))
		)
			return [result];
		return actionRecord(result) ? [actionOnly(result)] : [];
	});
}

export function bindWorker(
	session: Session,
	{
		assignmentId,
		parent,
		connection,
		model,
		recovery,
		engine,
		applies,
		verifyResult,
		answers,
	}: WorkerOptions,
) {
	const { requests } = session;
	const recipient = parent && {
		sessionId: parent.sessionId,
		runId: parent.runId,
		call: structuredClone(parent.call),
	};
	const journal = recovery?.journal ?? session.journal;
	function owns(event: object) {
		return !("sessionId" in event) || event.sessionId === session.id;
	}
	function checkSession(event: object) {
		if (!owns(event))
			throw new Error("Use the worker that received this request.");
	}
	function scoped<T>(event: T): Scoped<T> {
		return { ...event, sessionId: session.id };
	}
	function load() {
		const saved = requests.load(assignmentId);
		if (
			saved &&
			recipient &&
			!isDeepStrictEqual(recipient, session.parent(assignmentId))
		)
			throw new Error("Open this assignment with its original parent request.");
		return saved;
	}
	async function verified(results: ToolResult[]) {
		for (const result of results) {
			if (
				(await verifyResult(structuredClone(recordedAction(result)))) !== true
			)
				return false;
		}
		return true;
	}
	async function requireAccess(results: ToolResult[]) {
		if (!(await verified(results)))
			throw new Error(
				"Check access to the worker's saved results before continuing.",
			);
	}
	const adapters = {
		engine,
		applies,
		verifyResult,
		answers,
		recovery: recovery && { ...recovery, journal },
	};

	function checking(messages?: ModelMessage[]) {
		const checked = new Map<string, boolean>();
		const resolve = historySource(messages);
		async function history(saved: AssignmentState): Promise<boolean> {
			const { runId, status, version, revision, candidate } = saved.current;
			if (status !== "answered" || candidate === undefined) return false;
			if (checked.has(runId)) return checked.get(runId) === true;
			checked.set(runId, false);
			if (resolve) {
				for (const result of evidence(saved)) {
					if (!isFileRead(result)) continue;
					const reads = await resolve(referenceFor(result));
					if (!reads?.length) return false;
					for (const read of reads) {
						if (!(await read.allowed(structuredClone(read.result))))
							return false;
					}
				}
			}
			const store: WorkerStore = {
				load: requests.load,
				commit: () => false,
				[workerChecks]: { current, available },
			};
			const prior = createAssignment({
				...adapters,
				assignmentId: saved.assignmentId,
				store,
				model,
			});
			const valid = await prior
				.isCurrent({
					assignmentId: saved.assignmentId,
					kind: "saved",
					runId,
					version,
					revision,
					text: candidate,
				})
				.catch(() => false);
			checked.set(runId, valid);
			return valid;
		}
		async function earlier(inputs?: Inputs) {
			for (const { runId, revision } of inputs?.history ?? []) {
				const prior = session.forRun(runId);
				if (!prior || prior.revision !== revision || !(await history(prior)))
					return false;
			}
			return true;
		}
		function shown(state: RunState, { call, outcome }: ToolResult) {
			const allowed = recovery?.mayShowResult;
			return (
				outcome.kind !== "value" ||
				!allowed ||
				state.tools.some((tool) => tool.name === call.name && allowed(tool))
			);
		}
		async function current(saved: AssignmentState): Promise<boolean> {
			const state = saved.current;
			if (state.candidate === unavailableFile) return true;
			const results = evidence(saved);
			if (
				(state.pending.length || state.status === "answered") &&
				!(await permitted(
					saved,
					inputsFor(state, state.pending[0]?.id),
					results,
				))
			)
				return false;
			for (const result of results) {
				if (
					!shown(state, result) ||
					(!isFileRead(result) && !(await verified([result])))
				)
					return false;
				if (state.status === "running" && !(await available(saved, result)))
					return false;
			}
			return true;
		}
		const admitted = new Map<ToolResult, boolean>();
		const accepted = new Map<ToolResult, Promise<boolean>>();
		function authentic(result: ToolResult) {
			let check = accepted.get(result);
			if (!check) {
				check = verified([result]);
				accepted.set(result, check);
			}
			return check;
		}
		async function permitted(
			saved: AssignmentState,
			inputs: Inputs | undefined,
			observed: ToolResult[],
		): Promise<boolean> {
			if (!(await earlier(inputs))) return false;
			for (const { runId, callId, digest, receiptOnly } of inputs?.values ??
				[]) {
				const run = [...saved.previous, saved.current].find(
					(attempt) => attempt.runId === runId,
				);
				if (!run) {
					if (!digest) return false;
					const signal = new AbortController().signal;
					const resolve = await suppliedReads(engine, saved.current, signal);
					const records = await resolve?.({
						runId,
						callId,
						digest,
						position: 0,
						external: true,
					});
					if (
						!records?.length ||
						referenceFor(records[0].result).digest !== digest
					)
						return false;
					const check = currentReads(
						[],
						verifyResult,
						signal,
						true,
						undefined,
						records,
					);
					if (!(await check?.())) return false;
					continue;
				}
				const known = observed.find(
					(item) => item.runId === runId && item.call.id === callId,
				);
				const result = known
					? recordedAction(known)
					: await savedInput(run, callId, journal);
				if (
					!result ||
					(digest && referenceFor(result).digest !== digest) ||
					!(await authentic(result)) ||
					(receiptOnly
						? !actionRecord(result)
						: !(await available(saved, result, observed)))
				)
					return false;
			}
			return true;
		}
		async function available(
			saved: AssignmentState,
			item: ToolResult,
			observed: ToolResult[] = [],
		): Promise<boolean> {
			if (admitted.has(item)) return admitted.get(item) === true;
			admitted.set(item, false);
			const attempts = [...saved.previous, saved.current];
			const run = attempts.find((attempt) => attempt.runId === item.runId);
			if (!run || !shown(saved.current, item)) return false;
			if (!(await permitted(saved, inputsFor(run, item.call.id), observed)))
				return false;
			admitted.set(item, true);
			return true;
		}
		return { current, history, available };
	}

	let seen: { runId: string; revision: number; inputs: Inputs } | undefined;
	const store: WorkerStore = {
		load,
		[workerChecks]: {
			current: (saved) => checking().current(saved),
			available: (saved, result, evidence) =>
				checking().available(saved, result, evidence),
		},
		commit(next, previous) {
			const run = next.current;
			if (
				seen?.runId === run.runId &&
				seen.revision === previous &&
				(run.status === "waiting" || run.status === "answered")
			)
				saveWorkerInputs(run, seen.inputs);
			return requests.commit(next, previous, run, recipient);
		},
	};
	const initial = load()?.current;
	const assignment = assignmentFactory({
		...adapters,
		async *model(turn, signal, context) {
			const revision = load()?.revision;
			const prior = await session.history(
				context?.history,
				signal,
				checking(context?.history).history,
			);
			const history = prior.messages;
			if (context?.history && history !== context.history) {
				retainHistory(context.history, history);
				context = { ...context, history };
			}
			const permitted =
				recovery?.mayShowResult && turn.tools.filter(recovery.mayShowResult);
			if (permitted && permitted.length !== turn.tools.length) {
				const visible = ({ call, outcome }: ToolResult) =>
					outcome.kind !== "value" ||
					permitted.some((tool) => tool.name === call.name);
				turn = {
					...turn,
					results: turn.results.filter(visible),
					evidence: turn.evidence.filter(visible),
				};
				if (context) {
					const keep = new Set(turn.results.map(({ call }) => call.id));
					const current =
						context.history && visibleMessages(history, permitted);
					retainHistory(context.history, current);
					context = {
						...context,
						history: current,
						messages: visibleMessages(context.messages, permitted, keep),
					};
				}
			}
			const results = [...turn.evidence, ...turn.results];
			await requireAccess(results.filter((result) => !isFileRead(result)));
			const current = currentReads(
				results,
				verifyResult,
				signal,
				true,
				historyReads(context?.history),
			);
			if (current && !(await current())) {
				yield { kind: "candidate", text: unavailableFile };
				return;
			}
			const latest = load();
			if (
				!signal.aborted &&
				latest?.current.runId === turn.runId &&
				latest.revision === revision
			) {
				if (context) session.recordModel(turn.runId, context);
				seen = {
					runId: turn.runId,
					revision: latest.revision,
					inputs: {
						history: prior.history,
						values: visibleInputs(results),
					},
				};
				const replies = model(
					{
						...turn,
						sessionId: session.id,
						history: context?.history ?? history,
					},
					signal,
					context,
				);
				for await (const reply of replies) {
					if (reply.kind !== "calls" || !latest.restored) yield reply;
					else {
						const hidden = new Map(
							latest.current.results
								.slice(0, latest.restored)
								.filter(
									(item) =>
										item.outcome.kind === "value" &&
										!turn.results.some(({ call }) => call.id === item.call.id),
								)
								.map((item) => [item.call.id, randomUUID()]),
						);
						yield {
							...reply,
							calls: reply.calls.map((call) => ({
								...call,
								id: hidden.get(call.id) ?? call.id,
							})),
						};
					}
				}
			}
		},
	})({
		assignmentId,
		resuming() {
			const saved = load();
			if (!saved?.restored) return initial;
			const { runId, results } = saved.current;
			return { runId, results: results.slice(0, saved.restored), pending: [] };
		},
		evidence() {},
		store,
	});

	async function currentAnswer(
		answer: Answer,
		saved = load(),
		confirmed?: Parameters<typeof assignment.isCurrent>[1],
	) {
		if (!saved) return false;
		return (
			(await assignment.isCurrent(answer, confirmed)) &&
			saved.revision === load()?.revision
		);
	}

	async function publish(answer: Answer) {
		if (!(await currentAnswer(answer))) return false;
		if (session.visible(answer.runId) === "running") requests.deliver(answer);
		return session.visible(answer.runId) === "answered";
	}

	async function retryDelivery(runId: string) {
		const reply = await assignment.retryDelivery(runId);
		if (reply && (reply.kind !== "saved" || (await publish(reply))))
			return scoped(reply);
	}

	async function* run(
		input: AssignmentCommand & { sessionId?: string },
	): AsyncGenerator<Scoped<AssignmentEvent>, void> {
		const command = structuredClone(input);
		checkSession(command);
		const saved = load();
		const matches =
			command.kind === "start"
				? !saved
				: saved?.current.runId === command.runId &&
					saved.current.revision === command.revision;
		if (matches && command.kind !== "cancel") {
			const runId =
				command.kind === "correct" ? command.nextRunId : command.runId;
			await requests.bind(
				{ engine, journal },
				runId,
				saved,
				connection === undefined ? undefined : { connection, expected: [] },
			);
		}
		for await (const event of assignment.run(command)) {
			if (event.kind !== "candidate" || (await publish(event)))
				yield scoped(event);
		}
	}

	async function* resume(): AsyncGenerator<
		Scoped<AssignmentEvent | Delivery>,
		void
	> {
		const saved = load();
		if (!saved) throw new Error("Choose a saved assignment.");
		const { version, runId, status } = saved.current;
		if (status === "answered") {
			const answer = await assignment.retryDelivery(runId);
			if (answer && (answer.kind !== "saved" || (await publish(answer)))) {
				yield scoped(answer);
			} else {
				yield* run({
					version,
					runId,
					revision: saved.current.revision,
					kind: "resume",
				});
			}
			return;
		}
		if (status === "cancelled") throw new Error("This assignment was stopped.");
		let { revision } = saved.current;
		if (status !== "suspended") {
			for await (const event of run({
				version,
				runId,
				revision,
				kind: "suspend",
			})) {
				if (event.kind !== "suspended") {
					yield event;
					return;
				}
				revision = event.revision;
			}
		}
		yield* run({ version, runId, revision, kind: "resume" });
	}

	async function handoff(
		parent: { id: string; store: Pick<Store, "load"> },
		reply: Scoped<Answer>,
		source: ToolRequest | undefined,
		authorize: (share: Sharing) => Grant | Promise<Grant>,
	): Promise<ToolResult | undefined> {
		if (
			reply.sessionId !== session.id ||
			(reply.kind !== "candidate" && reply.kind !== "saved")
		)
			return;
		reply = structuredClone(reply);
		source = structuredClone(source);
		const target = session.parent(assignmentId);
		if (!target || target.sessionId !== parent.id) return;
		const store = parent.store;
		const { runId, call } = target;
		async function pending() {
			const state = await store.load(runId);
			if (
				target?.sessionId === parent.id &&
				store === parent.store &&
				state?.runId === runId &&
				state.version === reply.version &&
				state.status === "waiting" &&
				state.pending.some((item) => isDeepStrictEqual(item, call))
			)
				return state.revision;
		}
		const revision = await pending();
		const saved = load();
		if (
			!revision ||
			saved?.current.status !== "answered" ||
			(source && reply.text === unavailableFile) ||
			!(await currentAnswer(reply, saved))
		)
			return;
		const results = evidence(saved);
		const result =
			source &&
			results.find(
				(item) =>
					item.runId === source.runId &&
					isDeepStrictEqual(recordedAction(item).call, source.call),
			);
		if (source && !result) return;
		const grant = await authorize(
			structuredClone({
				parent: target,
				answer: reply.text,
				result,
			}),
		);
		if (!grant) return;
		const { access } = grant;
		if (
			!(access instanceof AbortSignal) ||
			(grant.outcome.kind !== "value" && grant.outcome.kind !== "effect") ||
			grant.outcome.kind !== (result?.outcome.kind ?? "value") ||
			access.aborted
		)
			return;
		const outcome =
			grant.outcome.kind === "value"
				? {
						kind: "value" as const,
						value: structuredClone(grant.outcome.value),
					}
				: {
						kind: "effect" as const,
						receipt: structuredClone(grant.outcome.receipt),
					};
		if (
			(await pending()) !== revision ||
			!(await currentAnswer(reply, saved)) ||
			(await pending()) !== revision ||
			saved.revision !== load()?.revision ||
			access.aborted
		)
			return;
		return { runId, call, outcome };
	}

	function route<Args extends [PendingEvent, ...unknown[]], R>(
		send: (...args: Args) => Promise<R>,
	) {
		return async (...args: Args) => {
			checkSession(args[0]);
			return send(...args);
		};
	}
	const { dispatcher } = assignment;
	return {
		run,
		resume,
		retryDelivery,
		handoff,
		async isCurrent(...args: Parameters<typeof assignment.isCurrent>) {
			const event = args[0];
			if (!owns(event)) return false;
			if (event.kind === "candidate" || event.kind === "saved")
				return currentAnswer(event, load(), args[1]);
			return assignment.isCurrent(...args);
		},
		dispatcher: dispatcher && {
			discover: dispatcher.discover,
			dispatch: route(dispatcher.dispatch),
			retryDelivery: route(dispatcher.retryDelivery),
			reconcile: route(dispatcher.reconcile),
			confirm: route(dispatcher.confirm),
		},
	};
}
