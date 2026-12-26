import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type {
	EngineSession,
	ModelContext,
	ModelReply,
	ToolCall,
	ToolResult,
	Turn,
} from "./index.js";
import { fingerprint } from "./selection-checkpoint.ts";

type Operation = Pick<ToolCall, "name" | "arguments">;
type Binding = {
	runId: string;
	callId: string;
	stepId: string;
	reads?: string[];
};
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
	observations?: string[];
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
		.array(
			z.strictObject({
				runId: label,
				callId: label,
				stepId: label,
				reads: z.array(label).optional(),
			}),
		)
		.optional(),
	observations: z.array(label).optional(),
	placement: z.enum(["recorded", "temporary"]),
});

export function sameOperation(a: Operation, b: Operation) {
	return a.name === b.name && isDeepStrictEqual(a.arguments, b.arguments);
}

function key(runId: string, callId: string) {
	return JSON.stringify([runId, callId]);
}

function identity({ runId, call }: ToolResult) {
	return key(runId, call.id);
}

function boundCalls(checklist: Checklist) {
	return new Map(
		(checklist.bindings ?? []).map((item) => [
			key(item.runId, item.callId),
			item,
		]),
	);
}

export function sameObservation(checklist: Checklist) {
	const bindings = boundCalls(checklist);
	return (left: ToolResult, right: ToolResult) => {
		const original = identity(left);
		const current = identity(right);
		if (original === current) return true;
		if (!sameOperation(left.call, right.call)) return false;
		const first = bindings.get(original);
		const second = bindings.get(current);
		return !first || !second || first.stepId === second.stepId;
	};
}

