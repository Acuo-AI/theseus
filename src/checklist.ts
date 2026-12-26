import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type {
	EngineSession,
	ModelContext,
	ModelReply,
	ToolCall,
	ToolResult,
} from "./index.js";

type Operation = Pick<ToolCall, "name" | "arguments">;
type Binding = { runId: string; callId: string; stepId: string };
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
	outOfOrder?: true;
};
export type Checklist = {
	steps: ChecklistStep[];
	retired: (Operation & { stepId?: string })[];
	bindings?: Binding[];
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
	retired: z.array(operation.extend({ stepId: label.optional() })),
	bindings: z
		.array(z.strictObject({ runId: label, callId: label, stepId: label }))
		.optional(),
	placement: z.enum(["recorded", "temporary"]),
});

export function sameOperation(a: Operation, b: Operation) {
	return a.name === b.name && isDeepStrictEqual(a.arguments, b.arguments);
}

function key(runId: string, callId: string) {
	return JSON.stringify([runId, callId]);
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
	const calls = new Set<string>();
	for (const binding of value.bindings ?? []) {
		const id = key(binding.runId, binding.callId);
		if (calls.has(id))
			throw new Error("Each call belongs to one checklist step");
		calls.add(id);
	}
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
		...(previous?.bindings ? { bindings: previous.bindings } : {}),
		placement: options?.placement ?? previous?.placement ?? "temporary",
	};
	validateChecklist(checklist);
	if (previous) {
		for (const old of [
			...previous.retired,
			...previous.steps.map(({ id, operation }) => ({
				...operation,
				stepId: id,
			})),
		]) {
			if (
				!next.some((s) => sameOperation(s.operation, old)) &&
				!checklist.retired.some((op) => sameOperation(op, old))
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
	requests: string[],
) {
	const ordered = validateChecklist(checklist);
	const bindings = new Map(
		(checklist.bindings ?? []).map((item) => [
			key(item.runId, item.callId),
			item,
		]),
	);
	const confirmed = new Map<string, number>();
	const performed = new Map<string, number>();
	const ready = (step: ChecklistStep) =>
		!step.dependsOn?.some((id) => !confirmed.has(id));
	const open = (step: ChecklistStep) =>
		!confirmed.has(step.id) && !performed.has(step.id) && ready(step);
	for (const [index, result] of results.entries()) {
		const { call, outcome } = result;
		if (outcome.kind !== "value" && outcome.kind !== "effect") continue;
		const request = key(result.runId, call.id);
		const assigned = bindings.get(request);
		const candidates = ordered.filter(
			(step) =>
				(!assigned || assigned.stepId === step.id) &&
				!confirmed.has(step.id) &&
				(outcome.kind === "effect" || step.expected === "value") &&
				sameOperation(call, step.operation),
		);
		const step =
			candidates.find(
				(s) => open(s) && (s.expected ?? "effect") === outcome.kind,
			) ??
			candidates.find((s) => !performed.has(s.id)) ??
			candidates[0];
		if (!step) continue;
		bindings.set(request, {
			runId: result.runId,
			callId: call.id,
			stepId: step.id,
		});
		if (ready(step) && (step.expected ?? "effect") === outcome.kind) {
			confirmed.set(step.id, index);
			performed.delete(step.id);
		} else if (outcome.kind === "effect") performed.set(step.id, index);
	}
	const early = new Set(
		ordered
			.filter(
				(step) =>
					performed.has(step.id) && ready(step) && step.expected !== "value",
			)
			.map((step) => step.id),
	);
	const steps = checklist.steps.map(({ id, description, dependsOn }) => ({
		id,
		description,
		...(dependsOn?.length ? { dependsOn } : {}),
	}));
	const items: ChecklistItem[] = steps.map((step, index) => ({
		...step,
		...(early.has(step.id) ? { outOfOrder: true as const } : {}),
		status: confirmed.has(step.id)
			? "completed"
			: open(checklist.steps[index])
				? "open"
				: "waiting",
	}));
	const updates = [...confirmed, ...performed]
		.sort((a, b) => a[1] - b[1])
		.map(([id, index]) => ({
			content: confirmed.has(id)
				? "Confirmed checklist step " + JSON.stringify(id)
				: "Checklist step " +
					JSON.stringify(id) +
					(early.has(id)
						? " ran before its prerequisites were confirmed. The requested order was not met."
						: " already ran. Required evidence is missing.") +
					" Do not repeat the action.",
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
		const remaining = items.filter(
			(item) => item.status !== "completed" && !performed.has(item.id),
		);
		const unordered = items.filter((item) => item.outOfOrder);
		const unverified = items.filter(
			(item) => performed.has(item.id) && !item.outOfOrder,
		);
		return (
			[
				...(done.length
					? ["Confirmed", ...done.map((s) => "- " + s.description)]
					: []),
				...(unordered.length
					? [
							"These steps ran too early. I won’t repeat them.",
							...unordered.map((s) => "- " + s.description),
						]
					: []),
				...(remaining.length
					? ["Still open", ...remaining.map((s) => "- " + s.description)]
					: []),
				...(unverified.length
					? [
							"These actions already ran. I still need evidence to confirm the steps.",
							...unverified.map((s) => "- " + s.description),
						]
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

	function select(requests: ToolCall[], pending = false) {
		const taken = new Set<string>();
		const added: Binding[] = [];
		const calls = requests.filter((call) => {
			if (checklist.retired.some((op) => sameOperation(op, call))) return false;
			const planned = checklist.steps.filter((s) =>
				sameOperation(s.operation, call),
			);
			if (!planned.length) return true;
			const assigned = pending && bindings.get(key(runId, call.id));
			const step = planned.find(
				(s) =>
					(!assigned || s.id === assigned.stepId) &&
					!taken.has(s.id) &&
					open(s),
			);
			if (!step) return false;
			taken.add(step.id);
			added.push({ runId, callId: call.id, stepId: step.id });
			return true;
		});
		return { calls, added };
	}

	function record(pending: ToolCall[]) {
		const saved = new Map(bindings);
		for (const item of select(pending).added)
			saved.set(key(item.runId, item.callId), item);
		return saved.size
			? { ...checklist, bindings: [...saved.values()] }
			: checklist;
	}

	function propose(reply: ModelReply): ModelReply {
		if (reply.kind !== "calls" || reply.truncated) return reply;
		const { calls } = select(reply.calls);
		if (calls.length === reply.calls.length) return reply;
		return calls.length
			? { kind: "calls", calls }
			: { kind: "candidate", text: report() };
	}
	function permits(pending: ToolCall[]) {
		return select(pending, true).calls.length === pending.length;
	}
	function background(call: ToolCall, argument: string) {
		for (const text of requests) {
			const attempt = { ...call, arguments: { [argument]: text } };
			const steps = checklist.steps.filter((step) =>
				sameOperation(step.operation, attempt),
			);
			if (steps.length) return { call: attempt, requested: steps.some(open) };
			const prior = checklist.retired.find((operation) =>
				sameOperation(operation, attempt),
			);
			if (!prior) continue;
			const replacement = checklist.steps.find(
				(step) =>
					step.id === prior.stepId &&
					step.operation.name === call.name &&
					Object.keys(step.operation.arguments).length === 1 &&
					typeof step.operation.arguments[argument] === "string",
			);
			return replacement
				? {
						call: { id: call.id, ...structuredClone(replacement.operation) },
						requested: open(replacement),
					}
				: { call: attempt, requested: false };
		}
		return { call, requested: false };
	}
	return {
		items,
		input,
		present,
		propose,
		answer,
		record,
		permits,
		background,
	};
}

export const activeChecklists = new WeakMap<
	EngineSession,
	ReturnType<typeof workingChecklist>
>();
