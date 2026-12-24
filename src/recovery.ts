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
	receiptCheck?: Pick<RunState, "runId" | "revision"> & { callId: string };
	failures: Failure[];
}
export interface RecoveryJournal {
	load(runId: string, offset: number): Awaitable<RecoveryRecord | undefined>;
	commit(next: RecoveryRecord, previousRevision: number): Awaitable<boolean>;
}
const listeners = new WeakMap<
	RecoveryJournal,
	Set<(record: RecoveryRecord) => void>
>();

export function observeReceipts(
	journal: RecoveryJournal,
	listener: (record: RecoveryRecord) => void,
) {
	const active = listeners.get(journal) ?? new Set();
	listeners.set(journal, active);
	active.add(listener);
	return () => active.delete(listener);
}

function observed(journal: RecoveryJournal, record: RecoveryRecord) {
	for (const listener of listeners.get(journal) ?? []) listener(record);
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
	waiting?: ToolRequest | ToolRequest[];
	retry?: ToolRequest;
	requester?: Pick<RunState, "runId" | "revision">;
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
	const check = record.receiptCheck;
	if (
		check !== undefined &&
		(!check ||
			!record.userRetries ||
			typeof check.runId !== "string" ||
			!check.runId.trim() ||
			!Number.isSafeInteger(check.revision) ||
			check.revision < 1 ||
			!state.pending.some((call) => call.id === check.callId))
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
	let batch: RunState;
	let unresolved: ToolRequest | undefined;
	let guard: JournalGuard | undefined;
	const { journal } = options;
	const reconcile = mode === "reconcile";
	const outstanding = scope?.waiting ? [scope.waiting].flat() : [];

	function wasWaiting(request: ToolRequest) {
		return outstanding.some((prior) => isDeepStrictEqual(prior, request));
	}

	async function save(next: RecoveryRecord) {
		const previous = next.revision;
		const updated = { ...next, revision: previous + 1 };
		if ((await journal.commit(structuredClone(updated), previous)) !== true)
			return false;
		guard?.(journal, updated.offset, updated);
		record = updated;
		observed(journal, updated);
		return true;
	}

	async function refresh() {
		const latest = copy(await journal.load(record.runId, record.offset));
		if (isDeepStrictEqual(latest, record))
			return guard?.(journal, record.offset, record) ? "stale" : "unchanged";
		if (
			!latest ||
			!compatible(latest, batch, matches) ||
			latest.revision <= record.revision ||
			latest.userRetries < record.userRetries ||
			!record.failures.every((f) =>
				latest.failures.some((next) => isDeepStrictEqual(f, next)),
			) ||
			record.entries.some(
				(entry, i) =>
					(entry.kind === "stored" && latest.entries[i].kind !== "stored") ||
					(entry.kind === "confirmed" &&
						!isDeepStrictEqual(entry, latest.entries[i])),
			) ||
			guard?.(journal, latest.offset, latest)
		)
			return "stale";
		record = latest;
		observed(journal, latest);
		return "advanced";
	}

	async function advanced() {
		return (await refresh()) === "advanced";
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
		batch = state;
		runRevision = state.revision;
		const { runId, tools, version } = state;
		const offset = state.results.length;
		guard = journalGuard(options.store, runId, journal);
		const saved = await journal.load(runId, offset);
		const stopped = await current();
		if (stopped) return stopped;
		if (saved === undefined) {
			if (reconcile) {
				guard?.(journal, offset);
				unresolved = outstanding.find(
					(prior) =>
						prior.runId === runId &&
						scope?.selected.has(prior.call.id) &&
						state.pending.some((call) => isDeepStrictEqual(prior.call, call)),
				);
				return "missing";
			}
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
			const waiting = wasWaiting(scope.retry);
			const check = scope.requester && { ...scope.requester, callId: call.id };
			if (scope.retry.runId !== runId || !scope.selected.has(call.id))
				return "stale";
			for (;;) {
				if (
					!record.entries.some(
						(entry) =>
							(waiting || entry.kind !== "ready") &&
							isDeepStrictEqual(entry.call, call),
					)
				)
					return "stale";
				if (check && isDeepStrictEqual(record.receiptCheck, check)) break;
				try {
					if (
						await save({
							...record,
							userRetries: record.userRetries + 1,
							...(check ? { receiptCheck: check } : {}),
						})
					)
						break;
				} catch (error) {
					if (
						!check ||
						!(await advanced()) ||
						!isDeepStrictEqual(record.receiptCheck, check)
					)
						throw error;
					break;
				}
				if (!(await advanced()) || (await current())) return "stale";
			}
		} else if (mode === "retry") {
			if (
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

	async function release(index: number, reason?: "authorization") {
		const entry = record.entries[index];
		for (;;) {
			guard?.(journal, record.offset, record, { index, reason });
			if (await update(index, { kind: "ready", call: entry.call }, reason))
				return true;
			if (!(await advanced())) return false;
			const current = record.entries[index];
			if (current.kind === "ready") return true;
			if (!isDeepStrictEqual(current, entry)) return false;
		}
	}

	async function remember(
		index: number,
		reason: Failure["reason"],
		uncertain = false,
	) {
		const entry = record.entries[index];
		for (;;) {
			const current = record.entries[index];
			if (current.kind === "ready" && reason !== "authorization") return false;
			const next: Entry =
				uncertain &&
				current.kind === "started" &&
				isDeepStrictEqual(current, entry)
					? {
							kind: "uncertain",
							call: current.call,
							runRevision: current.runRevision,
						}
					: current;
			if (next === current && record.failures.some((f) => f.index === index))
				return true;
			if (await update(index, next, reason)) return true;
			if (!(await advanced())) return false;
		}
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
		if (entry.kind === "started" && phase !== "checking") {
			if (phase === "reserved") await release(index, "authorization");
			if (phase === "invoked") await lost(index, "error");
			return;
		}
		await remember(index, entry.kind === "ready" ? "authorization" : "error");
	}

	function lost(index: number, reason: Failure["reason"]) {
		return remember(index, reason, true);
	}

	async function store(
		index: number,
		result: ToolResult,
	): Promise<Halt | ToolResult> {
		const entry = record.entries[index];
		const saved = { kind: "stored" as const, call: entry.call, result };
		const reason = result.outcome.kind === "failed" ? "failed" : undefined;
		for (;;) {
			let failure: unknown;
			try {
				if (await update(index, saved, reason)) return result;
			} catch (error) {
				failure = error;
			}
			const changed = await refresh();
			if (changed !== "advanced") {
				if (changed === "unchanged" && entry.kind !== "ready") {
					await remember(index, reason ?? "error", !reconcile);
					if (reconcile) {
						unresolved = { runId: result.runId, call: entry.call };
						return "missing";
					}
				}
				if (failure) throw failure;
				return "stale";
			}
			let current = record.entries[index];
			if (isDeepStrictEqual(current, saved)) return result;
			if (entry.kind === "ready") return "stale";
			if (isDeepStrictEqual(current, entry)) continue;
			if (
				reason &&
				(current.kind === "stored" || current.kind === "confirmed")
			) {
				await remember(index, reason);
				current = record.entries[index];
			}
			if (current.kind === "ready" || current.kind === "confirmed")
				return "stale";
			if (current.kind === "stored") {
				const receipt = result.outcome.kind === "effect";
				const prior = current.result.outcome.kind;
				if ((prior === "effect" || !receipt) && (await verify(current.result)))
					return current.result;
				if (
					prior === "value" ||
					(prior === "effect" && !receipt) ||
					!(await verify(result))
				) {
					if (!reconcile) return "stale";
					unresolved = { runId: result.runId, call: entry.call };
					return "missing";
				}
			}
		}
	}

	async function accept(
		index: number,
		result: ToolResult,
		attempted: boolean,
	): Promise<Halt | undefined> {
		if (attempted && !(await verify(result)))
			return (await lost(index, "unexpected")) ? "unexpected" : "stale";
		const stored = await store(index, result);
		if (typeof stored === "string") return stored;
		if (stored !== result) return "stale";
		if (!attempted) return recheck(index, result);
	}

	function restored(
		entry: Extract<Entry, { kind: "stored" | "confirmed" }>,
		request: ToolRequest,
	): ToolResult {
		return entry.kind === "stored"
			? entry.result
			: {
					...request,
					outcome: {
						kind: "value",
						value: { confirmedBy: "user", occurred: entry.occurred },
					},
				};
	}

	function negative(result: ToolResult) {
		return result.outcome.kind === "failed" || result.outcome.kind === "denied";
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
		const missing = () => {
			unresolved = request;
			return "missing" as const;
		};
		const retry = isDeepStrictEqual(scope?.retry, request);
		let report: ToolResult | undefined;
		if (entry.kind === "stored" || entry.kind === "confirmed") {
			const result = restored(entry, request);
			if (!scope) return (await recheck(index, result)) ?? result;
			if (await verify(result)) {
				if ((!retry && !wasWaiting(request)) || !negative(result))
					return result;
				report = result;
			}
			if (entry.kind === "stored" && result.outcome.kind === "value")
				return "skip";
			if (entry.kind === "confirmed" || (!retry && !wasWaiting(request)))
				return missing();
		}
		if (
			!reconcile &&
			entry.kind === "started" &&
			entry.runRevision === runRevision
		)
			return "stale";
		const waiting =
			(entry.kind === "waiting" || wasWaiting(request)) &&
			mode !== "retry" &&
			!retry;
		if (
			!reconcile &&
			waiting &&
			entry.kind === "waiting" &&
			entry.runRevision === runRevision
		) {
			return missing();
		}
		if (!reconcile && !waiting && !(await claim(index))) return "stale";
		try {
			const before = await current();
			if (before) return before;
			const read = async (
				source: "read" | "lookup",
			): Promise<ToolResult | "missing" | "unexpected" | undefined> => {
				let receipt: ToolResult | undefined;
				try {
					receipt = await options[source]?.(request, signal);
				} catch (error) {
					if (!scope) throw error;
					return "missing";
				}
				if (receipt === undefined) return;
				const result = copy(receipt);
				if (!result || !matches(result, request))
					return retry ? "missing" : "unexpected";
				if (
					(entry.kind === "stored" &&
						entry.result.outcome.kind === "effect" &&
						result.outcome.kind !== "effect") ||
					!(await verify(result))
				)
					return scope ? "missing" : "unexpected";
				return result;
			};
			const sources: ("read" | "lookup")[] = ["read"];
			if (!waiting && options.lookup) sources.push("lookup");
			for (const source of sources) {
				if (source === "lookup") {
					const stopped = await current();
					if (stopped) return stopped;
				}
				const result = await read(source);
				if (
					result &&
					typeof result !== "string" &&
					(!report || !negative(result))
				) {
					const stored = await store(index, result);
					if (
						typeof stored === "string" ||
						!retry ||
						source !== "read" ||
						!options.lookup ||
						!negative(stored)
					)
						return stored;
					report = stored;
				}
				if (reconcile) {
					const status = await refresh();
					if (status === "stale") return status;
					const now = record.entries[index];
					if (status === "advanced" && !isDeepStrictEqual(entry, now)) {
						if (now.kind === "ready") return "missing";
						if (now.kind === "stored" || now.kind === "confirmed") {
							const proof = restored(now, request);
							if (await verify(proof)) {
								if (!retry || !negative(proof)) return proof;
								report = proof;
							}
							if (!retry) return missing();
						}
						if (now.kind === "waiting" && !retry) return missing();
					}
				}
				if (result === "unexpected") {
					return reconcile || waiting || (await lost(index, "unexpected"))
						? "unexpected"
						: "stale";
				}
				if (result === "missing" && !retry) break;
			}
			if (report && (await verify(report))) return report;
			if (
				!reconcile &&
				!(await update(
					index,
					{ kind: "waiting", call: entry.call, runRevision },
					"missing",
				))
			)
				return "stale";
			return missing();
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
