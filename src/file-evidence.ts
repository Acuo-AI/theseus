import { z } from "zod";
import { fingerprint } from "./selection-checkpoint.ts";
import {
	digest,
	errors,
	FileError,
	textContent,
	type FileTarget,
} from "./file-paths.ts";
import type {
	Adapters,
	EngineSession,
	Json,
	Model,
	ModelContext,
	ModelMessage,
	RunState,
	Store,
	Tool,
	ToolCall,
	ToolResult,
	Turn,
} from "./index.js";

const line = z.int().positive();
const selection = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("full") }),
	z.strictObject({ kind: z.literal("range"), from: line, to: line.optional() }),
	z.strictObject({ kind: z.literal("sample"), size: line }),
	z.strictObject({ kind: z.literal("count"), contains: z.string().min(1) }),
]);

const { $schema: _, ...schema } = z.toJSONSchema(selection, {
	target: "draft-7",
});
export const selectionSchema = schema as Json;

export function selectedFile(call: ToolCall) {
	return (
		call.name === "read_file" &&
		(call.arguments.select !== undefined ||
			call.arguments.reference !== undefined)
	);
}

function reference(target: FileTarget, version: string) {
	return digest(
		JSON.stringify([
			target.target,
			target.name,
			target.parent,
			target.stamp,
			version,
		]),
	);
}

