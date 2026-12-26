import { randomUUID } from "node:crypto";
import { normalize } from "node:path";
import { isDeepStrictEqual } from "node:util";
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
	Engine,
	EngineSession,
	Json,
	Model,
	ModelContext,
	ModelMessage,
	ModelReply,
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

const resolvedTargets = new WeakMap<ToolCall, string>();
const proposed = new WeakMap<ToolCall, ToolCall[]>();

export function proposalInput(result: ToolResult, calls?: ToolCall[]) {
	const copy = structuredClone(result);
	if (
		calls?.length &&
		copy.call.name === "read_file" &&
		!selectedFile(copy.call)
	)
		proposed.set(copy.call, calls);
	return copy;
}

export function guardedRefresh(
	call: ToolCall,
	sameTarget: (next: ToolCall) => boolean,
) {
	const pending = proposed.get(call);
	return (
		!selectedFile(call) &&
		pending?.length &&
		pending.every(
			(next) =>
				(next.name === "edit_file" ||
					(next.name === "read_file" && !selectedFile(next))) &&
				sameTarget(next),
		)
	);
}

export function rememberTarget(call: ToolCall, path: string) {
	resolvedTargets.set(call, fingerprint(normalize(path)));
}

export function resolvedTarget(call: ToolCall) {
	return resolvedTargets.get(call);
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
	if (retired)
		return source === undefined
			? typeof value.content === "string"
			: fields(source) && source.path === target.name;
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

export function actionRecord({ outcome }: ToolResult) {
	if (outcome.kind === "effect") return true;
	if (outcome.kind !== "value" || !fields(outcome.value)) return false;
	const { value } = outcome;
	return (
		value.confirmedBy === "user" &&
		typeof value.occurred === "boolean" &&
		Object.keys(value).length === 2
	);
}

const originals = new WeakMap<ToolResult, ToolResult>();

export function actionOnly(result: ToolResult) {
	const visible = { ...result, call: { ...result.call, arguments: {} } };
	originals.set(visible, recordedAction(result));
	return visible;
}

export function recordedAction(result: ToolResult) {
	return originals.get(result) ?? result;
}

export function readHistory(
	{ call, outcome }: ToolResult,
	later: () => { call: ToolCall; outcome?: ToolResult["outcome"] }[],
) {
	if (call.name !== "read_file" || outcome.kind !== "value") return;
	const { value } = outcome;
	if (!fields(value)) return;
	const path = fields(value.source) ? value.source.path : undefined;
	const records = later();
	const followingEdits = records.flatMap(({ call: edit, outcome }) => {
		if (edit.name !== "edit_file") return [];
		if (outcome)
			return outcome.kind === "effect" &&
				(path === undefined || outcome.receipt.path === path)
				? [edit]
				: [];
		return [edit];
	});
	const followingReads = !selectedFile(call)
		? records.flatMap(({ call: next, outcome }) =>
				next.name === "read_file" &&
				!selectedFile(next) &&
				outcome?.kind === "value" &&
				fields(outcome.value) &&
				outcome.value.version !== value.version
					? [next]
					: [],
			)
		: [];
	if (followingEdits.length || followingReads.length)
		return structuredClone({
			followingEdits,
			...(followingReads.length && { followingReads }),
		});
}

export function afterEdits(
	turn: Turn,
	context?: ModelContext,
	old?: ReadonlySet<ToolResult>,
	obsolete?: ReadonlySet<string>,
	comparison?: ReadonlySet<string>,
) {
	if (!old) {
		if (
			!turn.results.some(
				({ call, outcome }) =>
					call.name === "edit_file" && outcome.kind === "effect",
			)
		)
			return { turn, context };
		const files = fileView({
			results: turn.results.filter((result) => result.runId === turn.runId),
			fileBatches: context?.messages.flatMap((m) =>
				m.calls?.length ? [m.calls.map(({ id }) => id)] : [],
			),
		});
		old = files.retired;
		obsolete = files.obsolete;
		comparison = files.comparison;
	}
	if (!old.size) return { turn, context };
	const ids = new Set(Array.from(old, (result) => result.call.id));
	const actions = new Set(
		Array.from(old)
			.filter(actionRecord)
			.map((result) => result.call.id),
	);
	return {
		turn: {
			...turn,
			results: turn.results.flatMap((result): ToolResult[] => {
				if (result.runId !== turn.runId || !ids.has(result.call.id))
					return [result];
				if (actions.has(result.call.id)) return [actionOnly(result)];
				if (!obsolete?.has(result.call.id)) return [];
				return [
					{
						runId: result.runId,
						call: { ...result.call, arguments: {} },
						outcome: {
							kind: "failed",
							reason:
								"A verified edit changed an input. Repeat this lookup for current details.",
						},
					},
				];
			}),
		},
		context: context && {
			...context,
			messages: context.messages.flatMap((m): ModelMessage[] => {
				const hide = (id: string) => ids.has(id) && !comparison?.has(id);
				if (m.callId && hide(m.callId) && !actions.has(m.callId)) return [];
				if (!m.calls?.some((call) => hide(call.id))) return [m];
				const calls = m.calls.flatMap((call) =>
					actions.has(call.id)
						? [{ ...call, arguments: {} }]
						: hide(call.id)
							? []
							: [call],
				);
				return calls.length ? [{ role: m.role, content: "", calls }] : [];
			}),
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

export function isFileRead(result: ToolResult) {
	return fileValue(result, true);
}

export function hasFileReads(results: ToolResult[]) {
	return results.some(isFileRead);
}

const carriedInputs = new WeakMap<ToolResult, Dependency[]>();

export function carryInputs(result: ToolResult, sources: Dependency[]) {
	if (sources.length) carriedInputs.set(result, sources);
}

function references(keys: Omit<Dependency, "position">[]) {
	return Array.from(
		new Map(
			keys.map(
				({ runId, callId, digest, external }) =>
					[
						digest,
						{ runId, callId, digest, ...(external && { external }) },
					] as const,
			),
		).values(),
	);
}

export function savePreviousInputs(state: RunState, evidence: ToolResult[]) {
	const previous = references(
		evidence.flatMap((item) =>
			isFileRead(item) ? [referenceFor(item)] : (carriedInputs.get(item) ?? []),
		),
	);
	if (!previous.length) return;
	const first = state.pending[0].id;
	state.fileInputs ??= [];
	const inputs = state.fileInputs;
	const snapshot = inputs.find((item) => item.first === first);
	if (snapshot)
		snapshot.previous = references([...(snapshot.previous ?? []), ...previous]);
	else inputs.push({ first, reads: [], previous });
}

export function closeDependencies(state: RunState) {
	if (!state.fileDependencies?.length) return;
	const view = fileView(state);
	state.fileInputs ??= [];
	const inputs = state.fileInputs;
	for (const [index, result] of state.results.entries()) {
		if (batchStart(state, index) !== index) continue;
		const previous = state.fileDependencies.filter(
			(key) => key.position <= index && !view.expired.has(key.digest),
		);
		if (!previous.length) continue;
		const first = result.call.id;
		let snapshot = inputs.find((item) => item.first === first);
		if (!snapshot) {
			const reads = state.results.slice(0, index).filter(isFileRead);
			snapshot = { first, reads: reads.map(({ call }) => call.id) };
			inputs.push(snapshot);
		}
		snapshot.previous = references([...(snapshot.previous ?? []), ...previous]);
	}
	delete state.fileDependencies;
}

export function noteInputs(inputs: Set<string>, turn: Turn) {
	for (const result of turn.results)
		if (result.runId === turn.runId) inputs.add(result.call.id);
}

export function saveInputs(
	state: RunState,
	{ presentedInputs, renewals }: ReturnType<typeof fileView>,
) {
	if (!state.fileBatches?.length && !hasFileReads(state.results)) return;
	const repeated = state.pending.flatMap(({ id }) => {
		const original = renewals.get(id);
		return original ? [{ id, original }] : [];
	});
	state.fileInputs = [
		...(state.fileInputs ?? []),
		{
			first: state.pending[0].id,
			...presentedInputs(),
			...(repeated.length && { repeated }),
		},
	];
}

export function recordBatch(state: RunState, results: ToolResult[]) {
	if (
		!state.fileBatches &&
		!state.fileInputs?.length &&
		!state.fileDependencies?.length &&
		!hasFileReads(results) &&
		!hasFileReads(state.results)
	)
		return;
	return {
		fileBatches: [
			...(state.fileBatches ?? []),
			results.map(({ call }) => call.id),
		],
	};
}

export type Dependency = NonNullable<RunState["fileDependencies"]>[number];
export const answerReads = Symbol();
export type AnswerStore = Store & { [answerReads]?: Dependency[] };

export type Replay = {
	result: ToolResult;
	allowed: Adapters["verifyResult"];
	tool?: Tool;
	external?: true;
	parents?: string[];
	target?: string;
};
type Resolve = (key: Dependency) => Promise<Replay[] | undefined>;
const sources = new WeakMap<ModelMessage[], Resolve>();
type ReadProvider = {
	resolve(turn: Turn, signal: AbortSignal): Promise<Resolve | undefined>;
	observations?(
		turn: Turn,
		signal: AbortSignal,
		references: readonly string[],
		matches: (left: ToolResult, right: ToolResult) => boolean,
	): Promise<ToolResult[]>;
	authorize?(
		turn: Turn,
		signal: AbortSignal,
	): (result: ToolResult, tool: Tool) => Promise<boolean>;
};
const providers = new WeakMap<Engine, ReadProvider>();

export function provideReads(
	engine: Engine,
	resolve: ReadProvider["resolve"],
	authorize?: ReadProvider["authorize"],
	observations?: ReadProvider["observations"],
) {
	providers.set(engine, { resolve, authorize, observations });
}

export function selectedObservations(
	engine: Engine | undefined,
	turn: Turn,
	signal: AbortSignal,
	references: readonly string[],
	matches: (left: ToolResult, right: ToolResult) => boolean,
) {
	return (
		engine &&
		providers.get(engine)?.observations?.(turn, signal, references, matches)
	);
}

export function inheritReads(engine: Engine, wrapper: Engine) {
	const provider = providers.get(engine);
	if (provider) providers.set(wrapper, provider);
	return wrapper;
}

export function suppliedReads(
	engine: Engine | undefined,
	turn: Turn,
	signal: AbortSignal,
) {
	return engine && providers.get(engine)?.resolve(turn, signal);
}

export function readAccess(
	engine: Engine | undefined,
	turn: Turn,
	signal: AbortSignal,
) {
	return engine && providers.get(engine)?.authorize?.(turn, signal);
}

export function historySource(messages?: ModelMessage[]) {
	return messages && sources.get(messages);
}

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
	const target = readTarget(result);
	return {
		runId: result.runId,
		callId: result.call.id,
		digest: fingerprint(result),
		position,
		...(target && { target }),
	};
}

type FileTimeline = Pick<
	RunState,
	"results" | "fileBatches" | "fileInputs" | "fileDependencies" | "fileTargets"
> & { revision?: number };

function batchStart(state: FileTimeline, index: number) {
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

function readTarget({ call, outcome }: ToolResult) {
	if (call.name !== "read_file" || outcome.kind !== "value") return;
	const target = resolvedTarget(call);
	if (target) return target;
	const { value } = outcome;
	const path =
		fields(value) && fields(value.source)
			? value.source.path
			: call.arguments.path;
	if (typeof path === "string") return fingerprint(normalize(path));
}

type Presentation = {
	inputs: Set<string>;
	active: Set<string>;
	expiry: Map<string, number>;
	expired: Map<string, number>;
};
const presentations = new WeakMap<EngineSession, Presentation>();

export function filePresentation(session: EngineSession, copy?: EngineSession) {
	const value = presentations.get(session);
	if (value && copy) presentations.set(copy, value);
	return value;
}

export function retiredSelections(
	session: EngineSession | undefined,
	results: ToolResult[],
) {
	const ids = session && presentations.get(session)?.expiry;
	return ids
		? new Set(results.filter(({ call }) => ids.has(call.id)))
		: fileView({ results }).retired;
}

function verifiedEdits(results: ToolResult[]) {
	const edits = new Map<string, number[]>();
	for (const [index, { call, outcome }] of results.entries()) {
		if (
			call.name !== "edit_file" ||
			outcome.kind !== "effect" ||
			typeof outcome.receipt.path !== "string"
		)
			continue;
		for (const path of new Set([outcome.receipt.path, call.arguments.path])) {
			if (typeof path !== "string") continue;
			const target = fingerprint(normalize(path));
			const changes = edits.get(target) ?? [];
			changes.push(index);
			edits.set(target, changes);
		}
	}
	return edits;
}

function newerVersions(
	results: ToolResult[],
	target: (result: ToolResult) => string | undefined,
) {
	const replaced = new Map<ToolResult, number>();
	const latest = new Map<
		string,
		{ index: number; version?: string; change?: number }
	>();
	for (let index = results.length - 1; index >= 0; index--) {
		const result = results[index];
		const { call, outcome } = result;
		if (
			call.name === "edit_file" &&
			outcome.kind === "failed" &&
			outcome.reason === errors.changed &&
			typeof call.arguments.path === "string"
		) {
			latest.set(fingerprint(normalize(call.arguments.path)), { index });
			continue;
		}
		if (
			call.name !== "read_file" ||
			selectedFile(call) ||
			outcome.kind !== "value" ||
			!fields(outcome.value)
		)
			continue;
		const { version } = outcome.value;
		const key = target(result);
		if (!key || typeof version !== "string") continue;
		const next = latest.get(key);
		const change = next?.version === version ? next.change : next?.index;
		if (change !== undefined) replaced.set(result, change);
		latest.set(key, { index, version, change });
	}
	return replaced;
}

function expiredDependencies(
	fileDependencies: Dependency[],
	replaced: (
		target: string | undefined,
		position: number,
	) => number | undefined,
) {
	const expired = new Map<string, number>();
	for (const key of fileDependencies) {
		const end = replaced(key.target, key.position);
		if (end !== undefined) expired.set(key.digest, end);
	}
	if (expired.size) {
		let changed = true;
		while (changed) {
			changed = false;
			for (const key of fileDependencies) {
				for (const digest of key.parents ?? []) {
					const change = expired.get(digest);
					if (
						change === undefined ||
						change >= (expired.get(key.digest) ?? Infinity)
					)
						continue;
					expired.set(key.digest, change);
					changed = true;
				}
			}
		}
	}
	return expired;
}

const dispatched = new WeakMap<ToolResult, ToolResult>();

function freshRequests(
	byId: Map<string, ToolResult>,
	retired: Set<ToolResult>,
	inputs: NonNullable<RunState["fileInputs"]>,
) {
	const aliases = new Map<string, string>();
	for (const { repeated } of inputs) {
		for (const { id, original } of repeated ?? []) {
			const read = byId.get(id);
			const previous = byId.get(original);
			if (
				read &&
				previous &&
				!retired.has(read) &&
				retired.has(previous) &&
				read.call.name === "read_file" &&
				isDeepStrictEqual(previous.call, { ...read.call, id: original })
			)
				aliases.set(id, original);
		}
	}
	const active = new Set(aliases.values());
	const renewals = new Map<string, string>();
	function present(turn: Turn): Turn {
		if (!aliases.size) return turn;
		return {
			...turn,
			results: turn.results.map((result) => {
				const id = aliases.get(result.call.id);
				if (!id || result.runId !== turn.runId) return result;
				const visible = { ...result, call: { ...result.call, id } };
				dispatched.set(visible, result);
				return visible;
			}),
		};
	}
	async function* renew(replies: AsyncIterable<ModelReply>) {
		for await (const reply of replies) {
			if (reply.kind !== "calls" || !Array.isArray(reply.calls)) {
				yield reply;
				continue;
			}
			const ids = new Set<string>();
			const calls = reply.calls.map((call) => {
				const previous = byId.get(call?.id);
				if (
					!previous ||
					!retired.has(previous) ||
					active.has(call.id) ||
					call.name !== "read_file" ||
					!isDeepStrictEqual(previous.call, call)
				)
					return call;
				if (ids.has(call.id)) throw new Error("Each call needs a unique ID");
				ids.add(call.id);
				const id = randomUUID();
				renewals.set(id, call.id);
				return { ...call, id };
			});
			yield { ...reply, calls };
		}
	}
	return { active, renewals, present, renew };
}

export function fileView(state: FileTimeline, session?: EngineSession) {
	const { results, fileDependencies = [], fileInputs = [] } = state;
	const byId = new Map(results.map((result) => [result.call.id, result]));
	const snapshots = new Map(fileInputs.map((item) => [item.first, item]));
	const edits = verifiedEdits(results);
	const replaced = (target: string | undefined, position: number) =>
		target ? edits.get(target)?.find((index) => index >= position) : undefined;
	const expired = expiredDependencies(fileDependencies, replaced);
	const targets = new Map(
		state.fileTargets?.map(({ id, target }) => [id, target]),
	);
	const target = (result: ToolResult) =>
		targets.get(result.call.id) ?? readTarget(result);
	const replacements = newerVersions(results, target);
	const comparison = new Set<string>();
	const retired = new Set<ToolResult>();
	const obsolete = new Set<string>();
	const expiry = new Map<ToolResult, number>();
	const prior = new Map<ToolResult, ToolResult[]>();
	const previous = new Map<ToolResult, Dependency[]>();
	const timeline =
		session && !fileInputs.length && !hasFileReads(results) && !expired.size
			? []
			: results;
	for (const [index, result] of timeline.entries()) {
		const start = batchStart(state, index);
		if (start === undefined) continue;
		const snapshot = snapshots.get(results[start].call.id);
		const inputs = snapshot?.reads;
		const reads =
			inputs?.flatMap((id) => byId.get(id) ?? []) ??
			results.slice(0, start).filter((read) => fileValue(read, true));
		if (inputs && reads.length !== inputs.length) continue;
		const sources = reads.filter((read) => {
			const end = expiry.get(read);
			return end === undefined || (end >= start && end !== index);
		});
		prior.set(
			result,
			actionRecord(result)
				? reads.filter((item) => (expiry.get(item) ?? Infinity) >= start)
				: sources,
		);
		if (snapshot?.previous)
			previous.set(
				result,
				snapshot.previous.map((source) => ({ ...source, position: start })),
			);
		const edit = replaced(target(result), index + 1);
		const replacement = replacements.get(result);
		const own =
			replacement !== undefined && replacement < (edit ?? Infinity)
				? replacement
				: edit;
		let end = own;
		for (const read of sources) {
			const change = expiry.get(read);
			if (change === undefined) continue;
			end = Math.min(change, end ?? Infinity);
		}
		for (const key of fileDependencies) {
			const change = expired.get(key.digest);
			if (change === undefined || change < start || key.position > index)
				continue;
			end = Math.min(change, end ?? Infinity);
		}
		if (end !== undefined) {
			expiry.set(result, end);
			retired.add(result);
			if (
				replacement === end &&
				end === index + 1 &&
				edit === undefined &&
				results[end].call.name === "read_file"
			)
				comparison.add(result.call.id);
			if (own === undefined && isFileRead(result)) obsolete.add(result.call.id);
		}
	}
	const fresh = freshRequests(byId, retired, fileInputs);
	const refreshed = new Set<number>();
	for (const read of timeline) {
		const replacement = replacements.get(read);
		if (replacement !== undefined && retired.has(results[replacement]))
			comparison.delete(read.call.id);
		if (retired.has(read)) continue;
		const path = target(read);
		if (path) for (const edit of edits.get(path) ?? []) refreshed.add(edit);
	}
	for (const id of obsolete) {
		const result = byId.get(id);
		const end = result && expiry.get(result);
		if (end === undefined || !refreshed.has(end) || fresh.active.has(id))
			obsolete.delete(id);
	}
	const inputs = new Set<string>();
	if (session)
		presentations.set(session, {
			inputs,
			active: new Set(
				results
					.filter(
						(read) =>
							!retired.has(read) &&
							(isFileRead(read) ||
								prior.get(read)?.length ||
								previous.get(read)?.length),
					)
					.map((read) => read.call.id),
			),
			expiry: new Map(Array.from(expiry, ([read, end]) => [read.call.id, end])),
			expired,
		});
	return {
		...fresh,
		inputs,
		presentedInputs() {
			const reads = new Set<string>();
			const earlier: Dependency[] = [];
			for (const id of inputs) {
				const item = byId.get(id);
				if (!item || retired.has(item)) continue;
				if (isFileRead(item)) reads.add(id);
				else {
					for (const source of prior.get(item) ?? [])
						if (!retired.has(source)) reads.add(source.call.id);
					earlier.push(...(previous.get(item) ?? []));
				}
			}
			return {
				reads: [...reads],
				...(earlier.length && { previous: references(earlier) }),
			};
		},
		retired,
		comparison,
		obsolete,
		expired,
		target,
		eligible(fact: ToolResult) {
			const local = byId.get(fact.call.id);
			if (local && local.runId === fact.runId) return !retired.has(local);
			return !expired.size || !expired.has(fingerprint(fact));
		},
		origins(index: number) {
			const result = results[index];
			const reads = prior.get(result);
			if (!reads || retired.has(result)) return;
			return [
				...reads
					.filter((read) => !retired.has(read) || actionRecord(result))
					.map((read) => referenceFor(read)),
				...(previous.get(result) ?? []),
				...fileDependencies.filter(
					(key) => key.position <= index && !expired.has(key.digest),
				),
			];
		},
	};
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
	const views = new Map<string, ReturnType<typeof fileView>>();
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
		let view = views.get(runId);
		if (!view) {
			view = fileView(state);
			views.set(runId, view);
		}
		const prior = view.origins(index);
		if (!record || !prior) return;
		const origin: Replay = { ...record, tool, target: view.target(result) };
		const sources = new Set<Replay>([origin]);
		for (const source of prior) {
			const required = await resolve(source);
			if (!required) return;
			for (const dependency of required)
				if (
					!view.expired.size ||
					!view.expired.has(fingerprint(dependency.result))
				)
					sources.add(dependency);
		}
		const resolved = [...sources];
		if (resolved.length > 1)
			origin.parents = resolved
				.slice(1)
				.map(({ result }) => fingerprint(result));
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
	const expired = session && presentations.get(session)?.expired;
	const grants = new Map<string, Replay>();
	if (session) selected.set(session, { reads, grants, external });
	const seen = new Set<string>();
	let requested = 0;
	function current() {
		const check = currentReads([], verify, signal, true, undefined, reads);
		return !check || check();
	}
	function register(result: ToolResult, access: AbortSignal | false) {
		if (result.outcome.kind !== "value") return;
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
		access,
		external,
		requested() {
			requested = reads.length;
		},
		retry() {
			reads.length = requested;
		},
		async observe(observations: ToolResult[], history?: ModelMessage[]) {
			const resolve = history && sources.get(history);
			for (const result of observations) {
				if (!grants.size || result.outcome.kind !== "value") continue;
				const key = referenceFor(result, 0);
				const grant = grants.get(key.digest);
				if (!grant || seen.has(key.digest)) continue;
				const [read, ...dependencies] =
					(await (resolve ?? external)(key)) ?? [];
				if (!isFileRead(result) && !read) {
					const stored = await store?.load(result.runId);
					if (
						stored?.runId !== result.runId ||
						(!stored.fileInputs?.length &&
							!stored.fileDependencies?.length &&
							!hasFileReads(stored.results))
					)
						continue;
				}
				if (!read) return false;
				seen.add(key.digest);
				if (isFileRead(result)) reads.push(granted(read, grant));
				for (const source of dependencies) {
					if (expired?.size && expired.has(fingerprint(source.result)))
						continue;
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
	{ retired, expired }: ReturnType<typeof fileView>,
	session: EngineSession,
) {
	const resolve = messages && sources.get(messages);
	const selection = selected.get(session);
	const dependencies: Dependency[] = [];
	const carried: (Replay | undefined)[] = [];
	for (const key of saved) {
		if (expired.has(key.digest)) {
			dependencies.push(key);
			continue;
		}
		const [record, ...sources] =
			(await (key.external ? selection?.external : resolve)?.(key)) ?? [];
		const read =
			record && !key.external
				? granted(record, selection?.grants.get(key.digest))
				: record;
		if (read && !key.target) {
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
		carried.push(
			read,
			...sources.filter(
				({ result }) => !expired.size || !expired.has(fingerprint(result)),
			),
		);
	}
	return { dependencies, carried };
}

export function saveReads(
	dependencies: Dependency[],
	position: number,
	history?: ReturnType<typeof historyReads>,
) {
	const known = new Set(dependencies.map((key) => key.digest));
	for (const { result, external, parents, target } of history?.reads ?? []) {
		const key = referenceFor(result, position);
		if (known.has(key.digest)) continue;
		known.add(key.digest);
		dependencies.push({
			...key,
			...(external && { external }),
			...(parents && { parents }),
			...(target && { target }),
		});
	}
}

export function rememberRead(
	message: ModelMessage,
	result: ToolResult,
	allowed: Adapters["verifyResult"],
	dependencies: Replay[] = [],
	parents?: string[],
	target?: string,
) {
	const reads = [...dependencies];
	if (fileValue(result, true))
		reads.push({ result: structuredClone(result), allowed, parents, target });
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
	return async (calls?: ToolCall[]) => {
		try {
			for (const read of reads) {
				signal.throwIfAborted();
				const copy = proposalInput(dispatched.get(read) ?? read, calls);
				if ((await verify(copy)) !== true) return false;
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
	includeOrdinary = true,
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
			if (!(await current(reply.kind === "calls" ? reply.calls : undefined))) {
				yield unavailable;
				return;
			}
			yield reply;
		}
	};
}
