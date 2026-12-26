import {
	checkDeliveries,
	priorFacts,
	type CheckedPolicy,
} from "./deliverables.ts";
import { isDeepStrictEqual } from "node:util";
import {
	activeChecklists,
	reviseChecklist,
	sameOperation,
	validateChecklist,
	workingChecklist,
	type ActiveChecklist,
	type Checklist,
	type ChecklistItem,
	type ChecklistOptions,
} from "./checklist.ts";
export type {
	Checklist,
	ChecklistItem,
	ChecklistOptions,
	ChecklistStep,
} from "./checklist.ts";
import {
	actionOnly,
	actionRecord,
	answerReads,
	carryInputs,
	closeDependencies,
	currentReads,
	type Dependency,
	fileView,
	hasFileReads,
	inheritReads,
	isFileRead,
	proposalInput,
	readAccess,
	readHistory,
	recordBatch,
	referenceFor,
	savePreviousInputs,
	selectedObservations,
	suppliedReads,
	unavailableFile,
} from "./file-evidence.ts";
import {
	createHarness,
	protocolVersion,
	type Adapters,
	type Command,
	type Engine,
	type Event,
	type Model,
	type ModelContext,
	type RunState,
	type Tool,
	type ToolResult,
	type Turn,
} from "./index.ts";
import {
	attemptedCount,
	compatible,
	journalGuard,
	observeReceipts,
} from "./recovery.ts";
import { workerChecks, type WorkerStore } from "./worker-inputs.ts";
import { fingerprint, selectedRead } from "./selection-checkpoint.ts";
import {
	createRecoverableDispatcher,
	type PendingEvent,
	type RecoveryOptions,
	type RecoveryRecord,
	type ToolRequest,
} from "./tools.ts";

