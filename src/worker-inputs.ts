import type { AssignmentState, AssignmentStore } from "./assignments.js";
import type { RunState, ToolResult } from "./index.js";

type Inputs = {
	history: { runId: string; revision: number }[];
	values: { runId: string; callId: string }[];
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
