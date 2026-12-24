import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AssignmentFactory } from "./assignment-host.js";
import type { AssignmentCommand, AssignmentState } from "./assignments.js";
import { runHost, type Host, type HostRequest } from "./host.ts";
import {
	protocolVersion as version,
	type Command,
	type Event,
	type RunState,
	type ToolResult,
} from "./index.ts";
import { publicText, resultFor, type Evidence } from "./output.ts";
import type { ConversationQueue, QueuedRequest } from "./queue.js";
import { observe } from "./run.ts";
import type { ToolRequest } from "./tools.js";

type View = ReturnType<typeof observe>;
type Summary = ReturnType<View["finish"]>;
type Worker = {
	runId: string;
	prompt: string;
	evidence: Evidence;
	prior: ToolResult[];
	pending?: Event;
	access: AbortController;
	asked: Set<string>;
};

type Options = {
	host: Host;
	factory: AssignmentFactory;
	queue: ConversationQueue;
	signal: AbortSignal;
	progress(text: string): void;
	current(prompt: string): void;
};

export function steer({
	host,
	factory,
	queue,
	signal,
	progress,
	current,
}: Options) {
	const done = Promise.withResolvers<Summary>();
	const pending = new Set<Promise<unknown>>();
	let worker: Worker;
	let assignment: ReturnType<AssignmentFactory>;
	let assignmentId: string;
	let changes: string[] = [];
	let finished = false;

	function visible(next: RunState) {
		const state = { ...next, input: worker.prompt };
		if (state.status === "answered") {
			const answer = resultFor(
				{
					expected: worker.evidence.expected,
					results: [...worker.prior, ...state.results],
				},
				state.candidate,
			);
			state.candidate =
				answer.outcome === "answered" ? answer.answer : answer.message;
		}
		return state;
	}

	const store = {
		load: queue.load,
		commit(next: AssignmentState, previous: number) {
			if (finished || worker.runId !== next.current.runId) return false;
			return queue.commit(next, previous, visible(next.current));
		},
	};

	function evidence(runId: string, prior: ToolResult[]) {
		if (worker.runId === runId)
			worker.prior = prior.filter(
				({ outcome }) => outcome.kind === "effect" || outcome.kind === "value",
			);
	}

	async function mayAsk({ runId, call }: ToolRequest) {
		const active = worker;
		const event = active?.pending;
		if (!event || signal.aborted || event.runId !== runId || finished)
			return false;
		const calls =
			event.kind === "calls"
				? event.calls
				: event.kind === "resumed"
					? event.pending
					: [];
		if (
			!calls.some((proposal) => isDeepStrictEqual(call, proposal)) ||
			!(await assignment.isCurrent({ ...event, assignmentId })) ||
			active !== worker ||
			active.asked.has(call.id) ||
			finished ||
			signal.aborted
		)
			return false;
		active.asked.add(call.id);
		return true;
	}

	async function execute(
		active: Worker,
		request: HostRequest,
		override?: AssignmentCommand,
		prior?: AssignmentState,
	) {
		await queue.bind(host, active.runId, prior);
		if (active !== worker) return;
		const view = observe(active.evidence);
		const connected = assignment.dispatcher;
		if (!connected)
			throw new Error("Connect the assignment to the host's recovery journal.");
		const dispatcher = {
			...connected,
			async dispatch(event: Parameters<typeof connected.dispatch>[0]) {
				const result = connected.dispatch(
					event,
					AbortSignal.any([signal, active.access.signal]),
				);
				pending.add(result);
				try {
					return await result;
				} finally {
					pending.delete(result);
				}
			},
		};
		if (request.kind === "resume" && prior?.current.status !== "suspended") {
			for await (const event of assignment.run({
				...request,
				version,
				kind: "suspend",
			})) {
				if (event.kind !== "suspended" || active !== worker) return;
				request.revision = event.revision;
				if (override?.kind === "retryReceipt")
					override.revision = event.revision;
			}
		}
		async function* run(command: Command): AsyncGenerator<Event, void> {
			if (active !== worker) return;
			const input =
				override && (command.kind === "start" || command.kind === "resume")
					? override
					: command;
			for await (const event of assignment.run(input)) {
				if (
					event.kind === "superseded" ||
					!(await assignment.isCurrent(event)) ||
					active !== worker
				)
					return;
				if (changes.length && !signal.aborted) {
					correct(changes.join("\n"));
					changes = [];
					return;
				}
				if (event.kind === "unresolved") {
					active.prior = event.evidence;
					yield { ...event, kind: "suspended" };
					return;
				}
				if (event.kind === "calls" || event.kind === "resumed")
					active.pending = event;
				if (event.kind === "candidate") {
					const saved = await assignment.retryDelivery(event.runId);
					if (
						saved?.kind !== "saved" ||
						!(await assignment.isCurrent(saved)) ||
						active !== worker
					)
						return;
				}
				yield event;
			}
		}

		const result = await runHost({ harness: { run }, dispatcher }, request, {
			signal,
			onDispatch: view.dispatch,
			onEvent(event) {
				if (active !== worker) return;
				view.event(event);
				if (event.kind === "accepted") {
					active.pending = undefined;
					active.evidence.results.push(...event.results);
				}
				if (event.kind === "progress" && !signal.aborted)
					progress(publicText(event.text));
			},
		});
		if (active !== worker) return;
		finished = true;
		active.evidence.results.push(...active.prior);
		done.resolve(view.finish(result, signal.aborted));
	}

	function launch(
		request: HostRequest,
		prompt: string,
		override?: AssignmentCommand,
		prior?: AssignmentState,
	) {
		const active: Worker = {
			runId: request.runId,
			prompt,
			evidence: {
				results:
					request.kind === "resume"
						? structuredClone(prior?.current.results ?? [])
						: [],
				expected: structuredClone(host.expectedEffects?.(prompt) ?? []),
			},
			prior: [],
			access: new AbortController(),
			asked: new Set(),
		};
		worker = active;
		current(prompt);
		execute(active, request, override, prior).catch((error) => {
			if (active === worker) {
				finished = true;
				done.reject(error);
			}
		});
	}

	function correct(input: string) {
		if (finished || signal.aborted || !input.trim()) return false;
		const saved = assignmentId && queue.load(assignmentId);
		if (!saved || saved.current.runId !== worker.runId) {
			changes.push(input);
			return true;
		}
		const { runId, revision } = saved.current;
		const nextRunId = randomUUID();
		worker.access.abort();
		launch(
			{ kind: "start", runId: nextRunId, input },
			[worker.prompt, input].join("\n"),
			{ kind: "correct", input, version, runId, revision, nextRunId },
			saved,
		);
		return true;
	}

	function start(input?: string, queued?: QueuedRequest, prompt?: string) {
		const prior = input === undefined ? queue.current() : undefined;
		assignmentId = prior?.assignmentId ?? queued?.id ?? randomUUID();
		assignment = factory({ assignmentId, store, evidence });
		if (prior) {
			const { runId, revision } = prior.current;
			if (prompt === undefined) throw new Error("Restore the saved request.");
			launch(
				{ kind: "resume", runId, revision },
				prompt,
				prior.unresolved
					? {
							kind: "retryReceipt",
							version,
							runId,
							revision,
							request: prior.unresolved,
						}
					: undefined,
				prior,
			);
		} else if (input !== undefined) {
			launch({ kind: "start", runId: randomUUID(), input }, input);
		} else throw new Error("Choose a conversation with unfinished work.");
		return done.promise;
	}

	return { start, correct, mayAsk, settle: () => Promise.allSettled(pending) };
}