export const shownObservations = new WeakMap<ToolCall, string>();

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
		...(previous?.observations ? { observations: previous.observations } : {}),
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
	proof: ToolResult[],
	runId: string,
	requests: string[],
	supplied: ToolResult[] = [],
	accepted: ToolResult[] = [],
) {
	const ordered = validateChecklist(checklist);
	const signatures = new Map<string, string>();
	const reads = new Map<string, { step: ChecklistStep; signature: string }>();
	for (const step of ordered) {
		const dependencies = (step.dependsOn ?? [])
			.map((id) => signatures.get(id))
			.sort();
		const signature = fingerprint([
			step.id,
			step.operation,
			step.expected ?? "effect",
			dependencies,
		]);
		signatures.set(step.id, signature);
		if (step.expected === "value") {
			reads.set(step.id, { signature, step });
		}
	}
	const bindings = boundCalls(checklist);
	const verified = new Set(
		proof.filter((result) => result.outcome.kind === "value").map(identity),
	);
	const unavailable = new Set<string>();
	const local = new Set(accepted.map(identity));
	const updated = new Set<string>();
	for (const result of proof) {
		const binding = bindings.get(identity(result));
		const read = binding && reads.get(binding.stepId);
		if (binding && read && sameOperation(read.step.operation, result.call))
			updated.add(binding.stepId);
	}
	for (const result of accepted) {
		const request = identity(result);
		const binding = bindings.get(request);
		const operation = binding && reads.get(binding.stepId)?.step.operation;
		if (!binding || !operation || !sameOperation(operation, result.call))
			continue;
		if (verified.has(request)) unavailable.delete(binding.stepId);
		else unavailable.add(binding.stepId);
	}
	const observations = supplied.filter((result) => {
		const request = identity(result);
		if (local.has(request)) return false;
		const assigned = bindings.get(request);
		if (!assigned) return true;
		const read = reads.get(assigned.stepId);
		return (
			read &&
			sameOperation(read.step.operation, result.call) &&
			!updated.has(assigned.stepId)
		);
	});
	const results = [
		...observations,
		...proof.filter((result) => {
			const binding = bindings.get(identity(result));
			return (
				!binding ||
				result.outcome.kind !== "value" ||
				!unavailable.has(binding.stepId)
			);
		}),
	];
	const confirmed = new Map<string, number>();
	const performed = new Map<string, number>();
	const waiting = new Map<string, number[]>();
	const ready = (step: ChecklistStep) =>
		!step.dependsOn?.some((id) => !confirmed.has(id));
	const open = (step: ChecklistStep) =>
		!confirmed.has(step.id) && !performed.has(step.id) && ready(step);
	function readHistory() {
		const prior = [...reads].flatMap(([id, { signature }]) =>
			confirmed.has(id) ? [signature] : [],
		);
		return prior.length ? { reads: prior } : {};
	}
	function readBefore(binding: Binding | undefined, id: string) {
		const signature = reads.get(id)?.signature;
		return signature && binding?.reads?.includes(signature);
	}
	for (const [index, result] of results.entries()) {
		const { call, outcome } = result;
		if (outcome.kind !== "value" && outcome.kind !== "effect") continue;
		const request = identity(result);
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
		bindings.set(
			request,
			assigned ?? {
				runId: result.runId,
				callId: call.id,
				stepId: step.id,
				...readHistory(),
			},
		);
		if (ready(step) && (step.expected ?? "effect") === outcome.kind) {
			confirmed.set(step.id, index);
			performed.delete(step.id);
		} else {
			if (outcome.kind === "effect") performed.set(step.id, index);
			if ((step.expected ?? "effect") === outcome.kind) {
				const delayed = waiting.get(step.id) ?? [];
				delayed.push(index);
				waiting.set(step.id, delayed);
			}
		}
	}
	for (const step of ordered) {
		if (confirmed.has(step.id) || !ready(step)) continue;
		const index = waiting.get(step.id)?.find((index) => {
			const prior = bindings.get(identity(results[index]));
			return step.dependsOn?.every((id) => {
				const position = confirmed.get(id);
				return (
					position !== undefined && (position < index || readBefore(prior, id))
				);
			});
		});
		if (index !== undefined) {
			confirmed.set(step.id, index);
			performed.delete(step.id);
		}
	}
	const active = observations.filter((result, index) => {
		const binding = bindings.get(identity(result));
		if (!binding) return false;
		if (confirmed.get(binding.stepId) === index) return true;
		const required = reads.get(binding.stepId)?.step.dependsOn;
		return required?.length && required.every((id) => readBefore(binding, id));
	});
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
	const updatesAt = new Map<string, number>();
	for (const step of ordered) {
		let position = confirmed.get(step.id);
		if (position === undefined) continue;
		for (const id of step.dependsOn ?? [])
			position = Math.max(position, updatesAt.get(id) ?? position);
		updatesAt.set(step.id, position);
	}
	const updates = [...updatesAt, ...performed]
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
		const shown = new Map<string, ToolCall>();
		for (const message of messages) {
			for (const item of message.calls ?? []) {
				const digest = shownObservations.get(item);
				if (digest) shown.set(digest, item);
			}
		}
		for (const { result, content } of updates) {
			const call =
				result.runId === runId
					? result.call
					: shown.size
						? shown.get(fingerprint(result))
						: undefined;
			if (call) {
				const reply = messages.findIndex(
					(m) => m.role === "tool" && m.callId === call.id,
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
		const prior = readHistory();
		const calls = requests.filter((call) => {
			if (checklist.retired.some((op) => sameOperation(op, call))) return false;
			const planned = checklist.steps.filter((s) =>
				sameOperation(s.operation, call),
			);
			if (!planned.length) return true;
			const assigned = pending && bindings.get(key(runId, call.id));
			const step =
				planned.find(
					(s) =>
						(!assigned || s.id === assigned.stepId) &&
						!taken.has(s.id) &&
						open(s),
				) ??
				planned.find(
					(s) =>
						(!assigned || s.id === assigned.stepId) &&
						s.expected === "value" &&
						(confirmed.has(s.id) || open(s)),
				);
			if (!step) return false;
			taken.add(step.id);
			added.push({
				runId,
				callId: call.id,
				stepId: step.id,
				...prior,
			});
			return true;
		});
		return { calls, added };
	}

	function record(pending: ToolCall[]) {
		const saved = new Map(bindings);
		for (const item of select(pending).added)
			saved.set(key(item.runId, item.callId), item);
		const next = { ...checklist };
		if (saved.size) next.bindings = [...saved.values()];
		if (active.length) next.observations = active.map(fingerprint);
		else delete next.observations;
		return next;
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
	const lastEffect = results.findLastIndex(
		(result) => result.outcome.kind === "effect",
	);
	function freshRead(
		result: ToolResult,
		requested: boolean,
		previous: readonly { result: ToolResult }[] = [],
	) {
		const matches = ordered.filter(
			(step) =>
				step.expected === "value" && sameOperation(step.operation, result.call),
		);
		if (!matches.length) return false;
		const request = identity(result);
		const assigned = bindings.get(request);
		const index = results.findIndex((item) => identity(item) === request);
		if (
			index < 0
				? local.has(request)
				: !isDeepStrictEqual(results[index], result)
		)
			return true;
		if (!requested) return false;
		if (index < lastEffect) return true;
		const step = matches.find(open);
		if (!step) return false;
		if (assigned && assigned.stepId !== step.id) return true;
		if (index >= 0) return true;
		const position = (item: ToolResult) =>
			previous.findLastIndex((entry) => isDeepStrictEqual(entry.result, item));
		return (
			step.dependsOn?.some((id) => {
				const prior = observations[confirmed.get(id) ?? -1];
				if (!prior) return true;
				const before = position(prior);
				return before < 0 || before >= position(result);
			}) ?? false
		);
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
		observations: active,
		freshRead,
		expectsRead: (call: ToolCall) =>
			ordered.some(
				(step) =>
					step.expected === "value" && sameOperation(step.operation, call),
			),
		input,
		present,
		propose,
		answer,
		record,
		permits,
		background,
	};
}

export type ActiveChecklist = {
	current(): ReturnType<typeof workingChecklist> | undefined;
	canUse(turn: Turn, result: ToolResult): Promise<boolean>;
};

export const activeChecklists = new WeakMap<EngineSession, ActiveChecklist>();
