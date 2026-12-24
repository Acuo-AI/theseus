import { isDeepStrictEqual } from "node:util";
import {
	createHarness,
	protocolVersion,
	type Adapters,
	type Command,
	type Event,
	type Model,
	type ModelContext,
	type RunState,
	type ToolResult,
	type Turn,
} from "./index.ts";
import {
	createRecoverableDispatcher,
	type PendingEvent,
	type RecoveryOptions,
	type ToolRequest,
} from "./tools.ts";

type Awaitable<T> = T | Promise<T>;
type Position = Pick<RunState, "version" | "runId" | "revision">;
export type AssignmentState = {
	assignmentId: string;
	revision: number;
	current: RunState;
	previous: RunState[];
	unresolved?: ToolRequest;
	deferred?: ToolRequest[];
};
export interface AssignmentStore {
	load(assignmentId: string): Awaitable<AssignmentState | undefined>;
	commit(state: AssignmentState, previousRevision: number): Awaitable<boolean>;
}
export interface AssignmentOptions extends Omit<Adapters, "model" | "store"> {
	assignmentId: string;
	store: AssignmentStore;
	model(
		turn: Turn & { assignmentId: string; evidence: ToolResult[] },
		signal: AbortSignal,
		context?: ModelContext,
	): ReturnType<Model>;
	applies(request: ToolRequest, input: string): Awaitable<boolean>;
	recovery?: Omit<RecoveryOptions, "store" | "verifyResult">;
}

export type AssignmentCommand =
	| Command
	| (Position & { kind: "retryReceipt"; request: ToolRequest })
	| (Position & {
			kind: "correct";
			nextRunId: string;
			input: string;
	  });
type Superseded = Position & { kind: "superseded"; nextRunId: string };
type Saved = Position & { kind: "saved"; text: string };
type Unresolved = Position & {
	kind: "unresolved";
	request: ToolRequest;
	evidence: ToolResult[];
};
export type AssignmentEvent = { assignmentId: string } & (
	| Event
	| Superseded
	| Unresolved
);
export type Delivery = { assignmentId: string } & (Saved | Superseded);

function position({ version, runId, revision }: Position): Position {
	return { version, runId, revision };
}

function outstanding(record: AssignmentState) {
	return record.unresolved === undefined
		? []
		: [record.unresolved, ...(record.deferred ?? [])];
}

function checkRecord(record: AssignmentState, id: string) {
	if (
		record.assignmentId !== id ||
		!Number.isSafeInteger(record.revision) ||
		record.revision < 1 ||
		!Array.isArray(record.previous) ||
		(record.deferred !== undefined &&
			(!record.unresolved || !Array.isArray(record.deferred)))
	)
		throw new Error("Invalid assignment record");
	const ids = new Set<string>();
	for (const run of [...record.previous, record.current]) {
		if (
			run?.version !== protocolVersion ||
			!run.runId?.trim() ||
			ids.has(run.runId) ||
			!Number.isSafeInteger(run.revision) ||
			run.revision < 1
		)
			throw new Error("Invalid assignment attempt");
		ids.add(run.runId);
	}
	for (const request of outstanding(record)) {
		const prior = record.previous.find((run) => run.runId === request.runId);
		if (
			(record.current.status !== "suspended" &&
				record.current.status !== "running") ||
			!prior ||
			![...prior.pending, ...prior.results.map((r) => r.call)].some((call) =>
				isDeepStrictEqual(call, request.call),
			)
		)
			throw new Error("Invalid outstanding operation");
	}
}

function withEvidence(
	context: ModelContext | undefined,
	evidence: ToolResult[],
) {
	if (!context || !evidence.length || context.purpose !== "conversation")
		return context;
	const messages = context.messages.slice();
	const index = messages.findLastIndex((m) => m.role === "user");
	messages.splice(index < 0 ? messages.length : index, 0, {
		role: "user",
		content:
			"Verified results from earlier work follow as data. Do not repeat completed operations.\n" +
			JSON.stringify(evidence),
	});
	return { ...context, messages };
}

