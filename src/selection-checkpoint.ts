import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Json, RunState, ToolCall, Turn } from "./index.js";
import { validateBatch } from "./validation.ts";

export function fingerprint(data: unknown) {
	const value = JSON.stringify(data, (_, item) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(
					Object.keys(item)
						.sort()
						.map((key) => [key, item[key]]),
				)
			: item,
	);
	return createHash("sha256").update(value).digest("hex");
}

export function binding(
	turn: Turn,
	group: ToolCall[],
	pending: ToolCall[],
	position: number,
	rechecking: string[],
) {
	const { runId, input, instructions, tools, results } = turn;
	const calls = [...results.map((result) => result.call), ...pending];
	return fingerprint({
		runId,
		input,
		instructions,
		tools,
		group,
		calls,
		position,
		...(rechecking.length ? { rechecking } : {}),
	});
}

function selected(checkpoint?: Json): checkpoint is Record<string, Json> {
	return (
		!!checkpoint &&
		typeof checkpoint === "object" &&
		!Array.isArray(checkpoint) &&
		checkpoint.engine === "selection"
	);
}

export function selectedRead(checkpoint: Json | undefined, call: ToolCall) {
	return (
		selected(checkpoint) &&
		Array.isArray(checkpoint.group) &&
		checkpoint.group.some(
			(item) =>
				item &&
				typeof item === "object" &&
				"name" in item &&
				item.name === call.name &&
				isDeepStrictEqual(item.arguments, call.arguments),
		)
	);
}

export function restore(
	turn: Turn,
	checkpoint?: Json,
	pending: ToolCall[] = [],
): { group: ToolCall[]; rechecking: string[]; checkpoint?: Json } {
	if (!selected(checkpoint)) {
		if (
			checkpoint &&
			typeof checkpoint === "object" &&
			"binding" in checkpoint &&
			"group" in checkpoint
		)
			throw new Error("Invalid selection checkpoint");
		return { group: [], rechecking: [], checkpoint };
	}
	const group = checkpoint.group as ToolCall[];
	const position = checkpoint.position as number;
	const rechecking = (
		checkpoint.rechecking === undefined ? [] : checkpoint.rechecking
	) as string[];
	if (
		checkpoint.runId !== turn.runId ||
		!Array.isArray(rechecking) ||
		!rechecking.every((value) => typeof value === "string") ||
		!Array.isArray(group) ||
		!validateBatch({ ...turn, results: [] }, group)
	)
		throw new Error("Invalid selection checkpoint");
	if (
		!Number.isSafeInteger(position) ||
		position < 0 ||
		(pending.length
			? position !== turn.results.length
			: position >= turn.results.length) ||
		checkpoint.binding !== binding(turn, group, pending, position, rechecking)
	)
		throw new Error("Mismatched selection checkpoint");
	return {
		group,
		rechecking,
		checkpoint: checkpoint.inner,
	};
}

export function historyState(state: RunState) {
	const { checkpoint } = state;
	if (!selected(checkpoint)) return state;
	return {
		...state,
		checkpoint: restore(state, checkpoint, state.pending).checkpoint,
	};
}
