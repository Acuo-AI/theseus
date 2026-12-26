import { recordAssignment } from "./inspection-store.ts";
import { maintenance } from "./maintenance.ts";
import type { Inspection } from "./inspection.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AssignmentFactory } from "./assignment-host.js";
import type { AssignmentCommand, AssignmentState } from "./assignments.js";
import type { Attachment } from "./attachments.js";
import {
	runHost,
	type Host,
	type HostRequest,
	type HostResult,
} from "./host.ts";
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

import type { Conversation, AssignmentBinding } from "./client.js";

type View = ReturnType<typeof observe>;
type Summary = ReturnType<View["finish"]>;
type Worker = {
	runId: string;
	prompt: string;
	evidence: Evidence;
	prior: ToolResult[];
	pending?: Event;
	view: View;
	access: AbortController;
	work?: ReturnType<typeof maintenance>;
	asked: Set<string>;
};

type Options = {
	host: Host;
	factory: AssignmentFactory;
	queue: ConversationQueue;
	session?: Conversation;
	binding?: AssignmentBinding;
	signal: AbortSignal;
	pendingMaintenance?: Promise<unknown>[];
	saved?(): void;
	answered?(): void;
	progress(text: string): void;
	current(prompt: string): void;
};

export function steer({
	host,
	factory,
	queue,
	session,
	binding,
	signal,
	pendingMaintenance,
	saved: onSaved,
	answered,
	progress,
	current,
}: Options) {
	const done = Promise.withResolvers<Summary & { completed: HostResult }>();
	const pending = new Set<Promise<unknown>>();
	let worker: Worker;
	let assignment: ReturnType<AssignmentFactory>;
	let assignmentId: string;
	let inspection: Inspection | undefined;
	let changes: string[] = [];
	let finished = false;
	let started = false;

	function visible(next: RunState) {
		const state = { ...next, input: worker.prompt };
		if (state.status === "answered") {
			const results = [...worker.prior, ...state.results];
			if (binding) {
				state.candidate = binding.checked(
					state.candidate ?? "",
					results,
					worker.evidence,
				);
				return state;
			}
			const answer = resultFor(
				{ ...worker.evidence, results },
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
		binding?.remember(active.runId);
		await queue.bind(
			host,
			active.runId,
			prior,
			binding && {
				...binding.settings,
				expected: active.evidence.expected,
			},
		);
		if (active !== worker) return;
		const view = active.view;
		const complete = (result: HostResult) => {
			finished = true;
			active.evidence.results.push(...active.prior);
			const response = view.finish(
				result,
				signal.aborted,
				session,
				active.prior,
			);
			if (response.outcome === "answered") onSaved?.();
			done.resolve({ ...response, completed: result });
		};
		active.work = maintenance(
			host,
			{
				signal: AbortSignal.any([signal, active.access.signal]),
			},
			pendingMaintenance,
		);
		const verified = (results: ToolResult[]) => evidence(active.runId, results);
		const connected = assignment.dispatcher;
		if (!connected)
			throw new Error("Connect the assignment to the host's recovery journal.");
		const dispatcher = {
			...connected,
			discover: () => structuredClone(active.evidence.tools ?? []),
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
		async function publish() {
			const saved = await assignment.retryDelivery(active.runId);
			if (
				saved?.kind !== "saved" ||
				!(await assignment.isCurrent(saved, verified)) ||
				active !== worker
			)
				return;
			queue.deliver(saved);
			finished = true;
			return { ...saved, kind: "candidate" as const };
		}
		if (request.kind === "resume" && prior?.current.status === "answered") {
			const saved = await publish();
			if (active !== worker) return;
			if (saved) {
				view.event(saved);
				complete(saved);
				return;
			}
		}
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
					!(await assignment.isCurrent(event, verified)) ||
					active !== worker
				)
					return;
				if (changes.length && !signal.aborted) {
					correct(changes.join("\n"));
					changes = [];
					return;
				}
				if (event.kind === "unresolved") {
					const accepted = new Map(
						active.evidence.results.map((result) => [result.call.id, result]),
					);
					active.prior = [];
					for (const result of event.evidence) {
						if (result.runId === event.runId)
							accepted.set(result.call.id, result);
						else active.prior.push(result);
					}
					if (event.request.runId === event.runId)
						accepted.delete(event.request.call.id);
					active.evidence.results = [...accepted.values()];
					yield { ...event, kind: "suspended" };
					return;
				}
				if (event.kind === "calls" || event.kind === "resumed")
					active.pending = event;
				if (event.kind === "candidate" && !(await publish())) return;
				yield event;
			}
		}

		const result = await runHost({ harness: { run }, dispatcher }, request, {
			signal,
			onDispatch(report) {
				if (active === worker) inspection?.dispatch(report);
				view.dispatch(report);
			},
			onEvent(event) {
				if (active !== worker) return;
				if (event.kind !== "candidate") inspection?.event(event);
				if (event.kind === "started" && request.kind === "start") {
					active.work?.start({ ...request, input: active.prompt }, started);
					started = true;
				}
				view.event(event);
				if (event.kind === "calls" || event.kind === "resumed")
					binding?.propose(event);
				if (event.kind === "accepted") {
					active.pending = undefined;
					active.evidence.results.push(...event.results);
				}
				if (
					event.kind === "progress" &&
					!signal.aborted &&
					resultFor(active.evidence, "").outcome === "answered"
				) {
					const text = publicText(event.text);
					const message = binding?.files?.progress(text) ?? text;
					if (message) progress(message);
				}
			},
		});
		if (active !== worker) return;
		complete(result);
	}

	function launch(
		request: HostRequest,
		prompt: string,
		override?: AssignmentCommand,
		prior?: AssignmentState,
	) {
		binding?.files?.reset();
		const evidence: Evidence = {
			inspect: binding?.evidence.inspect,
			command: binding?.evidence.command,
			web: binding?.evidence.web,
			tools: structuredClone(
				prior?.current.tools ?? binding?.tools ?? host.dispatcher.discover(),
			),
			results:
				request.kind === "resume"
					? structuredClone(prior?.current.results ?? [])
					: [],
			expected: structuredClone(
				override?.kind === "correct"
					? (host.expectedEffects?.(override.input) ?? [])
					: (binding?.settings.expected ??
							host.expectedEffects?.(prompt) ??
							[]),
			),
		};
		const active: Worker = {
			runId: request.runId,
			prompt,
			evidence,
			view: observe(evidence),
			prior: [],
			access: new AbortController(),
			asked: new Set(),
		};
		worker = active;
		current(prompt);
		const action = () => execute(active, request, override, prior);
		const execution = inspection ? inspection.observe(action) : action();
		execution.catch((error) => {
			active.work?.finish();
			if (active === worker) {
				finished = true;
				try {
					active.view.finish(undefined, signal.aborted, session);
				} finally {
					done.reject(error);
				}
			}
		});
	}

	function correct(
		input: string,
		context?: string,
		files: readonly Attachment[] = [],
	) {
		if (finished || signal.aborted || !input.trim()) return false;
		binding?.inspect(input);
		if (context && !binding?.attach(context, files)) return false;
		const saved = assignmentId && queue.load(assignmentId);
		if (!saved || saved.current.runId !== worker.runId) {
			changes.push(input);
			return true;
		}
		const { runId, revision } = saved.current;
		const nextRunId = randomUUID();
		worker.access.abort();
		inspection?.corrected();
		launch(
			{ kind: "start", runId: nextRunId, input },
			[worker.prompt, input].join("\n"),
			{ kind: "correct", input, version, runId, revision, nextRunId },
			saved,
		);
		return true;
	}

	const settle = () => Promise.allSettled(pending);

	async function start(
		input?: string,
		queued?: QueuedRequest,
		prompt?: string,
	) {
		const prior = input === undefined ? queue.current() : undefined;
		let delivered: Extract<Event, { kind: "candidate" }> | undefined;
		started = !!prior;
		assignmentId = prior?.assignmentId ?? queued?.id ?? randomUUID();
		const startWork = async (record?: Inspection) => {
			inspection = record;
			assignment = factory({
				assignmentId,
				store,
				evidence,
				resuming: prior?.current,
			});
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
				launch(
					{ kind: "start", runId: queued?.id ?? randomUUID(), input },
					input,
				);
			} else throw new Error("Choose a conversation with unfinished work.");
			const response = await done.promise.finally(() => binding && settle());
			if (binding) {
				try {
					await binding.close();
				} catch (error) {
					if (
						response.outcome !== "denied" &&
						response.outcome !== "unresolved"
					)
						throw error;
				}
			}
			if (
				response.outcome === "answered" &&
				response.completed.kind === "candidate"
			) {
				const candidate = { ...response.completed, text: response.answer };
				if (binding) {
					const current = queue.current()?.current;
					if (
						current?.runId !== candidate.runId ||
						current.revision !== candidate.revision ||
						current.status !== "answered"
					)
						throw new Error("Restore the saved request before delivery.");
				}
				inspection?.event(candidate);
				answered?.();
				delivered = candidate;
			}
			return response;
		};
		try {
			if (!binding?.inspection) return await startWork();
			return await recordAssignment(
				binding.inspection,
				assignmentId,
				!!prior,
				signal,
				startWork,
			);
		} finally {
			worker?.work?.finish(delivered);
		}
	}

	return {
		start,
		correct,
		mayAsk,
		evidence: () => worker?.evidence,
		approval: (request: ToolRequest) => worker.view.approval(request),
		tool: (name: string) =>
			worker.evidence.tools?.find((item) => item.name === name),
		settle,
	};
}
