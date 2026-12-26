import { isDeepStrictEqual } from "node:util";
import type { AssignmentState, AssignmentStore } from "./assignments.js";
import type { RunState, ToolResult } from "./index.js";
import { isFileRead, recordedAction, referenceFor } from "./file-evidence.ts";
import { compatible } from "./recovery.ts";
import type { RecoveryJournal } from "./tools.js";

type Inputs = {
	history: { runId: string; revision: number }[];
	values: {
		runId: string;
		callId: string;
		digest?: string;
		receiptOnly?: true;
	}[];
};
type Attempt = RunState & {
	workerInputs?: { calls: string[]; inputs: Inputs }[];
};
type Checks = {
	current(saved: AssignmentState): Promise<boolean>;
	available(
		saved: AssignmentState,
		result: ToolResult,
		evidence: ToolResult[],
	): Promise<boolean>;
};

export const workerChecks = Symbol();
export type WorkerStore = AssignmentStore & { [workerChecks]?: Checks };

export function inputsFor(run: Attempt, id?: string) {
	return run.workerInputs?.find(({ calls }) =>
		id === undefined ? !calls.length : calls.includes(id),
	)?.inputs;
}

export function visibleInputs(results: ToolResult[]): Inputs["values"] {
	return results
		.filter((result) => !isFileRead(result))
		.map((result) => {
			const original = recordedAction(result);
			const { runId, callId, digest } = referenceFor(original);
			return {
				runId,
				callId,
				digest,
				...(original !== result && { receiptOnly: true as const }),
			};
		});
}

export async function savedInput(
	run: RunState,
	id: string,
	journal: RecoveryJournal,
) {
	const saved = run.results.find(({ call }) => call.id === id);
	if (saved) return saved;
	const index = run.pending.findIndex((call) => call.id === id);
	if (index < 0) return;
	const record = await journal.load(run.runId, run.results.length);
	if (
		!record ||
		!compatible(
			record,
			run,
			(result, request) =>
				result?.runId === request.runId &&
				isDeepStrictEqual(result.call, request.call),
		)
	)
		return;
	const entry = record.entries[index];
	if (entry.kind === "stored") return entry.result;
	if (entry.kind === "confirmed")
		return (
			entry.result ?? {
				runId: run.runId,
				call: entry.call,
				outcome: {
					kind: "value" as const,
					value: { confirmedBy: "user", occurred: entry.occurred },
				},
			}
		);
}

export function saveWorkerInputs(run: Attempt, inputs: Inputs) {
	const ids = run.pending.map(({ id }) => id);
	const previous =
		run.workerInputs?.filter(
			({ calls }) =>
				calls.length &&
				calls.some((id) => run.results.some(({ call }) => call.id === id)),
		) ?? [];
	if (inputs.history.length || inputs.values.length)
		previous.push({ calls: ids, inputs });
	if (previous.length) run.workerInputs = previous;
	else delete run.workerInputs;
}