export function readEvidence(
	target: FileTarget,
	args: ToolCall["arguments"],
): Json {
	const bytes = target.read();
	const version = digest(bytes);
	if (args.select === undefined && args.reference === undefined)
		return { content: textContent(bytes).text, version };
	const source = { path: target.name, reference: reference(target, version) };
	if (args.reference !== undefined && args.reference !== source.reference)
		throw new FileError(errors.changed);
	const request = selection.safeParse(
		args.select === undefined ? { kind: "full" } : args.select,
	);
	if (!request.success) throw new FileError(errors.selection);
	const { text } = textContent(bytes);
	const rows = text.match(/[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$/g) ?? [];
	const lines = rows.length;
	const { data } = request;
	const { kind } = data;
	switch (kind) {
		case "full":
			return { source, version, coverage: { kind, lines }, content: text };
		case "range": {
			const from = data.from;
			const to = Math.min(data.to ?? from, lines);
			if (data.to !== undefined && data.to < from)
				throw new FileError(errors.selection);
			if (from > lines) throw new FileError(errors.line);
			return {
				source,
				version,
				coverage: { kind, lines, from, to },
				content: rows.slice(from - 1, to).join(""),
			};
		}
		case "sample": {
			const size = Math.min(data.size, lines);
			const sample = Array.from({ length: size }, (_, i) => {
				const index = Math.floor(((i + 0.5) * lines) / size);
				return { line: index + 1, text: rows[index] };
			});
			return { source, version, coverage: { kind, lines, size }, rows: sample };
		}
		case "count": {
			let count = 0;
			let first = 0;
			let last = 0;
			for (const [index, row] of rows.entries()) {
				if (!row.includes(data.contains)) continue;
				count++;
				first ||= index + 1;
				last = index + 1;
			}
			return {
				source,
				version,
				coverage: { kind, lines },
				count,
				...(count ? { first, last } : {}),
			};
		}
	}
}

function fields(value: Json): value is Record<string, Json> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

export function currentFile(target: FileTarget, value: Json, retired = false) {
	if (!fields(value)) return false;
	const { source, version } = value;
	if (typeof version !== "string") return false;
	if (retired) return fields(source) && source.path === target.name;
	if (
		source !== undefined &&
		(!fields(source) ||
			source.path !== target.name ||
			source.reference !== reference(target, version))
	)
		return false;
	return digest(target.read()) === version;
}

export const unavailableFile =
	"I couldn’t verify that file. Check access and read it again.";

export function readHistory(
	{ call, outcome }: ToolResult,
	later: () => { call: ToolCall; outcome?: ToolResult["outcome"] }[],
) {
	if (!selectedFile(call) || outcome.kind !== "value") return;
	const { value } = outcome;
	if (!fields(value) || !fields(value.source)) return;
	const { path } = value.source;
	if (typeof path !== "string") return;
	const followingEdits = later().flatMap(({ call: edit, outcome }) => {
		if (edit.name !== "edit_file") return [];
		if (outcome)
			return outcome.kind === "effect" && outcome.receipt.path === path
				? [edit]
				: [];
		return [edit];
	});
	if (followingEdits.length)
		return { followingEdits: structuredClone(followingEdits) };
}

export function supersededReads(results: ToolResult[]) {
	const edited = new Set<string>();
	const old = new Set<ToolResult>();
	for (const result of results.toReversed()) {
		const { runId, call, outcome } = result;
		if (
			call.name === "edit_file" &&
			outcome.kind === "effect" &&
			typeof outcome.receipt.path === "string"
		)
			edited.add(JSON.stringify([runId, outcome.receipt.path]));
		if (!edited.size || !selectedFile(call) || outcome.kind !== "value")
			continue;
		const { value } = outcome;
		if (
			fields(value) &&
			fields(value.source) &&
			typeof value.source.path === "string" &&
			edited.has(JSON.stringify([runId, value.source.path]))
		)
			old.add(result);
	}
	return old;
}

export function afterEdits(
	turn: Turn,
	context?: ModelContext,
	old = supersededReads(turn.results),
) {
	if (!old.size) return { turn, context };
	const ids = new Set(Array.from(old, (result) => result.call.id));
	return {
		turn: {
			...turn,
			results: turn.results.filter(
				(result) => result.runId !== turn.runId || !ids.has(result.call.id),
			),
		},
		context: context && {
			...context,
			messages: context.messages.map((m) =>
				m.callId && ids.has(m.callId)
					? {
							...m,
							content:
								"A verified edit replaced this version. Read the file again for current details.",
						}
					: m,
			),
		},
	};
}

function fileValue({ call, outcome }: ToolResult, includeOrdinary: boolean) {
	return (
		outcome.kind === "value" &&
		(selectedFile(call) ||
			(includeOrdinary &&
				call.name === "read_file" &&
				fields(outcome.value) &&
				typeof outcome.value.version === "string" &&
				typeof outcome.value.content === "string"))
	);
}

export function earlierReads(results: ToolResult[]) {
	const retired = supersededReads(results);
	return results.filter(
		(result) => fileValue(result, true) && !retired.has(result),
	);
}

export function recordBatch(state: RunState, results: ToolResult[]) {
	if (
		!state.fileBatches &&
		!results.some((result) => fileValue(result, true)) &&
		!state.results.some((result) => fileValue(result, true))
	)
		return;
	return {
		fileBatches: [
			...(state.fileBatches ?? []),
			results.map(({ call }) => call.id),
		],
	};
}

type Dependency = NonNullable<RunState["fileDependencies"]>[number];
export type Replay = {
	result: ToolResult;
	allowed: Adapters["verifyResult"];
	tool?: Tool;
	external?: true;
};
type Resolve = (key: Dependency) => Promise<Replay[] | undefined>;
const sources = new WeakMap<ModelMessage[], Resolve>();
const replay = new WeakMap<ModelMessage, Replay[]>();
const views = new WeakMap<ModelMessage[], { reads: Replay[] }>();
const selected = new WeakMap<
	EngineSession,
	{
		reads: Replay[];
		grants: Map<string, Replay>;
		external: Resolve;
	}
>();

export function rememberHistory(messages: ModelMessage[], resolve: Resolve) {
	sources.set(messages, resolve);
}

export function inheritHistory(
	original: ModelMessage[],
	visible: ModelMessage[],
) {
	const resolve = sources.get(original);
	if (resolve) rememberHistory(visible, resolve);
	return visible;
}

export function referenceFor(result: ToolResult, position = 0): Dependency {
	return {
		runId: result.runId,
		callId: result.call.id,
		digest: fingerprint(result),
		position,
	};
}

function batchStart(state: RunState, index: number) {
	const { results, fileBatches = [] } = state;
	const id = results[index].call.id;
	const group = fileBatches.findIndex((batch) => batch.includes(id));
	if (group < 0) return state.revision === 4 ? 0 : index;
	const batch = new Set(fileBatches[group]);
	const start = results.findIndex(({ call }) => batch.has(call.id));
	const preceding = new Set(results.slice(0, start).map(({ call }) => call.id));
	if (
		fileBatches
			.slice(0, group)
			.some((earlier) => earlier.some((id) => !preceding.has(id)))
	)
		return;
	return start;
}

function origins(state: RunState, index: number) {
	const start = batchStart(state, index);
	if (start === undefined) return;
	const before = state.results.slice(0, start);
	const retired = supersededReads(before);
	const local = earlierReads(before);
	const current = !retired.size
		? local
		: local.filter((read) => {
				const prior = batchStart(state, before.indexOf(read));
				return !earlierReads(before.slice(0, prior)).some((source) =>
					retired.has(source),
				);
			});
	return [
		...current.map((result) => referenceFor(result)),
		...(state.fileDependencies ?? []).filter((key) => key.position <= index),
	];
}

export function resolveReads(
	load: Store["load"],
	read: (
		result: ToolResult,
		tool: Tool,
	) => Replay | undefined | Promise<Replay | undefined>,
	supplied?: (key: Dependency) => Replay | undefined,
): Resolve {
	const saved = new Map<string, RunState | undefined>();
	const records = new Map<string, Replay[] | undefined>();
	return async function resolve(key) {
		const { runId, callId, digest } = key;
		const id = JSON.stringify([runId, callId, digest]);
		if (records.has(id)) return records.get(id);
		records.set(id, undefined);
		if (!saved.has(runId)) saved.set(runId, await load(runId));
		const state = saved.get(runId);
		if (state?.runId !== runId) {
			const grant = supplied?.(key);
			if (!grant) return;
			records.set(id, [grant]);
			return [grant];
		}
		if (state.status !== "answered") return;
		const index = state.results.findIndex(({ call }) => call.id === callId);
		const result = state.results[index];
		if (!result || result.runId !== runId || fingerprint(result) !== digest)
			return;
		const tool = state.tools.find(({ name }) => name === result.call.name);
		const record = tool && (await read(result, tool));
		const prior = origins(state, index);
		if (!record || !prior) return;
		const sources = new Set<Replay>([{ ...record, tool }]);
		for (const source of prior) {
			const required = await resolve(source);
			if (!required) return;
			for (const dependency of required) sources.add(dependency);
		}
		const resolved = [...sources];
		records.set(id, resolved);
		return resolved;
	};
}

export function observedReads(session: EngineSession) {
	return selected.get(session)?.reads ?? [];
}

function granted(read: Replay, grant?: Replay): Replay {
	if (!grant) return read;
	return {
		...read,
		allowed: async (result) =>
			(await read.allowed(result)) && (await grant.allowed(result)),
	};
}

export function trackSelections(
	session: EngineSession | undefined,
	verify: Adapters["verifyResult"],
	signal: AbortSignal,
	store: Store,
	authorize: (result: ToolResult, tool: Tool) => Promise<AbortSignal | false>,
) {
	const reads: Replay[] = [];
	const grants = new Map<string, Replay>();
	if (session) selected.set(session, { reads, grants, external });
	const seen = new Set<string>();
	let requested = 0;
	function current() {
		const check = currentReads([], verify, signal, true, undefined, reads);
		return !check || check();
	}
	function register(result: ToolResult, access: AbortSignal | false) {
		if (!fileValue(result, true)) return;
		const grant = {
			result,
			allowed: () => access instanceof AbortSignal && !access.aborted,
		};
		grants.set(fingerprint(result), grant);
		return grant;
	}
	async function access(result: ToolResult, tool: Tool) {
		const granted = grants.get(fingerprint(result));
		if (granted) return granted;
		try {
			return register(result, await authorize(structuredClone(result), tool));
		} catch {
			signal.throwIfAborted();
		}
	}
	const fromStore = resolveReads(
		(run) => store.load(run),
		async (result, tool) => {
			const grant = await access(result, tool);
			if (grant) return { ...grant, external: true };
		},
		(key) => {
			const grant = grants.get(key.digest);
			if (
				grant &&
				grant.result.runId === key.runId &&
				grant.result.call.id === key.callId
			)
				return { ...grant, external: true };
		},
	);
	async function external(key: Dependency) {
		try {
			return await fromStore(key);
		} catch {
			signal.throwIfAborted();
		}
	}
	return {
		register,
		requested() {
			requested = reads.length;
		},
		retry() {
			reads.length = requested;
		},
		async observe(observations: ToolResult[], history?: ModelMessage[]) {
			const resolve = history && sources.get(history);
			for (const result of observations) {
				if (!grants.size || !fileValue(result, true)) continue;
				const key = referenceFor(result, 0);
				const grant = grants.get(key.digest);
				if (!grant || seen.has(key.digest)) continue;
				const [read, ...dependencies] =
					(await (resolve ?? external)(key)) ?? [];
				if (!read) return false;
				seen.add(key.digest);
				reads.push(granted(read, grant));
				for (const source of dependencies) {
					if (source.external) {
						reads.push(source);
						continue;
					}
					if (!source.tool) return false;
					const active = await access(source.result, source.tool);
					if (!active) return false;
					reads.push(granted(source, active));
				}
			}
			return current();
		},
		current,
	};
}

export async function restoredReads(
	saved: Dependency[],
	messages: ModelMessage[] | undefined,
	results: ToolResult[],
	retired: ReadonlySet<ToolResult>,
	session: EngineSession,
) {
	const resolve = messages && sources.get(messages);
	const selection = selected.get(session);
	const dependencies: Dependency[] = [];
	const carried: (Replay | undefined)[] = [];
	for (const key of saved) {
		const [record, ...sources] =
			(await (key.external ? selection?.external : resolve)?.(key)) ?? [];
		const read =
			record && !key.external
				? granted(record, selection?.grants.get(key.digest))
				: record;
		if (read) {
			const later = results.slice(key.position);
			const { call, outcome } = read.result;
			const value = outcome.kind === "value" ? outcome.value : null;
			const path =
				fields(value) && fields(value.source)
					? value.source.path
					: call.arguments.path;
			const replaced = later.some(
				({ call, outcome }) =>
					call.name === "edit_file" &&
					outcome.kind === "effect" &&
					typeof path === "string" &&
					outcome.receipt.path === path,
			);
			if (
				replaced &&
				!later.some(
					(entry) => entry.outcome.kind === "value" && !retired.has(entry),
				)
			)
				continue;
		}
		dependencies.push(key);
		carried.push(read, ...sources);
	}
	return { dependencies, carried };
}

export function saveReads(
	dependencies: Dependency[],
	position: number,
	history?: ReturnType<typeof historyReads>,
) {
	const known = new Set(dependencies.map((key) => key.digest));
	for (const { result, external } of history?.reads ?? []) {
		const key = referenceFor(result, position);
		if (known.has(key.digest)) continue;
		known.add(key.digest);
		dependencies.push(external ? { ...key, external } : key);
	}
}

export function rememberRead(
	message: ModelMessage,
	result: ToolResult,
	allowed: Adapters["verifyResult"],
	dependencies: Replay[] = [],
) {
	const reads = [...dependencies];
	if (fileValue(result, true))
		reads.push({ result: structuredClone(result), allowed });
	if (reads.length) replay.set(message, reads);
}

export function copyContext<T extends { history?: ModelMessage[] } | undefined>(
	context: T,
): T {
	const copy = structuredClone(context);
	if (context?.history && copy?.history) {
		inheritHistory(context.history, copy.history);
		for (const [index, message] of context.history.entries()) {
			const saved = replay.get(message);
			if (saved) replay.set(copy.history[index], saved);
		}
	}
	return copy;
}

function replayed(messages: ModelMessage[]) {
	return [...new Set(messages.flatMap((message) => replay.get(message) ?? []))];
}

export function historyReads(messages?: ModelMessage[]) {
	if (!messages) return;
	let view = views.get(messages);
	if (!view) {
		view = { reads: replayed(messages) };
		views.set(messages, view);
	}
	return view;
}

export function retainHistory(initial?: ModelMessage[], used?: ModelMessage[]) {
	if (!initial || initial === used) return;
	const view = views.get(initial);
	if (!view) return;
	view.reads = used ? replayed(used) : [];
	if (used) views.set(used, view);
}

export function currentReads(
	results: ToolResult[],
	verify: Adapters["verifyResult"],
	signal: AbortSignal,
	includeOrdinary = false,
	history?: ReturnType<typeof historyReads>,
	carried: (Replay | undefined)[] = [],
) {
	const reads = results.filter((result) => fileValue(result, includeOrdinary));
	if (!reads.length && !history?.reads.length && !carried.length) return;
	return async () => {
		try {
			for (const read of reads) {
				signal.throwIfAborted();
				if ((await verify(structuredClone(read))) !== true) return false;
			}
			for (const read of new Set([...carried, ...(history?.reads ?? [])])) {
				if (!read) return false;
				const { result, allowed } = read;
				signal.throwIfAborted();
				if (
					(await allowed(structuredClone(result))) !== true ||
					(await verify(structuredClone(result))) !== true
				)
					return false;
			}
		} catch {
			signal.throwIfAborted();
			return false;
		}
		signal.throwIfAborted();
		return true;
	};
}

export function fileEvidenceModel(
	model: Model,
	verify: Adapters["verifyResult"],
	includeOrdinary = false,
): Model {
	return async function* (request, signal, messages) {
		const { turn, context } = afterEdits(request, messages);
		const previous: ToolResult[] =
			"evidence" in turn && Array.isArray(turn.evidence) ? turn.evidence : [];
		const current = currentReads(
			[...previous, ...turn.results],
			verify,
			signal,
			includeOrdinary,
			historyReads(context?.history),
		);
		if (!current) {
			yield* model(turn, signal, context);
			return;
		}
		const unavailable = { kind: "candidate" as const, text: unavailableFile };
		if (!(await current())) {
			yield unavailable;
			return;
		}
		for await (const reply of model(turn, signal, context)) {
			if (!(await current())) {
				yield unavailable;
				return;
			}
			yield reply;
		}
	};
}
