import { isDeepStrictEqual } from "node:util";
import type {
	Adapters,
	RunState,
	Tool,
	ToolCall,
	ToolResult,
} from "./index.js";
import type { DispatchOptions, DispatchReport, ToolRequest } from "./tools.js";

type Awaitable<T> = T | Promise<T>;
type Failure = {
	index: number;
	reason:
		| "missing"
		| "unexpected"
		| "error"
		| "failed"
		| "interrupted"
		| "authorization";
};
type Entry = { call: ToolCall } & (
	| { kind: "ready" }
	| { kind: "started" | "uncertain" | "waiting"; runRevision: number }
	| { kind: "stored"; result: ToolResult }
	| { kind: "confirmed"; occurred: boolean }
);
export interface RecoveryRecord {
	version: 1;
	runId: string;
	offset: number;
	revision: number;
	tools: Tool[];
	entries: Entry[];
	userRetries: number;
	failures: Failure[];
}
export interface RecoveryJournal {
	load(runId: string, offset: number): Awaitable<RecoveryRecord | undefined>;
	commit(next: RecoveryRecord, previousRevision: number): Awaitable<boolean>;
}
type Evidence = (
	request: ToolRequest,
	signal: AbortSignal,
) => Awaitable<ToolResult | undefined>;
export interface RecoveryOptions extends DispatchOptions {
	journal: RecoveryJournal;
	read: Evidence;
	lookup?: Evidence;
	verifyResult: Adapters["verifyResult"];
}
export type Confirmation = ToolRequest & { occurred: boolean };
export interface Reconciliation {
	selected: ReadonlySet<string>;
	waiting?: ToolRequest;
	retry?: ToolRequest;
}
export interface RecoveryReport extends DispatchReport {
	unresolved?: ToolRequest;
	assisted: boolean;
	userConfirmations: number;
	userRetries: number;
	failures: Failure[];
}

type Check = (result: ToolResult, request: ToolRequest) => boolean;
type Halt = "cancelled" | "stale" | "unexpected" | "missing";
type Status = () => Promise<"cancelled" | "stale" | undefined>;
type Copy = <T>(value: T) => T | undefined;

export type Release = { index: number; reason?: "authorization" };
type JournalGuard = (
	journal: RecoveryJournal | undefined,
	offset: number,
	record?: RecoveryRecord,
	releasing?: Release,
) => Release | undefined;

const journalGuards = Symbol.for("@acuo/theseus/journal-guards/v1");
const shared = globalThis as {
	[journalGuards]?: WeakMap<object, Map<string, JournalGuard>>;
};

export function watchJournal(
	store: DispatchOptions["store"],
	journal: RecoveryJournal | undefined,
	runId: string,
	guard: JournalGuard,
) {
	shared[journalGuards] ??= new WeakMap();
	const guards = shared[journalGuards];
	const adapters = journal ? [store, journal] : [store];
	if (adapters.some((adapter) => guards.get(adapter)?.has(runId)))
		throw new Error("This request already has an active worker.");
	for (const adapter of adapters) {
		const runs = guards.get(adapter) ?? new Map<string, JournalGuard>();
		runs.set(runId, guard);
		guards.set(adapter, runs);
	}
	return () => {
		for (const adapter of adapters) {
			const runs = guards.get(adapter);
			if (runs?.get(runId) !== guard) continue;
			runs.delete(runId);
			if (!runs.size) guards.delete(adapter);
		}
	};
}

export function journalGuard(
	store: DispatchOptions["store"],
	runId: string,
	journal?: RecoveryJournal,
) {
	const guards = shared[journalGuards];
	if (!guards) return;
	return (
		guards.get(store)?.get(runId) ??
		(journal && guards.get(journal)?.get(runId))
	);
}

export function compatible(
	record: RecoveryRecord,
	state: RunState,
	matches: Check,
) {
	if (
		record.version !== state.version ||
		record.runId !== state.runId ||
		record.offset !== state.results.length ||
		!Number.isSafeInteger(record.revision) ||
		record.revision < 1 ||
		!Number.isSafeInteger(record.userRetries) ||
		record.userRetries < 0 ||
		!Array.isArray(record.failures) ||
		!Array.isArray(record.entries) ||
		record.entries.length !== state.pending.length ||
		!isDeepStrictEqual(record.tools, state.tools)
	)
		return false;
	let pending = false;
	for (const [i, entry] of record.entries.entries()) {
		const call = state.pending[i];
		if (
			!entry ||
			Object.keys(entry).length !== (entry.kind === "ready" ? 2 : 3) ||
			!isDeepStrictEqual(entry.call, call) ||
			(pending && entry.kind !== "ready")
		)
			return false;
		switch (entry.kind) {
			case "stored":
				if (!matches(entry.result, { runId: state.runId, call })) return false;
				break;
			case "confirmed":
				if (typeof entry.occurred !== "boolean") return false;
				break;
			case "ready":
				pending = true;
				break;
			case "started":
			case "uncertain":
			case "waiting":
				if (
					!Number.isSafeInteger(entry.runRevision) ||
					entry.runRevision < 1 ||
					entry.runRevision > state.revision
				)
					return false;
				pending = true;
				break;
			default:
				return false;
		}
	}
	return record.failures.every(
		(f) =>
			!!f &&
			Object.keys(f).length === 2 &&
			Number.isSafeInteger(f.index) &&
			f.index >= 0 &&
			f.index < record.entries.length &&
			(f.reason === "authorization" ||
				(record.entries[f.index].kind !== "ready" &&
					["missing", "unexpected", "error", "failed", "interrupted"].includes(
						f.reason,
					))),
	);
}

