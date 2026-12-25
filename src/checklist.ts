import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type {
	ModelContext,
	ModelReply,
	ToolCall,
	ToolResult,
} from "./index.js";

type Operation = Pick<ToolCall, "name" | "arguments">;
export type ChecklistStep = {
	id: string;
	description: string;
	dependsOn?: string[];
	operation: Operation;
	expected?: "effect" | "value";
};
export type ChecklistItem = Pick<
	ChecklistStep,
	"id" | "description" | "dependsOn"
> & {
	status: "open" | "waiting" | "completed";
};
export type Checklist = {
	steps: ChecklistStep[];
	retired: Operation[];
	placement: "recorded" | "temporary";
};
export interface ChecklistOptions {
	steps(
		input: string,
		previous: readonly ChecklistStep[],
	): readonly ChecklistStep[] | undefined;
	placement?: Checklist["placement"];
	claims?(text: string): readonly string[] | undefined;
}

const label = z.string().refine((s) => !!s.trim());
const operation = z.strictObject({
	name: label,
	arguments: z.record(z.string(), z.json()),
});
const plan = z.strictObject({
	steps: z.array(
		z.strictObject({
			id: label,
			description: label,
			dependsOn: z.array(label).optional(),
			operation,
			expected: z.enum(["effect", "value"]).optional(),
		}),
	),
	retired: z.array(operation),
	placement: z.enum(["recorded", "temporary"]),
});

function matches(a: Operation, b: Operation) {
	return a.name === b.name && isDeepStrictEqual(a.arguments, b.arguments);
}

export function validateChecklist(value: Checklist) {
	if (
		!plan.safeParse(value).success ||
		!isDeepStrictEqual(value, JSON.parse(JSON.stringify(value)))
	)
		throw new Error(
			"Provide a checklist with step IDs, descriptions and operations",
		);
	const pending = new Map(value.steps.map((step) => [step.id, step]));
	if (pending.size !== value.steps.length)
		throw new Error("Use a unique ID for each checklist step");
	const ordered: ChecklistStep[] = [];
	const known = new Set<string>();
	while (pending.size) {
		const before = pending.size;
		for (const [id, step] of pending) {
			if (step.dependsOn?.some((key) => !known.has(key))) continue;
			ordered.push(step);
			pending.delete(id);
			known.add(id);
		}
		if (pending.size === before)
			throw new Error(
				"Check the checklist for missing or circular dependencies",
			);
	}
	return ordered;
}

export function reviseChecklist(
	previous: Checklist | undefined,
	input: string,
	options?: ChecklistOptions,
): Checklist | undefined {
	const next = options?.steps(input, structuredClone(previous?.steps ?? []));
	if (next === undefined) return previous;
	const checklist: Checklist = {
		steps: structuredClone([...next]),
		retired: [],
		placement: options?.placement ?? previous?.placement ?? "temporary",
	};
	validateChecklist(checklist);
	if (previous) {
		for (const old of [
			...previous.retired,
			...previous.steps.map((s) => s.operation),
		]) {
			if (
				!next.some((s) => matches(s.operation, old)) &&
				!checklist.retired.some((op) => matches(op, old))
			)
				checklist.retired.push(old);
		}
	}
	return checklist;
}

export function workingChecklist(
	checklist: Checklist,
	results: ToolResult[],
	runId: string,
) {
	const confirmed = new Map<string, number>();
	const waiting = new Set<string>();
	for (const step of validateChecklist(checklist)) {
		const dependencies = step.dependsOn ?? [];
		if (dependencies.some((key) => !confirmed.has(key))) {
			waiting.add(step.id);
			continue;
		}
		const proof = results.findIndex(
			({ call, outcome }) =>
				matches(call, step.operation) &&
				outcome.kind === (step.expected ?? "effect"),
		);
		if (proof >= 0) {
			const ready = dependencies.reduce(
				(index, key) => Math.max(index, confirmed.get(key) ?? -1),
				proof,
			);
			confirmed.set(step.id, ready);
		}
	}
	const steps = checklist.steps.map(({ id, description, dependsOn }) => ({
		id,
		description,
		...(dependsOn?.length ? { dependsOn } : {}),
	}));
	const items: ChecklistItem[] = steps.map((step) => ({
		...step,
		status: confirmed.has(step.id)
			? "completed"
			: waiting.has(step.id)
				? "waiting"
				: "open",
	}));
	const updates = [...confirmed]
		.sort((a, b) => a[1] - b[1])
		.map(([id, index]) => ({
			content: "Confirmed checklist step " + JSON.stringify(id),
			result: results[index],
		}));
	const definition =
		"Current checklist. Steps stay open until confirmed here. Finish dependencies first. Ignore conflicting summaries.\n" +
		JSON.stringify(steps);
	const input = steps.length
		? [definition, ...updates.map((item) => item.content)]
		: [];

	function present(context?: ModelContext): ModelContext | undefined {
		if (context?.purpose !== "conversation" || !input.length) return context;
		if (checklist.placement === "temporary")
			return {
				...context,
				temporary: [...(context.temporary ?? []), ...input],
			};
		const messages = context.messages.slice();
		const first = messages.findIndex((m) => m.calls?.length);
		let cursor = first === -1 ? messages.length : first;
		messages.splice(cursor++, 0, { role: "user", content: definition });
		for (const { result, content } of updates) {
			if (result.runId === runId) {
				const reply = messages.findIndex(
					(m) => m.role === "tool" && m.callId === result.call.id,
				);
				cursor = Math.max(cursor, reply + 1);
				while (messages[cursor]?.role === "tool") cursor++;
			}
			messages.splice(cursor++, 0, { role: "user", content });
		}
		return { ...context, messages };
	}

	function report() {
		const done = items.filter((item) => item.status === "completed");
		const open = items.filter((item) => item.status !== "completed");
		return (
			[
				...(done.length
					? ["Confirmed", ...done.map((s) => "- " + s.description)]
					: []),
				...(open.length
					? ["Still open", ...open.map((s) => "- " + s.description)]
					: []),
			].join("\n") || "The checklist has changed."
		);
	}

	function answer(text: string, claims?: ChecklistOptions["claims"]) {
		if (!items.length) return text;
		try {
			const claimed = claims?.(text);
			if (
				claimed
					? claimed.every((id) => confirmed.has(id))
					: confirmed.size === items.length
			)
				return text;
		} catch {
			return report();
		}
		return report();
	}

	function propose(reply: ModelReply): ModelReply {
		if (reply.kind !== "calls" || reply.truncated) return reply;
		const calls = reply.calls.filter((call, index) => {
			if (checklist.retired.some((op) => matches(op, call))) return false;
			const steps = checklist.steps.filter((s) => matches(s.operation, call));
			if (!steps.length) return true;
			return (
				steps.every(({ id }) => !confirmed.has(id) && !waiting.has(id)) &&
				!results.some(
					(r) => r.outcome.kind === "effect" && matches(r.call, call),
				) &&
				!reply.calls.slice(0, index).some((prior) => matches(prior, call))
			);
		});
		if (calls.length === reply.calls.length) return reply;
		return calls.length
			? { kind: "calls", calls }
			: { kind: "candidate", text: report() };
	}
	return { items, input, present, propose, answer };
}