type Awaitable<T> = T | Promise<T>;
type Position = Pick<RunState, "version" | "runId" | "revision">;
export type AssignmentState = {
	assignmentId: string;
	revision: number;
	current: RunState;
	previous: RunState[];
	checklist?: Checklist;
	unresolved?: ToolRequest;
	deferred?: ToolRequest[];
	proposal?: {
		evidence: ToolResult[];
		retained?: ToolResult[];
		withheld?: string[];
		checkpoint?: RunState["checkpoint"];
	};
	restored?: number;
	answerInputs?: RunState["fileDependencies"];
	reviewDelivery?: true;
	replaced?: RunState["pending"];
};
export interface AssignmentStore {
	load(assignmentId: string): Awaitable<AssignmentState | undefined>;
	commit(state: AssignmentState, previousRevision: number): Awaitable<boolean>;
}
export interface AssignmentOptions extends Omit<Adapters, "model" | "store"> {
	assignmentId: string;
	store: AssignmentStore;
	checklist?: ChecklistOptions;
	model(
		turn: Turn & {
			assignmentId: string;
			evidence: ToolResult[];
			checklist?: ChecklistItem[];
		},
		signal: AbortSignal,
		context?: ModelContext,
	): ReturnType<Model>;
	applies(request: ToolRequest, input: string): Awaitable<boolean>;
	recovery?: Omit<RecoveryOptions, "store" | "verifyResult"> & {
		mayShowResult?(definition: Tool): boolean;
	};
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

function restoredResults(record: AssignmentState) {
	return record.current.results.slice(0, record.restored ?? 0);
}

function proposalEvidence(record: AssignmentState) {
	const { proposal } = record;
	if (!proposal) return [];
	return [
		...proposal.evidence,
		...(proposal.retained ?? record.current.results),
	];
}

function withPending(run: RunState, evidence: ToolResult[]) {
	if (!run.pending.length) return run;
	const pending = run.pending.map(
		(call): ToolResult =>
			evidence.find(
				(result) =>
					result.runId === run.runId && isDeepStrictEqual(result.call, call),
			) ?? {
				runId: run.runId,
				call,
				outcome: { kind: "failed", reason: unavailableFile },
			},
	);
	return {
		...run,
		...recordBatch(run, pending),
		results: [...run.results, ...pending],
	};
}

function checkRecord(record: AssignmentState, id: string) {
	if (record.checklist !== undefined) validateChecklist(record.checklist);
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
		const prior = [...record.previous, record.current].find(
			(run) => run.runId === request.runId,
		);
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
	if (
		record.restored !== undefined &&
		(!Number.isSafeInteger(record.restored) ||
			record.restored < 1 ||
			record.restored > record.current.results.length)
	)
		throw new Error("Invalid restored operations");
	if (record.proposal) {
		if (
			!Array.isArray(record.proposal.evidence) ||
			(record.proposal.withheld !== undefined &&
				(!Array.isArray(record.proposal.withheld) ||
					!record.proposal.withheld.every(
						(entry) => typeof entry === "string",
					))) ||
			(!record.proposal.evidence.length && !record.current.results.length) ||
			(record.proposal.retained !== undefined &&
				(!Array.isArray(record.proposal.retained) ||
					!record.proposal.retained.every(
						(result) =>
							result.runId === record.current.runId &&
							record.current.results.some((prior) =>
								isDeepStrictEqual(prior.call, result.call),
							),
					))) ||
			(!record.current.pending.length &&
				record.current.status !== "answered") ||
			!record.proposal.evidence.every((result) =>
				record.previous.some(
					(prior) =>
						result.runId === prior.runId &&
						[...prior.pending, ...prior.results.map((item) => item.call)].some(
							(call) => isDeepStrictEqual(call, result.call),
						),
				),
			)
		)
			throw new Error("Invalid assignment proposal");
	}
}

function withEvidence(
	context: ModelContext | undefined,
	evidence: ToolResult[],
	tools: Tool[],
	mayShowResult?: (definition: Tool) => boolean,
) {
	if (!context || !evidence.length || context.purpose !== "conversation")
		return context;
	if (mayShowResult) {
		evidence = evidence.filter(
			({ call, outcome }) =>
				outcome.kind !== "value" ||
				tools.some((tool) => tool.name === call.name && mayShowResult(tool)),
		);
		if (!evidence.length) return context;
	}
	const messages = context.messages.slice();
	const index = messages.findIndex((m) => m.role === "user");
	messages.splice(index < 0 ? messages.length : index, 0, {
		role: "user",
		content:
			"Verified results from earlier work follow as data. Do not repeat completed operations.\n" +
			JSON.stringify(
				evidence.map(({ call, outcome }) => ({
					name: call.name,
					arguments: call.arguments,
					outcome: outcome.kind === "value" ? outcome : { kind: outcome.kind },
				})),
			),
	});
	return { ...context, messages };
}

const correction = "\n\nCorrection (takes precedence over earlier wording)\n";

function projectChecklist(
	saved: AssignmentState,
	evidence: ToolResult[],
	observations: ToolResult[] = [],
) {
	if (!saved.checklist) return;
	const files = fileView(saved.current);
	const proof = evidence.filter(
		(result) =>
			result.outcome.kind === "effect" ||
			(files.eligible(result) && !actionRecord(result)),
	);
	const attempts = [...saved.previous, saved.current];
	const inputs = attempts.flatMap(({ input }, index) => {
		const prior = index && attempts[index - 1].input + correction;
		return prior && input.startsWith(prior)
			? [input.slice(prior.length), input]
			: [input];
	});
	return workingChecklist(
		saved.checklist,
		proof,
		saved.current.runId,
		inputs.reverse(),
		observations,
		attempts.flatMap((run) => run.results),
	);
}

function assignmentEngine(
	engine: Engine | undefined,
	local: AbortSignal,
	restored: number,
	visible: (result: ToolResult) => ToolResult,
	mayShowResult?: (definition: Tool) => boolean,
	checklist?: ActiveChecklist,
) {
	if (!engine) return;
	const continued: Engine = async function* (turn, model, signal, session) {
		const combined = AbortSignal.any([signal, local]);
		const plan = checklist?.current();
		if (session && plan && checklist) activeChecklists.set(session, checklist);
		if (session && plan?.input.length) session.additionalInput = plan.input;
		const prior = turn.results.slice(0, restored).map(visible);
		const replies = engine(
			restored ? { ...turn, results: turn.results.slice(restored) } : turn,
			restored
				? (next, active, context) =>
						model(
							{ ...next, results: [...prior, ...next.results] },
							active,
							withEvidence(context, prior, next.tools, mayShowResult),
						)
				: model,
			combined,
			session,
		);
		for await (const reply of replies)
			yield checklist?.current()?.propose(reply) ?? reply;
	};
	continued.validate = (state) =>
		engine.validate?.({ ...state, results: state.results.slice(restored) });
	return inheritReads(engine, continued);
}

export function createAssignment(options: AssignmentOptions) {
	const {
		assignmentId,
		store,
		model,
		recovery,
		applies,
		checklist: planning,
		...adapters
	} = options;
	const assignmentStore: WorkerStore = store;
	const checks = assignmentStore[workerChecks];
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

	function externalInputs(saved: AssignmentState, signal: AbortSignal) {
		const { version, runId, input, instructions, tools } = saved.current;
		const turn = { version, runId, input, instructions, tools, results: [] };
		let source: ReturnType<typeof suppliedReads>;
		return async (key: Dependency, earlier = false) => {
			try {
				source ??= suppliedReads(adapters.engine, turn, signal);
				const records = await (await source)?.(key);
				if (!records?.length) return false;
				for (const { result } of records) {
					const tool = tools.find((item) => item.name === result.call.name);
					if (
						!tool ||
						(recovery?.mayShowResult && !recovery.mayShowResult(tool))
					)
						return false;
					if (
						earlier &&
						!(await applies(
							structuredClone({ runId: result.runId, call: result.call }),
							input,
						))
					)
						return false;
				}
				const check = currentReads(
					[],
					adapters.verifyResult,
					signal,
					true,
					undefined,
					records,
				);
				return !!check && check();
			} catch {
				signal.throwIfAborted();
				return false;
			}
		};
	}

	const protectedActions = new WeakSet<ToolResult>();
	function withheld(results: ToolResult[]) {
		return results.flatMap((result) =>
			protectedActions.has(result) ? [referenceFor(result).digest] : [],
		);
	}
	function sameEvidence(left: ToolResult[], right: ToolResult[]) {
		return (
			isDeepStrictEqual(left, right) &&
			isDeepStrictEqual(withheld(left), withheld(right))
		);
	}
	function safeResult(result: ToolResult) {
		return protectedActions.has(result) ? actionOnly(result) : result;
	}

	async function originalGroups(state: RunState) {
		const { runId, results } = state;
		if (
			!recovery ||
			state.fileBatches?.length ||
			results.length < 2 ||
			!hasFileReads(results)
		)
			return state;
		const fileBatches: string[][] = [];
		for (let offset = 0; offset < results.length; ) {
			const batch = await recovery.journal.load(runId, offset);
			if (
				batch?.runId === runId &&
				batch.offset === offset &&
				batch.entries.length &&
				batch.entries.every(({ call }, index) =>
					isDeepStrictEqual(call, results[offset + index]?.call),
				)
			) {
				fileBatches.push(batch.entries.map(({ call }) => call.id));
				offset += batch.entries.length;
			} else offset++;
		}
		return fileBatches.length ? { ...state, fileBatches } : state;
	}

	function usesFiles(run: RunState) {
		return (
			run.fileInputs?.length ||
			run.fileDependencies?.length ||
			hasFileReads(run.results)
		);
	}

	async function canUse(turn: Turn, result: ToolResult) {
		const { runId, call } = result;
		const tool = turn.tools.find((entry) => entry.name === call.name);
		return (
			!!tool &&
			(!recovery?.mayShowResult || recovery.mayShowResult(tool)) &&
			!actionRecord(result) &&
			(await applies(structuredClone({ runId, call }), turn.input)) === true
		);
	}

	async function observationsFor(
		saved: AssignmentState,
		signal: AbortSignal,
		references = saved.checklist?.observations,
	) {
		if (!references?.length || !saved.checklist) return [];
		const selected = await selectedObservations(
			adapters.engine,
			saved.current,
			signal,
			references,
		);
		const values: ToolResult[] = [];
		const files = fileView(saved.current);
		for (const result of selected ?? []) {
			if (
				files.eligible(result) &&
				saved.checklist.steps.some(
					(s) =>
						s.expected === "value" && sameOperation(s.operation, result.call),
				) &&
				(await canUse(saved.current, result))
			)
				values.push(result);
		}
		return values;
	}

	async function supported(
		saved: AssignmentState,
		evidence: ToolResult[],
		signal: AbortSignal,
		refreshing?: Set<string>,
	) {
		const attempts = [...saved.previous, saved.current];
		const selected =
			saved.checklist && evidence.some((item) => item.outcome.kind === "value")
				? readAccess(adapters.engine, saved.current, signal)
				: undefined;
		if (
			!selected &&
			!checks &&
			!hasFileReads(evidence) &&
			!attempts.some(usesFiles)
		)
			return evidence;
		const identity = (result: ToolResult) =>
			JSON.stringify([result.runId, result.call.id]);
		const verified = new Map(
			evidence.map((result) => [identity(result), result]),
		);
		const available = new Set<string>();
		const local = new Set(attempts.map((item) => item.runId));
		const verifyInput = externalInputs(saved, signal);
		const authorize =
			selected ?? readAccess(adapters.engine, saved.current, signal);
		const keep = new Map<ToolResult, ToolResult>();
		for (const run of attempts) {
			const state = withPending(await originalGroups(run), evidence);
			const view = fileView(state);
			const previous =
				selected && run !== saved.current
					? readAccess(adapters.engine, run, signal)
					: undefined;
			for (const [index, result] of state.results.entries()) {
				const item = verified.get(identity(result));
				if (!item || !isDeepStrictEqual(item.call, result.call)) continue;
				if (
					run === saved.current &&
					index >= (saved.restored ?? 0) &&
					view.retired.has(result)
				) {
					keep.set(item, item);
					continue;
				}
				if (
					isFileRead(result) ||
					(selected && result.outcome.kind === "value" && !actionRecord(result))
				) {
					const tool = run.tools.find((tool) => tool.name === result.call.name);
					if (
						!tool ||
						!saved.current.tools.some((entry) =>
							isDeepStrictEqual(entry, tool),
						) ||
						(recovery?.mayShowResult && !recovery.mayShowResult(tool))
					)
						continue;
					if (
						(authorize && !(await authorize(item, tool))) ||
						(previous && !(await previous(item, tool)))
					) {
						if (
							selected &&
							run === saved.current &&
							selectedRead(state.checkpoint, item.call)
						)
							refreshing?.add(item.call.id);
						continue;
					}
				}
				const sources = view.origins(index);
				for (const key of sources ?? [])
					if (
						!available.has(key.digest) &&
						!local.has(key.runId) &&
						(await verifyInput(key, run !== saved.current))
					)
						available.add(key.digest);
				if (
					!sources?.every((source) => available.has(source.digest)) ||
					(checks && !(await checks.available(saved, item, evidence)))
				) {
					if (actionRecord(item)) {
						const receipt = { ...item };
						protectedActions.add(receipt);
						keep.set(item, receipt);
					}
					continue;
				}
				carryInputs(item, sources);
				available.add(referenceFor(item).digest);
				keep.set(item, item);
			}
		}
		return evidence.flatMap((result) => keep.get(result) ?? []);
	}

	async function currentDelivery(saved: AssignmentState) {
		const {
			deliveries,
			version,
			runId,
			input,
			instructions,
			tools,
			results,
			revision,
		} = saved.current;
		const policy = adapters.answers;
		if (!policy) return !deliveries;
		if (deliveries && !deliveries.length) return false;
		const visible = saved.proposal?.retained ?? results;
		const files = fileView(saved.current);
		const turn = {
			version,
			runId,
			input,
			instructions,
			tools,
			results: visible.flatMap((result) =>
				files.eligible(result)
					? [safeResult(result)]
					: actionRecord(result)
						? [actionOnly(result)]
						: [],
			),
		};
		const signal = active.controller.signal;
		try {
			const subjects = structuredClone(policy.subjects(structuredClone(turn)));
			if (!deliveries) {
				if (subjects.some((item) => item.kind === "deliverable")) return false;
			} else {
				const checked = await checkDeliveries(policy, subjects, turn, signal);
				if (
					!isDeepStrictEqual(deliveries, checked) ||
					(await current(runId))?.revision !== revision
				)
					return false;
			}
			if (
				saved.checklist?.observations?.length ||
				saved.answerInputs?.length ||
				usesFiles(saved.current) ||
				(saved.proposal && saved.previous.some(usesFiles)) ||
				hasFileReads(saved.proposal?.evidence ?? [])
			)
				return validProposal(saved);
			return true;
		} catch (error) {
			if (signal.aborted || (await current(runId))?.revision !== revision)
				return false;
			throw error;
		}
	}

	async function isCurrent(
		event: AssignmentEvent | Delivery,
		verified?: (previous: ToolResult[]) => void,
	) {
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
			event.revision !== state.revision ||
			(saved?.checklist &&
				(event.kind === "calls" || event.kind === "resumed") &&
				!isDeepStrictEqual(
					state.pending,
					event.kind === "calls" ? event.calls : event.pending,
				))
		)
			return false;
		if (event.kind === "unresolved") {
			if (
				!saved ||
				state.status !== "suspended" ||
				!isDeepStrictEqual(saved.unresolved, event.request) ||
				(await supported(saved, event.evidence, new AbortController().signal))
					.length !== event.evidence.length
			)
				return false;
			try {
				for (;;) {
					const inspect = inspection(
						saved,
						new AbortController().signal,
						"journal",
					);
					for (const result of event.evidence) {
						const { runId, call } = result;
						if (
							isFileRead(result) &&
							runId !== state.runId &&
							!(await applies(structuredClone({ runId, call }), state.input))
						)
							return false;
						const checked = await inspect.check({ runId, call });
						if (
							checked
								? !isDeepStrictEqual(checked.results[0], result)
								: (await adapters.verifyResult(structuredClone(result))) !==
									true
						)
							return false;
					}
					const report = await inspect.check(event.request);
					const outcome = report?.results[0]?.outcome;
					if (
						report &&
						!report.unresolved &&
						(!outcome ||
							outcome.kind === "effect" ||
							(outcome.kind === "value" && !inspect.confirmed(event.request)))
					)
						return false;
					if (await inspect.unchanged()) break;
				}
			} catch (error) {
				if ((await current(state.runId))?.revision !== state.revision)
					return false;
				throw error;
			}
			return (await current(state.runId))?.revision === state.revision;
		}
		if (saved && !(await validProposal(saved))) return false;
		if (
			(event.kind === "candidate" || event.kind === "saved") &&
			(state.status !== "answered" ||
				state.candidate !== event.text ||
				!saved ||
				!(await currentDelivery(saved)))
		)
			return false;
		if (typeof verified === "function" && saved?.previous.length) {
			if (event.kind === "cancelled" && state.status === "cancelled") {
				const { evidence } = await review(
					saved,
					"journal",
					new AbortController().signal,
				);
				if ((await current(state.runId))?.revision !== state.revision)
					return false;
				verified(
					evidence.filter((item) => item.runId !== state.runId).map(safeResult),
				);
			} else if (saved.proposal)
				verified(structuredClone(saved.proposal.evidence.map(safeResult)));
		}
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
		if (
			status === "answered" &&
			typeof candidate === "string" &&
			(await validProposal(saved)) &&
			(await currentDelivery(saved))
		)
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
			store: {
				async load(runId) {
					const saved = await load();
					if (saved?.current.runId === runId && (await validProposal(saved)))
						return saved.current;
				},
			},
			verifyResult: adapters.verifyResult,
		});

	function localSignal(signal?: AbortSignal) {
		const local = active.tools.signal;
		return signal ? AbortSignal.any([local, signal]) : local;
	}

	async function replaceUnused(saved: AssignmentState) {
		if (!recovery || !saved.replaced || !saved.current.pending.length) return;
		const { runId, pending, results } = saved.current;
		const { journal } = recovery;
		const offset = results.length;
		const record = await journal.load(runId, offset);
		if (
			!record?.entries.every((entry) => entry.kind === "ready") ||
			!compatible(
				record,
				{ ...saved.current, pending: saved.replaced },
				() => false,
			) ||
			isDeepStrictEqual(pending, saved.replaced)
		)
			return;
		const guard = journalGuard({ load: current }, runId, journal);
		guard?.(journal, offset, record);
		const next: RecoveryRecord = {
			...record,
			revision: record.revision + 1,
			entries: pending.map((call) => ({ kind: "ready", call })),
			failures: record.failures.filter(({ index }) =>
				isDeepStrictEqual(record.entries[index].call, pending[index]),
			),
		};
		delete next.receiptCheck;
		try {
			if (await journal.commit(next, record.revision)) {
				guard?.(journal, offset, next);
				return;
			}
		} catch (error) {
			const latest = await journal.load(runId, offset);
			if (!isDeepStrictEqual(latest, next)) throw error;
			guard?.(journal, offset, latest);
			return;
		}
		const latest = await journal.load(runId, offset);
		if (!latest || latest.revision <= record.revision)
			throw new Error("Could not save the replacement calls");
		if (
			!isDeepStrictEqual(
				latest.entries.map((entry) => entry.call),
				pending,
			)
		)
			return replaceUnused(saved);
		guard?.(journal, offset, latest);
	}

	async function dispatch(
		method: "dispatch" | "retryDelivery",
		event: PendingEvent,
		signal?: AbortSignal,
	) {
		if (!recovery || !connected)
			throw new Error("Restore the original journal");
		const local = localSignal(signal);
		const saved = await load();
		if (
			method === "dispatch" &&
			!local.aborted &&
			saved?.replaced &&
			saved.current.runId === event.runId &&
			saved.current.revision === event.revision &&
			saved.current.status === "waiting" &&
			isDeepStrictEqual(
				saved.current.pending,
				event.kind === "calls" ? event.calls : event.pending,
			) &&
			(await validProposal(saved))
		)
			await replaceUnused(saved);
		if (!saved?.proposal || saved.current.runId !== event.runId)
			return connected[method](event, local);
		const revoke = new AbortController();
		const evidence = proposalEvidence(saved);
		const release = observeReceipts(recovery.journal, (proof) => {
			if (
				evidence.some(
					(prior) =>
						prior.runId === proof.runId &&
						isDeepStrictEqual(prior.call, proof.call) &&
						!isDeepStrictEqual(prior, proof),
				)
			)
				revoke.abort();
		});
		try {
			return await connected[method](
				event,
				AbortSignal.any([local, revoke.signal]),
			);
		} finally {
			release();
		}
	}

	const dispatcher: typeof connected = connected && {
		discover: connected.discover,
		dispatch: (event, signal) => dispatch("dispatch", event, signal),
		retryDelivery: (event, signal) => dispatch("retryDelivery", event, signal),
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
			if (!Array.isArray(batch.entries))
				throw new Error("Invalid saved operation batch");
			const size = attemptedCount(batch);
			if (
				batch.runId !== runId ||
				batch.offset !== offset ||
				!size ||
				offset + size > results.length ||
				!batch.entries.slice(size).every((entry) => entry.kind === "ready") ||
				!batch.entries
					.slice(0, size)
					.every((entry, i) =>
						isDeepStrictEqual(entry.call, results[offset + i].call),
					)
			)
				throw new Error("Invalid saved operation batch");
			if (index < offset + size) {
				const entry = batch.entries[index - offset];
				if (
					entry.kind !== "confirmed" &&
					(entry.kind !== "stored" || entry.result.outcome.kind === "value")
				)
					return;
				return {
					...previous,
					results: results.slice(0, offset),
					pending: batch.entries.map((entry) => entry.call),
				};
			}
			offset += size;
		}
	}

	function inspection(
		saved: AssignmentState,
		signal: AbortSignal,
		recheck?: ToolResult[] | "journal",
		pendingCalls?: RunState["pending"],
	) {
		const refreshing = new Set<string>();
		const snapshots: {
			runId: string;
			offset: number;
			record: RecoveryRecord | undefined;
		}[] = [];
		async function unchanged() {
			for (const { runId, offset, record } of snapshots) {
				if (
					!isDeepStrictEqual(
						await recovery?.journal.load(runId, offset),
						record,
					)
				)
					return false;
			}
			return true;
		}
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
			if (recheck) {
				const offset = previous.results.length;
				snapshots.push({
					runId,
					offset,
					record: structuredClone(await recovery.journal.load(runId, offset)),
				});
			}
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
			if (
				!recovery ||
				(request.runId !== saved.current.runId && !(await relevant(request)))
			)
				return;
			const prior = [...saved.previous, saved.current].find(
				(run) => run.runId === request.runId,
			);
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
			async function blocked(request: ToolRequest) {
				for (const result of checked?.results ?? []) {
					if (!evidence.includes(result)) evidence.push(result);
				}
				return {
					evidence: await supported(saved, evidence, signal, refreshing),
					request,
				};
			}
			const attempts = [...saved.previous];
			if (saved.previous.length || saved.restored || saved.checklist)
				attempts.push({
					...saved.current,
					pending: [],
				});
			for (const previous of attempts) {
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
					if (runId !== saved.current.runId && !(await relevant(request)))
						continue;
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
					if (
						(await adapters.verifyResult(
							proposalInput(result, pendingCalls),
							runId === saved.current.runId
								? readHistory(result, () => previous.results.slice(index + 1))
								: undefined,
						)) === true
					)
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
			return {
				evidence: await supported(saved, evidence, signal, refreshing),
				request: undefined,
			};
		}
		return {
			unchanged,
			confirmed: ({ runId, call }: ToolRequest) =>
				snapshots.some(
					(snapshot) =>
						snapshot.runId === runId &&
						snapshot.record?.entries.some(
							(item) =>
								item.kind === "confirmed" && isDeepStrictEqual(item.call, call),
						),
				),
			async collect(retry?: ToolRequest) {
				const checked = { ...(await collect(retry)), refreshing };
				const allowed = recovery?.mayShowResult;
				if (!saved.checklist || !allowed) return checked;
				const evidence = checked.evidence.filter(
					({ call, outcome }) =>
						outcome.kind !== "value" ||
						saved.current.tools.some(
							(tool) => tool.name === call.name && allowed(tool),
						),
				);
				return { ...checked, evidence };
			},
			reconcile,
			check: (request: ToolRequest) => checkRequested(request, false),
			retry: (request: ToolRequest) => checkRequested(request, true),
		};
	}

	async function review(
		saved: AssignmentState,
		evidence: ToolResult[] | "journal",
		signal: AbortSignal,
		pending = saved.current.pending,
	) {
		for (;;) {
			const inspect = inspection(saved, signal, evidence, pending);
			const checked = await inspect.collect();
			if (await inspect.unchanged()) return checked;
		}
	}

	async function validProposal(saved: AssignmentState) {
		const state = saved.current;
		if (checks && state.status === "cancelled") return true;
		if (
			checks &&
			(state.pending.length ||
				state.status === "answered" ||
				((state.status === "running" || state.status === "suspended") &&
					!saved.restored &&
					!saved.previous.length)) &&
			!(await checks.current(saved))
		)
			return false;
		const sources = [
			...(state.fileDependencies ?? []),
			...(saved.answerInputs ?? []),
		];
		const checkFiles =
			!saved.proposal &&
			(state.pending.length || state.status === "answered") &&
			state.candidate !== unavailableFile &&
			hasFileReads(state.results);
		const history =
			(state.pending.length || state.status === "answered") &&
			state.candidate !== unavailableFile &&
			sources.length;
		const journal =
			(checks || saved.previous.length || saved.checklist) &&
			state.pending.length &&
			state.status !== "cancelled" &&
			recovery?.journal;
		const planned =
			saved.checklist && state.pending.length && state.status !== "cancelled";
		const references =
			(planned || state.status === "answered") && saved.checklist?.observations;
		if (
			!saved.proposal &&
			!journal &&
			!checkFiles &&
			!history &&
			!planned &&
			!references
		)
			return (
				!checks || (await current(state.runId))?.revision === state.revision
			);
		const signal = new AbortController().signal;
		try {
			const observations = references
				? await observationsFor(saved, signal)
				: [];
			if (references && observations.length !== references.length) return false;
			if (history) {
				const { expired } = fileView(state);
				const check = externalInputs(saved, signal);
				for (const key of sources) {
					if (!expired.has(key.digest) && !(await check(key))) return false;
				}
			}
			if (checkFiles) {
				const view = fileView(state);
				for (const result of state.results) {
					if (view.retired.has(result) || !isFileRead(result)) continue;
					if (
						(await adapters.verifyResult(
							proposalInput(result, state.pending),
						)) !== true
					)
						return false;
				}
				if (
					(await supported(saved, state.results, signal)).length !==
					state.results.length
				)
					return false;
			}
			if (journal) {
				const batch = await journal.load(state.runId, state.results.length);
				const stored = new Set(
					batch?.entries
						.filter(
							(entry) =>
								entry.kind === "stored" ||
								(entry.kind === "confirmed" && entry.result !== undefined),
						)
						.map((entry) => entry.call.id),
				);
				if (stored.size) {
					const verified = await inspection(saved, signal, "journal").reconcile(
						state,
						stored,
					);
					if (verified.results.length !== stored.size) return false;
				}
			}
			if (saved.proposal || planned) {
				const evidence = saved.proposal ? proposalEvidence(saved) : [];
				const checked = await review(saved, evidence, signal);
				if (
					checked.request ||
					!isDeepStrictEqual(checked.evidence, evidence) ||
					(planned &&
						!projectChecklist(saved, checked.evidence, observations)?.permits(
							state.pending,
						)) ||
					!isDeepStrictEqual(
						withheld(checked.evidence),
						saved.proposal?.withheld ?? [],
					)
				)
					return false;
				for (const [index, item] of checked.evidence.entries())
					if (protectedActions.has(item)) protectedActions.add(evidence[index]);
			}
		} catch (error) {
			if (
				(await current(saved.current.runId))?.revision !==
				saved.current.revision
			)
				return false;
			throw error;
		}
		return (
			(await current(saved.current.runId))?.revision === saved.current.revision
		);
	}

	async function completedPrefix(prior: RunState, verified: ToolResult[]) {
		if (!recovery || verified.length === prior.pending.length) return verified;
		const batch = await recovery.journal.load(
			prior.runId,
			prior.results.length,
		);
		if (!batch) return verified;
		const results = new Map(verified.map((result) => [result.call.id, result]));
		const prefix: ToolResult[] = [];
		for (const entry of batch.entries) {
			if (entry.kind === "ready") break;
			const result =
				results.get(entry.call.id) ??
				(entry.kind === "stored" && entry.result.outcome.kind === "value"
					? entry.result
					: undefined);
			if (
				!result ||
				!isDeepStrictEqual(result.call, prior.pending[prefix.length])
			)
				throw new Error("Invalid saved operation batch");
			prefix.push(result);
		}
		return prefix;
	}

	async function* rewind(
		saved: AssignmentState,
		suspend = false,
		retry?: ToolRequest,
		reviewDelivery = false,
	): AsyncGenerator<AssignmentEvent, void> {
		const prior = saved.current;
		const next: RunState = {
			...prior,
			status: "suspended",
			revision: prior.revision + 1,
		};
		const updated: AssignmentState = {
			assignmentId,
			revision: saved.revision + 1,
			current: next,
			previous: saved.previous,
			...(saved.checklist ? { checklist: saved.checklist } : {}),
			...(reviewDelivery ? { reviewDelivery: true } : {}),
			...(saved.restored ? { restored: saved.restored } : {}),
		};
		let retained: ToolResult[] = [];
		if (prior.pending.length && recovery) {
			await replaceUnused(saved);
			const inspector = inspection(saved, new AbortController().signal);
			if (retry) await inspector.retry(retry);
			const report = await inspector.reconcile(
				prior,
				new Set(prior.pending.map((call) => call.id)),
			);
			retained = report.results;
			if (report.unresolved) {
				updated.proposal = saved.proposal;
				updated.unresolved = report.unresolved;
			} else {
				retained = await completedPrefix(prior, retained);
				if (!retained.length) updated.replaced = prior.pending;
			}
		}
		if (!updated.unresolved) {
			delete next.candidate;
			delete next.deliveries;
			delete next.checkpoint;
			next.pending = [];
			if (retained.length) Object.assign(next, recordBatch(prior, retained));
			else if (prior.pending.length && next.fileInputs)
				next.fileInputs = next.fileInputs.filter(
					({ first }) => first !== prior.pending[0].id,
				);
			if (prior.results.length || retained.length) {
				next.results = [...prior.results, ...retained];
				updated.restored = next.results.length;
			} else if (saved.proposal?.checkpoint !== undefined)
				next.checkpoint = saved.proposal.checkpoint;
			closeDependencies(next);
		}
		if (!(await persist(updated, new AbortController(), true)))
			throw new Error("Stale revision. Reload this assignment.");
		if (suspend) yield { ...position(next), assignmentId, kind: "suspended" };
		else if (updated.unresolved) {
			const proof = await inspection(
				updated,
				new AbortController().signal,
				"journal",
			).collect();
			const event = {
				...position(next),
				assignmentId,
				kind: "unresolved" as const,
				request: updated.unresolved,
				evidence: await supported(
					updated,
					[...proof.evidence, ...retained],
					new AbortController().signal,
				),
			};
			if (await isCurrent(event)) yield event;
			else if ((await current(next.runId))?.revision === next.revision)
				yield* run({ ...position(next), kind: "resume" });
		} else yield* run({ ...position(next), kind: "resume" });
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
		if (
			original &&
			((command.kind === "resume" &&
				original.current.pending.length &&
				original.unresolved?.runId === original.current.runId) ||
				((command.kind === "resume" ||
					(command.kind === "results" &&
						(checks || original.checklist) &&
						recovery &&
						original.current.status === "waiting") ||
					(command.kind === "suspend" &&
						original.current.status === "answered")) &&
					!(await validProposal(original))))
		) {
			yield* rewind(original, command.kind === "suspend");
			return;
		}
		if (
			original?.current.status === "answered" &&
			(command.kind === "resume" || command.kind === "suspend") &&
			!(await currentDelivery(original))
		) {
			yield* rewind(original, command.kind === "suspend", undefined, true);
			return;
		}
		if (command.kind === "retryReceipt") {
			if (
				!original?.unresolved ||
				original.current.status !== "suspended" ||
				!isDeepStrictEqual(original.unresolved, command.request)
			)
				throw new Error(
					"Retry the outstanding operation on the current assignment",
				);
			if (
				original.unresolved.runId === original.current.runId &&
				original.current.pending.some((call) =>
					isDeepStrictEqual(call, command.request.call),
				)
			) {
				yield* rewind(original, false, command.request);
				return;
			}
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
				input: input + correction + command.input,
				instructions,
				tools,
			};
		} else action = command;
		const { runId } = action;
		const checklist =
			command.kind === "start" || command.kind === "correct"
				? reviseChecklist(original?.checklist, command.input, planning)
				: original?.checklist;
		let prefix =
			original?.current.runId === runId ? restoredResults(original) : [];
		let evidence: ToolResult[] = [];
		let observations: ToolResult[] = [];
		let plan: ReturnType<typeof workingChecklist> | undefined;
		let presented: ToolResult[] = [];
		const previousEvidence = () =>
			evidence.filter((item) => item.runId !== runId);
		function present(result: ToolResult) {
			if (
				actionRecord(result) &&
				evidence.some(
					(item) =>
						item.runId === result.runId &&
						item.call.id === result.call.id &&
						protectedActions.has(item),
				)
			)
				return actionOnly(result);
			return result;
		}
		function presentedTurn(turn: Turn) {
			return { ...turn, results: turn.results.map(present) };
		}
		const retained = () => evidence.filter((item) => item.runId === runId);
		let modelRevision: number;
		let unresolved = original?.unresolved;
		let deferred = original?.deferred;
		const controller = new AbortController();
		let visible = prefix;
		const view = (state: RunState) => [
			...visible,
			...state.results.slice(prefix.length),
		];
		let rebuild = false;
		if (
			(original?.previous.length ||
				original?.restored ||
				original?.checklist) &&
			(action.kind === "resume" || action.kind === "results")
		) {
			const { current } = original;
			const count =
				action.kind === "resume" && !current.pending.length
					? current.results.length
					: prefix.length;
			if (count) {
				const verified = await inspection(
					{
						...original,
						current: { ...current, results: current.results.slice(0, count) },
						previous:
							checks ||
							current.fileInputs?.some((item) => item.previous?.length)
								? original.previous
								: [],
						restored: count,
					},
					controller.signal,
					"journal",
				).collect();
				const currentEvidence = verified.evidence.filter(
					(item) => item.runId === runId,
				);
				visible = currentEvidence.filter((item) =>
					prefix.some((r) => r.call.id === item.call.id),
				);
				if (
					count > prefix.length &&
					!sameEvidence(
						currentEvidence,
						view(current).filter(
							(item) => !verified.refreshing.has(item.call.id),
						),
					)
				) {
					rebuild = true;
					prefix = current.results;
					visible = currentEvidence;
				}
			}
		}
		let interrupted: AssignmentState | undefined;
		async function changed(
			saved: AssignmentState,
			pending?: RunState["pending"],
		) {
			if (
				observations.length &&
				(
					await observationsFor(
						saved,
						controller.signal,
						observations.map(fingerprint),
					)
				).length !== observations.length
			) {
				interrupted = saved;
				return true;
			}
			if (
				!evidence.length &&
				!prefix.length &&
				!(saved.checklist && saved.current.results.length)
			)
				return false;
			const checked = await review(saved, evidence, controller.signal, pending);
			if (!checked.request && sameEvidence(checked.evidence, evidence))
				return false;
			evidence = checked.evidence;
			unresolved = checked.request;
			interrupted = saved;
			return true;
		}
		const { answers } = adapters;
		const reviewDelivery =
			original?.reviewDelivery && original.current.runId === runId;
		const refresh: Engine = async function* () {
			yield { kind: "candidate", text: "I can’t confirm delivery." };
		};
		const checkedAnswers: CheckedPolicy | undefined = answers && {
			[priorFacts]: () => previousEvidence().map(safeResult),
			subjects: (turn) => answers.subjects(presentedTurn(turn)),
			claims: (text, turn) =>
				reviewDelivery ? undefined : answers.claims(text, presentedTurn(turn)),
			inspectDelivery:
				answers.inspectDelivery &&
				((target, turn, signal) =>
					answers.inspectDelivery?.(
						target,
						presentedTurn(turn),
						AbortSignal.any([signal, controller.signal]),
					)),
			correct:
				!reviewDelivery && answers.correct
					? (request, signal) =>
							answers.correct?.(
								{ ...request, turn: presentedTurn(request.turn) },
								AbortSignal.any([signal, controller.signal]),
							)
					: undefined,
		};
		const delivery = { [answerReads]: [] as Dependency[] };
		const worker = createHarness({
			...adapters,
			engine: reviewDelivery
				? refresh
				: assignmentEngine(
						adapters.engine,
						controller.signal,
						visible.length,
						present,
						recovery?.mayShowResult,
						{ current: () => plan, canUse },
					),
			answers: checkedAnswers,
			store: {
				...delivery,
				async load(id) {
					const state = await current(id);
					if (!state || !prefix.length) return state;
					const projected = { ...state, results: view(state) };
					if (projected.fileDependencies && prefix.length !== visible.length)
						projected.fileDependencies = projected.fileDependencies.map(
							(key) =>
								key.position >= prefix.length
									? {
											...key,
											position: key.position - prefix.length + visible.length,
										}
									: key,
						);
					if (rebuild && state.revision === original?.current.revision)
						delete projected.checkpoint;
					return projected;
				},
				async commit(next, previous) {
					if (prefix.length) {
						if (
							next.pending.some((call) =>
								prefix.some((item) => item.call.id === call.id),
							)
						)
							throw new Error("Each call needs a unique ID");
						next = {
							...next,
							results: [...prefix, ...next.results.slice(visible.length)],
						};
						if (next.fileDependencies && prefix.length !== visible.length)
							next.fileDependencies = next.fileDependencies.map((key) =>
								key.position >= visible.length
									? {
											...key,
											position: key.position - visible.length + prefix.length,
										}
									: key,
							);
					}
					const saved = await load();
					const revision = saved?.revision ?? 0;
					if (previous) {
						if (
							saved?.current.runId !== runId ||
							saved.current.revision !== previous
						)
							return false;
						if (
							saved.current.status === "running" &&
							(next.status === "waiting" || next.status === "answered") &&
							(await changed(saved, next.pending))
						)
							return false;
					} else if (command.kind === "correct") {
						if (
							saved?.current.runId !== command.runId ||
							saved.current.revision !== command.revision
						)
							return false;
						await replaceUnused(saved);
					} else if (saved) return false;
					const history = saved?.previous ?? [];
					if (
						plan &&
						next.status === "answered" &&
						next.candidate !== undefined &&
						next.candidate !== unavailableFile
					)
						next.candidate = plan.answer(next.candidate, planning?.claims);
					let proposal: AssignmentState["proposal"];
					if (
						previous &&
						next.pending.length &&
						saved?.current.pending.length &&
						next.status !== "cancelled"
					)
						proposal = saved.proposal;
					else if (
						(next.status === "waiting" || next.status === "answered") &&
						(evidence.length ||
							prefix.length ||
							(checklist && next.results.length))
					) {
						proposal = { evidence: previousEvidence() };
						const hidden = withheld(evidence);
						if (hidden.length) proposal.withheld = hidden;
						if (next.pending.length) savePreviousInputs(next, presented);
						if (next.results.length) proposal.retained = retained();
						if (saved?.current.checkpoint !== undefined)
							proposal.checkpoint = saved.current.checkpoint;
					}
					const recorded = plan?.record(next.pending) ?? checklist;
					const state: AssignmentState = {
						assignmentId,
						revision: revision + 1,
						current: next,
						...(recorded ? { checklist: recorded } : {}),
						...(next.status === "answered" && delivery[answerReads].length
							? { answerInputs: delivery[answerReads] }
							: {}),
						...(reviewDelivery &&
						(next.status === "running" || next.status === "suspended")
							? { reviewDelivery: true }
							: {}),
						...(previous && prefix.length ? { restored: prefix.length } : {}),
						...(previous &&
						saved?.replaced &&
						next.results.length === saved.current.results.length &&
						next.status !== "answered"
							? { replaced: saved.replaced }
							: {}),
						...(proposal ? { proposal } : {}),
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
						(command.kind === "correct" && !previous) ||
							next.status === "cancelled" ||
							next.status === "suspended",
					);
				},
			},
			async *model(turn, signal, context) {
				const live = await load();
				if (
					live?.current.runId !== turn.runId ||
					live.current.revision !== modelRevision ||
					controller.signal.aborted ||
					signal.aborted ||
					(plan && (interrupted || (await changed(live))))
				)
					return;
				presented = previousEvidence();
				const prior = structuredClone(presented).map(present);
				if (plan && context?.purpose !== "compaction") {
					const { expectsRead } = plan;
					const shown = turn.results.filter(
						(result) =>
							result.runId !== turn.runId &&
							result.outcome.kind === "value" &&
							expectsRead(result.call),
					);
					if (shown.length) {
						const references = [
							...new Set([...observations, ...shown].map(fingerprint)),
						];
						observations = await observationsFor(
							live,
							controller.signal,
							references,
						);
						if (signal.aborted || controller.signal.aborted) return;
						if (observations.length !== references.length) {
							interrupted = live;
							return;
						}
						plan = projectChecklist(live, evidence, observations);
					}
				}
				const projection = context?.purpose === "compaction" ? undefined : plan;
				const prepared = withEvidence(
					context,
					prior,
					turn.tools,
					recovery?.mayShowResult,
				);
				const replies = model(
					{
						...presentedTurn(turn),
						assignmentId,
						evidence: prior,
						...(projection
							? { checklist: structuredClone(projection.items) }
							: {}),
					},
					AbortSignal.any([signal, controller.signal]),
					projection?.present(prepared) ?? prepared,
				);
				for await (const reply of replies)
					yield projection?.propose(reply) ?? reply;
			},
		});
		async function* advance() {
			try {
				yield* worker.run(action);
			} catch (error) {
				if (!interrupted) throw error;
			}
		}
		try {
			for await (const event of advance()) {
				const saved = await load();
				if (
					saved?.current.runId !== runId ||
					saved.current.revision !== event.revision
				)
					break;
				modelRevision = event.revision;
				if (saved.current.status === "waiting") await replaceUnused(saved);
				if (
					saved.current.status !== "suspended" &&
					!(await validProposal(saved))
				) {
					if ((await current(runId))?.revision !== modelRevision) break;
					yield* rewind(saved);
					return;
				}
				if (event.kind === "candidate" && !(await currentDelivery(saved))) {
					if ((await current(runId))?.revision !== modelRevision) break;
					yield* rewind(saved, !!reviewDelivery, undefined, true);
					return;
				}
				const inspect = inspection(saved, controller.signal);
				const requested =
					command.kind === "retryReceipt" && event.kind === "resumed"
						? command.request
						: undefined;
				if (requested) await inspect.retry(requested);
				if (requested && (await current(runId))?.revision !== modelRevision)
					break;
				if (
					event.kind === "progress" &&
					(hasFileReads(evidence) ||
						saved.previous.some(usesFiles) ||
						usesFiles(saved.current)) &&
					(await changed(saved))
				)
					break;
				yield event.kind === "candidate" && checklist
					? {
							...event,
							text: saved.current.candidate ?? event.text,
							assignmentId,
						}
					: { ...event, assignmentId };
				if (
					saved.current.status !== "running" ||
					(!saved.previous.length && !saved.restored && !saved.checklist) ||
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
				if (
					unresolved ||
					!sameEvidence(
						view(saved.current).filter(
							(item) => !checked.refreshing.has(item.call.id),
						),
						retained(),
					)
				) {
					interrupted = saved;
					break;
				}
				observations = (await observationsFor(saved, controller.signal)).filter(
					(observation) =>
						!retained().some((result) =>
							sameOperation(result.call, observation.call),
						),
				);
				plan = projectChecklist(saved, evidence, observations);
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