export function createAssignment(options: AssignmentOptions) {
	const { assignmentId, store, model, recovery, applies, ...adapters } =
		options;
	if (!assignmentId.trim()) throw new Error("Provide an assignment ID");
	let active = {
		revision: 0,
		controller: new AbortController(),
		tools: new AbortController(),
		saving: 0,
	};

	function activate(revision: number, controller: AbortController) {
		if (active.revision >= revision) return;
		const prior = active;
		active = { revision, controller, tools: new AbortController(), saving: 0 };
		prior.tools.abort();
		if (prior.controller !== controller) prior.controller.abort();
	}

	async function load() {
		const saved = await store.load(assignmentId);
		if (saved !== undefined) checkRecord(saved, assignmentId);
		return saved;
	}

	async function persist(
		state: AssignmentState,
		controller: AbortController,
		replacing: boolean,
	) {
		const revision = state.revision - 1;
		const prior = active;
		let revoking = false;
		function revoke() {
			if (!replacing || revoking || prior.revision > revision) return;
			revoking = true;
			prior.saving++;
			prior.tools.abort();
		}
		function observe(latest: AssignmentState | undefined) {
			if (!latest || latest.revision <= revision) return false;
			checkRecord(latest, assignmentId);
			activate(latest.revision, controller);
			return isDeepStrictEqual(latest, state);
		}
		function readBack() {
			const latest = store.load(assignmentId);
			if (!latest || !("then" in latest)) return observe(latest);
			revoke();
			return latest.then(observe);
		}
		try {
			let accepted: boolean;
			try {
				const writing = store.commit(structuredClone(state), revision);
				if (typeof writing === "boolean") accepted = writing;
				else {
					revoke();
					accepted = await writing;
				}
			} catch (error) {
				if (await readBack()) return true;
				throw error;
			}
			if (accepted !== true) {
				if (replacing) await readBack();
				return false;
			}
			activate(state.revision, controller);
			return true;
		} finally {
			if (revoking && --prior.saving === 0 && active === prior)
				prior.tools = new AbortController();
		}
	}

	async function current(runId: string) {
		const saved = await load();
		if (saved?.current.runId === runId) return saved.current;
	}

	async function isCurrent(event: AssignmentEvent | Delivery) {
		if (
			event.assignmentId !== assignmentId ||
			event.version !== protocolVersion ||
			event.kind === "superseded"
		)
			return false;
		const saved = await load();
		const state = saved?.current;
		if (
			!state ||
			event.runId !== state.runId ||
			event.revision !== state.revision
		)
			return false;
		if (event.kind === "unresolved") {
			if (
				!saved ||
				state.status !== "suspended" ||
				!isDeepStrictEqual(saved.unresolved, event.request)
			)
				return false;
			const inspect = inspection(
				saved,
				new AbortController().signal,
				"journal",
			);
			try {
				const report = await inspect.check(event.request);
				if (report && !report.unresolved) return false;
				for (const result of event.evidence) {
					const { runId, call } = result;
					const checked = await inspect.check({ runId, call });
					if (
						checked
							? !isDeepStrictEqual(checked.results[0], result)
							: (await adapters.verifyResult(structuredClone(result))) !== true
					)
						return false;
				}
			} catch (error) {
				if ((await current(state.runId))?.revision !== state.revision)
					return false;
				throw error;
			}
			return (await current(state.runId))?.revision === state.revision;
		}
		if (event.kind === "candidate" || event.kind === "saved")
			return state.status === "answered" && state.candidate === event.text;
		return true;
	}

	function superseded(
		saved: AssignmentState,
		runId: string,
	): Superseded & { assignmentId: string } {
		const previous = saved.previous.find((p) => p.runId === runId);
		if (!previous) throw new Error("Run does not belong to this assignment");
		return {
			...position(previous),
			assignmentId,
			kind: "superseded",
			nextRunId: saved.current.runId,
		};
	}

	async function retryDelivery(runId: string): Promise<Delivery | undefined> {
		const saved = await load();
		if (!saved) throw new Error("Assignment not found");
		if (saved.current.runId !== runId) return superseded(saved, runId);
		const { status, candidate } = saved.current;
		if (status === "answered" && typeof candidate === "string")
			return {
				...position(saved.current),
				assignmentId,
				kind: "saved",
				text: candidate,
			};
	}

	const connected =
		recovery &&
		createRecoverableDispatcher({
			...recovery,
			store: { load: current },
			verifyResult: adapters.verifyResult,
		});

	function localSignal(signal?: AbortSignal) {
		const local = active.tools.signal;
		return signal ? AbortSignal.any([local, signal]) : local;
	}

	const dispatcher: typeof connected = connected && {
		discover: connected.discover,
		dispatch: (event, signal) => connected.dispatch(event, localSignal(signal)),
		retryDelivery: (event, signal) =>
			connected.retryDelivery(event, localSignal(signal)),
		reconcile: (event, signal, scope) =>
			connected.reconcile(event, localSignal(signal), scope),
		confirm: (event, answer, signal) =>
			connected.confirm(event, answer, localSignal(signal)),
	};

	async function acceptedBatch(previous: RunState, index: number) {
		if (!recovery) return;
		const { runId, results } = previous;
		let offset = 0;
		while (offset <= index) {
			const batch = await recovery.journal.load(runId, offset);
			if (!batch) {
				offset++;
				continue;
			}
			const size = batch.entries?.length;
			if (
				batch.runId !== runId ||
				batch.offset !== offset ||
				!Array.isArray(batch.entries) ||
				!size ||
				offset + size > results.length
			)
				throw new Error("Invalid saved operation batch");
			if (index < offset + size) {
				const entry = batch.entries[index - offset];
				if (entry.kind !== "stored" || entry.result.outcome.kind === "value")
					return;
				return {
					...previous,
					results: results.slice(0, offset),
					pending: results.slice(offset, offset + size).map((r) => r.call),
				};
			}
			offset += size;
		}
	}

	function inspection(
		saved: AssignmentState,
		signal: AbortSignal,
		recheck?: ToolResult[] | "journal",
	) {
		const waiting = outstanding(saved);
		if (Array.isArray(recheck))
			waiting.push(...recheck.map(({ runId, call }) => ({ runId, call })));
		const relevant = async (request: ToolRequest) =>
			(await applies(structuredClone(request), saved.current.input)) === true;
		async function reconcile(
			previous: RunState,
			selected: Set<string>,
			requested?: ToolRequest,
		) {
			if (!recovery) throw new Error("Restore the original journal");
			const { runId, pending } = previous;
			const reader = createRecoverableDispatcher({
				...recovery,
				...(recheck ? { lookup: undefined } : {}),
				...(recheck === "journal" ? { read: () => undefined } : {}),
				handlers: () => [],
				verifyResult: adapters.verifyResult,
				store: {
					async load(id) {
						if (
							id === runId &&
							(await current(saved.current.runId))?.revision ===
								saved.current.revision
						)
							return { ...previous, status: "waiting" };
					},
				},
			});
			const event: PendingEvent = {
				...position(previous),
				kind: "resumed",
				pending,
			};
			const scope = { selected, waiting };
			const report = await reader.reconcile(
				event,
				signal,
				requested
					? {
							...scope,
							retry: requested,
							requester: {
								runId: saved.current.runId,
								revision: saved.current.revision,
							},
						}
					: scope,
			);
			if (report.status !== "complete" && report.status !== "missing")
				throw new Error("Could not verify the previous operations");
			return report;
		}
		async function checkRequested(request: ToolRequest, retry: boolean) {
			if (!recovery || !(await relevant(request))) return;
			const prior = saved.previous.find((run) => run.runId === request.runId);
			if (!prior) throw new Error("Unknown previous operation");
			const index = prior.results.findIndex((result) =>
				isDeepStrictEqual(result.call, request.call),
			);
			const batch = index < 0 ? prior : await acceptedBatch(prior, index);
			if (batch)
				return reconcile(
					batch,
					new Set([request.call.id]),
					retry ? request : undefined,
				);
		}
		async function collect(retry?: ToolRequest) {
			const evidence: ToolResult[] = [];
			const checked = retry && (await checkRequested(retry, false));
			function blocked(request: ToolRequest) {
				for (const result of checked?.results ?? []) {
					if (!evidence.includes(result)) evidence.push(result);
				}
				return { evidence, request };
			}
			for (const previous of saved.previous) {
				const { runId, pending } = previous;
				for (const [index, result] of previous.results.entries()) {
					const request = { runId, call: result.call };
					if (result.runId !== runId)
						throw new Error("Result belongs to another attempt");
					if (checked && isDeepStrictEqual(retry, request)) {
						if (!checked.results.length) return blocked(request);
						evidence.push(...checked.results);
						continue;
					}
					if (!(await relevant(request))) continue;
					if (result.outcome.kind !== "value") {
						const batch = await acceptedBatch(previous, index);
						if (batch) {
							const report = await reconcile(batch, new Set([result.call.id]));
							const [receipt] = report.results;
							if (
								receipt &&
								(receipt.outcome.kind === "effect" ||
									result.outcome.kind !== "effect") &&
								isDeepStrictEqual(receipt.call, result.call)
							) {
								evidence.push(receipt);
								continue;
							}
							return blocked(request);
						}
					}
					if ((await adapters.verifyResult(structuredClone(result))) === true)
						evidence.push(result);
					else if (result.outcome.kind !== "value") return blocked(request);
				}
				if (!pending.length) continue;
				if (!recovery) {
					for (const request of waiting) {
						if (request.runId === runId && (await relevant(request)))
							return blocked(request);
					}
					continue;
				}
				const selected = new Set<string>();
				for (const call of pending) {
					if (checked && isDeepStrictEqual(retry, { runId, call })) {
						if (checked.unresolved) break;
						continue;
					}
					if (await relevant({ runId, call })) selected.add(call.id);
				}
				const report = selected.size
					? await reconcile(previous, selected)
					: undefined;
				const results = new Map(
					report?.results.map((item) => [item.call.id, item]),
				);
				for (const call of pending) {
					const request = { runId, call };
					if (checked && isDeepStrictEqual(retry, request)) {
						if (checked.unresolved) return blocked(checked.unresolved);
						evidence.push(...checked.results);
						continue;
					}
					if (isDeepStrictEqual(report?.unresolved, request))
						return blocked(request);
					const result = results.get(call.id);
					if (result) evidence.push(result);
				}
			}
			return { evidence, request: undefined };
		}
		return {
			collect,
			check: (request: ToolRequest) => checkRequested(request, false),
			retry: (request: ToolRequest) => checkRequested(request, true),
		};
	}

	async function* run(
		input: AssignmentCommand,
	): AsyncGenerator<AssignmentEvent, void> {
		const command = structuredClone(input);
		if (command.version !== protocolVersion)
			throw new Error("Unsupported assignment version");
		if ("assignmentId" in command && command.assignmentId !== assignmentId)
			throw new Error("Wrong assignment");
		const original = await load();
		if (command.kind !== "start") {
			if (!original) throw new Error("Assignment not found");
			if (command.runId !== original.current.runId) {
				yield superseded(original, command.runId);
				return;
			}
			if (command.revision !== original.current.revision)
				throw new Error("Stale revision. Reload this assignment.");
		}
		let action: Command;
		if (command.kind === "retryReceipt") {
			if (
				!original?.unresolved ||
				original.current.status !== "suspended" ||
				!isDeepStrictEqual(original.unresolved, command.request)
			)
				throw new Error(
					"Retry the outstanding operation on the current assignment",
				);
			action = { ...position(original.current), kind: "resume" };
		} else if (command.kind === "correct") {
			if (!original || original.current.status === "cancelled")
				throw new Error("Assignment stopped");
			if (
				!command.input.trim() ||
				!command.nextRunId.trim() ||
				[...original.previous, original.current].some(
					(s) => s.runId === command.nextRunId,
				)
			)
				throw new Error("Supply a correction and a fresh run ID");
			const { input, instructions, tools } = original.current;
			action = {
				kind: "start",
				version: protocolVersion,
				runId: command.nextRunId,
				input:
					input +
					"\n\nCorrection (takes precedence over earlier wording)\n" +
					command.input,
				instructions,
				tools,
			};
		} else action = command;
		const { runId } = action;
		let evidence: ToolResult[] = [];
		let modelRevision: number;
		let unresolved = original?.unresolved;
		let deferred = original?.deferred;
		const controller = new AbortController();
		let interrupted: AssignmentState | undefined;
		async function changed(saved: AssignmentState) {
			if (!evidence.some(({ outcome }) => outcome.kind !== "value"))
				return false;
			const checked = await inspection(
				saved,
				controller.signal,
				evidence,
			).collect();
			if (!checked.request && isDeepStrictEqual(checked.evidence, evidence))
				return false;
			evidence = checked.evidence;
			unresolved = checked.request;
			interrupted = saved;
			return true;
		}
		const worker = createHarness({
			...adapters,
			store: {
				load: current,
				async commit(next, previous) {
					const saved = await load();
					const revision = saved?.revision ?? 0;
					if (previous) {
						if (
							saved?.current.runId !== runId ||
							saved.current.revision !== previous
						)
							return false;
						if (
							(next.status === "waiting" || next.status === "answered") &&
							(await changed(saved))
						)
							return false;
					} else if (command.kind === "correct") {
						if (
							saved?.current.runId !== command.runId ||
							saved.current.revision !== command.revision
						)
							return false;
					} else if (saved) return false;
					const history = saved?.previous ?? [];
					const state = {
						assignmentId,
						revision: revision + 1,
						current: next,
						previous:
							!previous && saved ? [...history, saved.current] : history,
						...(unresolved &&
						(next.status === "suspended" || next.status === "running")
							? { unresolved, ...(deferred?.length ? { deferred } : {}) }
							: {}),
					};
					return persist(
						state,
						controller,
						command.kind === "correct" && !previous,
					);
				},
			},
			async *model(turn, signal, context) {
				const live = await current(turn.runId);
				if (
					live?.revision !== modelRevision ||
					controller.signal.aborted ||
					signal.aborted
				)
					return;
				yield* model(
					{ ...turn, assignmentId, evidence: structuredClone(evidence) },
					AbortSignal.any([signal, controller.signal]),
					withEvidence(context, evidence),
				);
			},
		});
		try {
			for await (const event of worker.run(action)) {
				const saved = await load();
				if (
					saved?.current.runId !== runId ||
					saved.current.revision !== event.revision
				)
					break;
				modelRevision = event.revision;
				const inspect = inspection(saved, controller.signal);
				const requested =
					command.kind === "retryReceipt" && event.kind === "resumed"
						? command.request
						: undefined;
				if (requested) await inspect.retry(requested);
				if (requested && (await current(runId))?.revision !== modelRevision)
					break;
				yield { ...event, assignmentId };
				if (
					saved.current.status !== "running" ||
					!saved.previous.length ||
					(await current(runId))?.revision !== modelRevision
				)
					continue;
				if (event.kind === "progress") {
					if (await changed(saved)) break;
					continue;
				}
				const checked = await inspect.collect(requested);
				evidence = checked.evidence;
				unresolved = checked.request;
				if (unresolved) {
					interrupted = saved;
					break;
				}
			}
			if (
				interrupted &&
				(await current(runId))?.revision === interrupted.current.revision
			) {
				deferred = outstanding(interrupted).filter(
					(request) =>
						!isDeepStrictEqual(request, unresolved) &&
						!evidence.some(({ runId, call }) =>
							isDeepStrictEqual(request, { runId, call }),
						),
				);
				for await (const paused of worker.run({
					...position(interrupted.current),
					kind: "suspend",
				})) {
					const waiting = unresolved && {
						...paused,
						assignmentId,
						kind: "unresolved" as const,
						request: unresolved,
						evidence,
					};
					if (waiting && (await isCurrent(waiting))) yield waiting;
					else if ((await current(runId))?.revision === paused.revision)
						yield* run({ ...position(paused), kind: "resume" });
				}
				return;
			}
		} catch (error) {
			const saved = await load();
			if (!saved || saved.current.runId === runId) {
				if (controller.signal.aborted) return;
				throw error;
			}
			if (!saved.previous.some((p) => p.runId === runId)) throw error;
		}
		const saved = await load();
		if (saved && saved.current.runId !== runId) yield superseded(saved, runId);
	}
	return { run, isCurrent, retryDelivery, dispatcher };
}
