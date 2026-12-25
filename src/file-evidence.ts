import { z } from "zod";
import {
	digest,
	errors,
	FileError,
	textContent,
	type FileTarget,
} from "./file-paths.ts";
import type {
	Adapters,
	Json,
	Model,
	ModelContext,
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
		return edit.arguments.path === path ||
			edit.arguments.path === call.arguments.path
			? [edit]
			: [];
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

export function currentReads(
	results: ToolResult[],
	verify: Adapters["verifyResult"],
	signal: AbortSignal,
	includeOrdinary = false,
) {
	const reads = results.filter(
		({ call, outcome }) =>
			outcome.kind === "value" &&
			(selectedFile(call) ||
				(includeOrdinary &&
					call.name === "read_file" &&
					fields(outcome.value) &&
					typeof outcome.value.version === "string" &&
					typeof outcome.value.content === "string")),
	);
	if (!reads.length) return;
	return async () => {
		for (const read of reads) {
			signal.throwIfAborted();
			try {
				if ((await verify(structuredClone(read))) !== true) return false;
			} catch {
				signal.throwIfAborted();
				return false;
			}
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
			if (reply.kind !== "progress" && !(await current())) {
				yield unavailable;
				return;
			}
			yield reply;
		}
	};
}