export function recoverySession(
	options: RecoveryOptions,
	mode: "dispatch" | "retry" | "reconcile" | Confirmation,
	copy: Copy,
	matches: Check,
	scope?: Reconciliation,
) {
	let record: RecoveryRecord;
	let runRevision: number;
	let unresolved: ToolRequest | undefined;
	let guard: JournalGuard | undefined;
	const { journal } = options;
	const reconcile = mode === "reconcile";

	async function save(next: RecoveryRecord) {
		const previous = next.revision;
		const updated = { ...next, revision: previous + 1 };
		if ((await journal.commit(structuredClone(updated), previous)) !== true)
			return false;
		guard?.(journal, updated.offset, updated);
		record = updated;
		return true;
	}

	function update(index: number, entry: Entry, reason?: Failure["reason"]) {
		const failures =
			reason && !record.failures.some((f) => f.index === index)
				? [...record.failures, { index, reason }]
				: record.failures;
		return save({
			...record,
			entries: record.entries.with(index, entry),
			failures,
		});
	}

	async function open(
		state: RunState,
		current: Status,
	): Promise<Halt | "confirmed" | undefined> {
		runRevision = state.revision;
		const { runId, tools, version } = state;
		const offset = state.results.length;
		guard = journalGuard(options.store, runId, journal);
		const saved = await journal.load(runId, offset);
		const stopped = await current();
		if (stopped) return stopped;
		if (saved === undefined) {
			if (reconcile) return "missing";
			if (mode !== "dispatch") return "stale";
			guard?.(journal, offset);
			if (
				!(await save({
					version,
					runId,
					offset,
					tools,
					revision: 0,
					entries: state.pending.map((call) => ({ kind: "ready", call })),
					failures: [],
					userRetries: 0,
				}))
			)
				return "stale";
		} else {
			const snapshot = copy(saved);
			if (!snapshot || !compatible(snapshot, state, matches))
				return "unexpected";
			const pendingRelease = guard?.(journal, offset, snapshot);
			record = snapshot;
			if (
				pendingRelease &&
				!(await release(pendingRelease.index, pendingRelease.reason))
			)
				return "stale";
		}
		if (typeof mode === "object") {
			const i = record.entries.findIndex((e) => e.kind === "waiting");
			const entry = record.entries[i];
			if (
				entry?.kind !== "waiting" ||
				entry.runRevision !== runRevision ||
				mode.runId !== runId ||
				typeof mode.occurred !== "boolean" ||
				!isDeepStrictEqual(mode.call, entry.call)
			)
				return "stale";
			if (
				!(await update(i, {
					kind: "confirmed",
					call: entry.call,
					occurred: mode.occurred,
				}))
			)
				return "stale";
			return (await current()) ?? "confirmed";
		}
		if (scope?.retry) {
			const { call } = scope.retry;
			if (
				scope.retry.runId !== runId ||
				!scope.selected.has(call.id) ||
				!record.entries.some(
					(entry) =>
						entry.kind !== "ready" && isDeepStrictEqual(entry.call, call),
				)
			)
				return "stale";
		}
		if (mode === "retry" || scope?.retry) {
			if (
				mode === "retry" &&
				record.entries.some(
					(e) => e.kind === "started" && e.runRevision === runRevision,
				)
			)
				return "stale";
			if (!(await save({ ...record, userRetries: record.userRetries + 1 })))
				return "stale";
		}
	}

	function claim(index: number) {
		return update(
			index,
			{
				kind: "started",
				call: record.entries[index].call,
				runRevision,
			},
			record.entries[index].kind === "started" ? "interrupted" : undefined,
		);
	}

	function release(index: number, reason?: "authorization") {
		guard?.(journal, record.offset, record, { index, reason });
		return update(
			index,
			{ kind: "ready", call: record.entries[index].call },
			reason,
		);
	}

	async function remember(
		index: number,
		reason: "authorization" | "error" | "unexpected",
	) {
		if (record.failures.some((f) => f.index === index)) return true;
		return update(index, record.entries[index], reason);
	}

	async function recheck(
		index: number,
		result: ToolResult,
	): Promise<Halt | undefined> {
		if (await verify(result)) return;
		return (await remember(index, "unexpected")) ? "unexpected" : "stale";
	}

	async function failure(
		index: number,
		phase: "checking" | "reserved" | "invoked",
	) {
		const entry = record.entries[index];
		if (entry.kind === "started") {
			if (phase === "reserved") await release(index, "authorization");
			if (phase === "invoked") await lost(index, "error");
			return;
		}
		await remember(index, entry.kind === "ready" ? "authorization" : "error");
	}

	function lost(index: number, reason: Failure["reason"]) {
		return update(
			index,
			{ kind: "uncertain", call: record.entries[index].call, runRevision },
			reason,
		);
	}

	async function store(
		index: number,
		result: ToolResult,
	): Promise<Halt | undefined> {
		const entry = record.entries[index];
		const persist = () =>
			update(
				index,
				{ kind: "stored", call: entry.call, result },
				result.outcome.kind === "failed" ? "failed" : undefined,
			);
		if (await persist()) return;
		if (entry.kind !== "started" || reconcile) return "stale";
		const latest = copy(await journal.load(record.runId, record.offset));
		if (
			!latest ||
			!Number.isSafeInteger(latest.userRetries) ||
			latest.userRetries <= record.userRetries ||
			latest.revision - record.revision !==
				latest.userRetries - record.userRetries ||
			!isDeepStrictEqual(latest, {
				...record,
				revision: latest.revision,
				userRetries: latest.userRetries,
			})
		)
			return "stale";
		record = latest;
		if (!(await persist())) return "stale";
	}

	async function accept(
		index: number,
		result: ToolResult,
		attempted: boolean,
	): Promise<Halt | undefined> {
		if (!attempted) {
			const status = await store(index, result);
			if (status) return status;
			return recheck(index, result);
		}
		if (!(await verify(result)))
			return (await lost(index, "unexpected")) ? "unexpected" : "stale";
		return store(index, result);
	}

	async function evidence(
		index: number,
		request: ToolRequest,
		signal: AbortSignal,
		current: Status,
	): Promise<ToolResult | Halt | "skip" | undefined> {
		const entry = record.entries[index];
		if (scope && !scope.selected.has(request.call.id)) return "skip";
		if (entry.kind === "ready")
			return mode === "dispatch" ? undefined : "missing";
		const expired = (result: ToolResult) => {
			if (entry.kind !== "confirmed" && result.outcome.kind !== "effect")
				return "skip";
			unresolved = request;
			return "missing";
		};
		if (entry.kind === "stored" || entry.kind === "confirmed") {
			const result: ToolResult =
				entry.kind === "stored"
					? entry.result
					: {
							...request,
							outcome: {
								kind: "value",
								value: { confirmedBy: "user", occurred: entry.occurred },
							},
						};
			if (scope) return (await verify(result)) ? result : expired(result);
			return (await recheck(index, result)) ?? result;
		}
		if (
			!reconcile &&
			entry.kind === "started" &&
			entry.runRevision === runRevision
		)
			return "stale";
		const waiting =
			(entry.kind === "waiting" ||
				isDeepStrictEqual(scope?.waiting, request)) &&
			mode !== "retry" &&
			!isDeepStrictEqual(scope?.retry, request);
		if (!reconcile && waiting && entry.runRevision === runRevision) {
			unresolved = request;
			return "missing";
		}
		if (!reconcile && !waiting && !(await claim(index))) return "stale";
		try {
			const before = await current();
			if (before) return before;
			let receipt = await options.read(request, signal);
			if (!waiting && receipt === undefined && options.lookup) {
				const stopped = await current();
				if (stopped) return stopped;
				receipt = await options.lookup(request, signal);
			}
			if (receipt === undefined) {
				if (
					!reconcile &&
					!(await update(
						index,
						{ kind: "waiting", call: entry.call, runRevision },
						"missing",
					))
				)
					return "stale";
				unresolved = request;
				return "missing";
			}
			const result = copy(receipt);
			const matched = result && matches(result, request);
			if (!matched || !(await verify(result))) {
				if (matched && scope) return expired(result);
				return reconcile || waiting || (await lost(index, "unexpected"))
					? "unexpected"
					: "stale";
			}
			return (await store(index, result)) ?? result;
		} catch (error) {
			if (!reconcile && !waiting) await lost(index, "error");
			throw error;
		}
	}

	function finish(report: DispatchReport): RecoveryReport {
		const userRetries = record?.userRetries ?? 0;
		const userConfirmations =
			record?.entries.filter((e) => e.kind === "confirmed").length ?? 0;
		return {
			...report,
			userRetries,
			userConfirmations,
			assisted: userRetries > 0 || userConfirmations > 0,
			failures: structuredClone(record?.failures ?? []),
			...(unresolved && report.status === "missing" ? { unresolved } : {}),
		};
	}

	async function verify(result: ToolResult) {
		return (await options.verifyResult(structuredClone(result))) === true;
	}
	return { open, claim, release, lost, failure, accept, evidence, finish };
}
