import { isDeepStrictEqual } from "node:util";
import { createAssignment, type AssignmentOptions } from "./assignments.ts";
import { sameOperation } from "./checklist.ts";
import { recordedAction } from "./file-evidence.ts";
import type { RunState, Store, ToolResult } from "./index.js";

type Options = Omit<AssignmentOptions, "assignmentId" | "store" | "applies"> &
	Partial<Pick<AssignmentOptions, "applies">> & { store?: Store };

type Resuming = Pick<RunState, "runId" | "results" | "pending">;
type Binding = Pick<AssignmentOptions, "assignmentId" | "store"> & {
	evidence(runId: string, results: ToolResult[]): void;
	resuming?: Resuming | (() => Resuming | undefined);
};

export type AssignmentFactory = ReturnType<typeof assignmentFactory>;

export function assignmentFactory({ store: owner, ...options }: Options) {
	return ({ assignmentId, store, evidence, resuming: resume }: Binding) =>
		createAssignment({
			...options,
			assignmentId,
			store: owner
				? {
						load: store.load,
						async commit(next, previous) {
							if (!(await store.commit(next, previous))) return false;
							const run = next.current;
							const replaced = next.previous.at(-1);
							if (
								run.revision === 1 &&
								replaced &&
								replaced.status !== "answered" &&
								replaced.status !== "cancelled"
							) {
								const stopped = {
									...structuredClone(replaced),
									revision: replaced.revision + 1,
									status: "cancelled" as const,
								};
								if (!(await owner.commit(stopped, replaced.revision)))
									throw new Error("Check the previous request with the host.");
							}
							if (!(await owner.commit(structuredClone(run), run.revision - 1)))
								throw new Error(
									"Check the host's saved request before continuing.",
								);
							return true;
						},
					}
				: store,
			applies: options.applies ?? (() => true),
			async *model(turn, signal, context) {
				const prior = structuredClone(turn.evidence.map(recordedAction));
				evidence(turn.runId, prior);
				const changes = prior.filter(
					(result) => result.outcome.kind === "effect",
				);
				const resuming = typeof resume === "function" ? resume() : resume;
				if (resuming?.runId === turn.runId) {
					const earlier = [
						...resuming.results.map(({ call }) => call),
						...resuming.pending,
					];
					for (const view of turn.results) {
						const result = recordedAction(view);
						const { runId, call, outcome } = result;
						if (
							outcome.kind === "effect" &&
							earlier.some((item) => isDeepStrictEqual(item, call)) &&
							(!options.applies ||
								(await options.applies(
									structuredClone({ runId, call }),
									turn.input,
								)) === true)
						)
							changes.push(structuredClone(result));
					}
				}
				const open = new Set(
					turn.checklist
						?.filter((step) => step.status === "open")
						.map((step) => step.id),
				);
				const planned =
					changes.length && open.size
						? (await store.load(assignmentId))?.checklist?.steps.filter(
								(step) => open.has(step.id),
							)
						: undefined;
				for await (const proposal of options.model(turn, signal, context)) {
					if (!changes.length || proposal.kind !== "calls") {
						yield proposal;
						continue;
					}
					const calls = proposal.calls.filter(
						(call) =>
							planned?.some(({ operation }) =>
								sameOperation(operation, call),
							) || !changes.some((prior) => sameOperation(prior.call, call)),
					);
					if (calls.length) yield { ...proposal, calls };
					else
						yield {
							kind: "candidate",
							text: "That change was already confirmed.",
						};
				}
			},
		});
}
