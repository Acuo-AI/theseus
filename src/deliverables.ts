import { isDeepStrictEqual } from "node:util";
import type {
	AnswerPolicy,
	AnswerSubject,
	Json,
	ToolResult,
	Turn,
} from "./index.js";
import { activeInspection } from "./inspection.ts";

export const priorFacts = Symbol();
export type CheckedPolicy = AnswerPolicy & {
	[priorFacts]?: () => ToolResult[];
};

type Fields = Record<string, Json>;
type Target = { destination: string; version: string };

export type Deliverable = Target & {
	kind: "deliverable";
	label: string;
	required: Fields;
};

export type DeliveryEvidence = Target &
	(
		| { kind: "delivered" | "draft"; authorized: boolean; contents: Fields }
		| { kind: "failed" | "denied" }
	);

export type DeliveryCheck = {
	target: Deliverable;
	verdict: "completed" | "draft" | "failed" | "denied" | "unconfirmed";
};

function fields(value: unknown): value is Fields {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function assess(
	target: Deliverable,
	evidence?: DeliveryEvidence,
): DeliveryCheck["verdict"] {
	if (
		!evidence ||
		target.destination !== evidence.destination ||
		target.version !== evidence.version
	)
		return "unconfirmed";
	if (evidence.kind === "denied" || evidence.kind === "failed")
		return evidence.kind;
	if (
		(evidence.kind !== "draft" && evidence.kind !== "delivered") ||
		evidence.authorized !== true ||
		!fields(evidence.contents)
	)
		return "unconfirmed";
	let missing = false;
	for (const [name, value] of Object.entries(target.required)) {
		if (!Object.hasOwn(evidence.contents, name)) missing = true;
		else if (!isDeepStrictEqual(evidence.contents[name], value))
			return "failed";
	}
	if (missing) return "unconfirmed";
	return evidence.kind === "draft" ? "draft" : "completed";
}

export async function checkDeliveries(
	policy: AnswerPolicy,
	subjects: AnswerSubject[],
	turn: Turn,
	signal: AbortSignal,
) {
	const checks: DeliveryCheck[] = [];
	for (const target of subjects) {
		if (target.kind !== "deliverable") continue;
		if (
			![target.label, target.destination, target.version].every(
				(s) => typeof s === "string" && s.trim(),
			) ||
			!fields(target.required) ||
			!Object.keys(target.required).length ||
			!isDeepStrictEqual(target, JSON.parse(JSON.stringify(target)))
		)
			throw new Error(
				"Identify the deliverable, destination, version and required contents",
			);
		signal.throwIfAborted();
		const done = activeInspection()?.verifying();
		let verdict: DeliveryCheck["verdict"] = "unconfirmed";
		try {
			const evidence = await policy.inspectDelivery?.(
				structuredClone(target),
				structuredClone(turn),
				signal,
			);
			verdict = assess(target, evidence);
		} catch {
			signal.throwIfAborted();
		} finally {
			done?.();
		}
		signal.throwIfAborted();
		checks.push({ target, verdict });
	}
	return checks;
}
