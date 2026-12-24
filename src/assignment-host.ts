import { isDeepStrictEqual } from "node:util";
import { createAssignment, type AssignmentOptions } from "./assignments.ts";
import type { Store, ToolResult } from "./index.js";

type Options = Omit<AssignmentOptions, "assignmentId" | "store" | "applies"> &
	Partial<Pick<AssignmentOptions, "applies">> & { store?: Store };

type Binding = Pick<AssignmentOptions, "assignmentId" | "store"> & {
	evidence(runId: string, results: ToolResult[]): void;
};

export type AssignmentFactory = ReturnType<typeof assignmentFactory>;

export function assignmentFactory({ store: owner, ...options }: Options) {
	return ({ assignmentId, store, evidence }: Binding) =>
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
				const prior = structuredClone(turn.evidence);
				evidence(turn.runId, prior);
				const changes = prior.filter(
					(result) => result.outcome.kind === "effect",
				);
				for await (const proposal of options.model(turn, signal, context)) {
					if (!changes.length || proposal.kind !== "calls") {
						yield proposal;
						continue;
					}
					const calls = proposal.calls.filter(
						(call) =>
							!changes.some(
								(prior) =>
									prior.call.name === call.name &&
									isDeepStrictEqual(prior.call.arguments, call.arguments),
							),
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
