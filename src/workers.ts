import { isDeepStrictEqual } from "node:util";
import { assignmentFactory } from "./assignment-host.ts";
import type {
	AssignmentCommand,
	AssignmentEvent,
	AssignmentOptions,
	AssignmentState,
	Delivery,
} from "./assignments.js";
import type {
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
	modelHistory(): ModelMessage[];
	parent(id: string): ParentRequest | undefined;
	visible(runId: string): RunState["status"] | undefined;
};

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
	return [
		...(saved.proposal?.evidence ?? []),
		...(saved.proposal?.retained ?? saved.current.results),
	];
}

export function bindWorker(
	session: Session,
	{
		assignmentId,
		parent,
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
			if ((await verifyResult(structuredClone(result))) !== true) return false;
		}
		return true;
	}
	async function requireAccess(results: ToolResult[]) {
		if (!(await verified(results)))
			throw new Error(
				"Check access to the worker's saved results before continuing.",
			);
	}
	const assignment = assignmentFactory({
		engine,
		applies,
		verifyResult,
		answers,
		recovery: recovery && { ...recovery, journal },
		async *model(turn, signal, context) {
			const revision = load()?.revision;
			await requireAccess([...turn.evidence, ...turn.results]);
			const latest = load();
			if (
				!signal.aborted &&
				latest?.current.runId === turn.runId &&
				latest.revision === revision
			)
				yield* model(
					{
						...turn,
						sessionId: session.id,
						history: session.modelHistory(),
					},
					signal,
					context,
				);
		},
	})({
		assignmentId,
		resuming: load()?.current,
		evidence() {},
		store: {
			load,
			commit: (next, previous) =>
				requests.commit(next, previous, next.current, recipient),
		},
	});

	async function publish(answer: Answer) {
		const saved = load();
		if (
			!saved ||
			!(await verified(evidence(saved))) ||
			!(await assignment.isCurrent(answer))
		)
			return false;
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
			if (command.kind === "resume" && saved && !saved.previous.length)
				await requireAccess(saved.current.results);
			const runId =
				command.kind === "correct" ? command.nextRunId : command.runId;
			await requests.bind({ engine, journal }, runId, saved);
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
			const answer = await retryDelivery(runId);
			if (answer) yield answer;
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
			!(await assignment.isCurrent(reply))
		)
			return;
		const results = evidence(saved);
		const result =
			source &&
			results.find(
				(item) =>
					item.runId === source.runId &&
					isDeepStrictEqual(item.call, source.call),
			);
		if (
			(source && !result) ||
			!(await verified(results)) ||
			saved.revision !== load()?.revision
		)
			return;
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
			!(await verified(results)) ||
			!(await assignment.isCurrent(reply)) ||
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
			return owns(args[0]) && assignment.isCurrent(...args);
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
