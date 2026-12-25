import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createModelHost, modelDriver } from "./connections.ts";
import { recordRun } from "./inspection-store.ts";
import { reportUsage } from "./inspection.ts";
import { connection, ConnectionError, type Connection } from "./provider.ts";
import type { Model, RunState, ToolResult } from "./index.js";
import { openNotebookService, type Exercise } from "./notebook-service.ts";
import {
	createToolAccess,
	type ApproveTool,
	type ManagedTool,
} from "./permissions.ts";
import { listSessions, openSession } from "./sessions.ts";
import { createToolSettings } from "./tool-settings.ts";
import type { ToolRequest } from "./tools.js";

export const task = "Add Iris, then Moss, to my notebook.";
const names = ["Iris", "Moss"];

export function quoteLine(text: unknown) {
	return JSON.stringify(text).replace(
		/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu,
		(char) => `\\u${char.charCodeAt(0).toString(16)}`,
	);
}

function confirmed(outcome: ToolResult["outcome"]) {
	return (
		outcome.kind === "value" &&
		isDeepStrictEqual(outcome.value, {
			confirmedBy: "user",
			occurred: true,
		})
	);
}

const script: Model = async function* ({ results }) {
	if (!results.length) {
		yield {
			kind: "calls",
			calls: names.map((text, index) => ({
				id: index ? "B" : "A",
				name: "append",
				arguments: { text },
			})),
		};
		return;
	}
	let text: string;
	if (results.every((r) => r.outcome.kind === "effect")) {
		text = `I added ${results.map((r) => r.call.arguments.text).join(" and ")}.`;
	} else {
		text = results
			.map(({ call, outcome }) => {
				const name = call.arguments.text;
				if (outcome.kind === "effect") return `I added ${name}.`;
				if (outcome.kind === "value") {
					return `You confirmed ${name} ${confirmed(outcome) ? "was" : "wasn't"} added.`;
				}
				return `I didn't add ${name}.`;
			})
			.join(" ");
	}
	yield { kind: "candidate", text };
};

type Result =
	| {
			kind: "answered" | "denied" | "incomplete";
			answer: string;
			confirmation?: string;
	  }
	| { kind: "lost" | "cancelled" | "failed" | "needs_approval" }
	| {
			kind: "unconfirmed";
			request: ToolRequest;
			verified: ToolResult[];
			confirm(occurred: boolean): Promise<boolean>;
	  };

function complete(results: ToolResult[], model?: string) {
	return (
		results.length === names.length &&
		results.every(
			({ call, outcome }, i) =>
				call.arguments.text === names[i] &&
				(outcome.kind === "effect" ||
					(outcome.kind === "value" && (!model || confirmed(outcome)))),
		)
	);
}

function finished(state: RunState, model?: string): Result {
	const { results } = state;
	const reply: { answer: string; confirmation?: string } = {
		answer: state.candidate ?? "",
	};
	const decision =
		model && results.find(({ outcome }) => outcome.kind === "value");
	if (decision) {
		const text = decision.call.arguments.text;
		const repeated =
			results[0].outcome.kind === "effect" &&
			results[0].call.arguments.text === text;
		reply.confirmation = `You confirmed ${quoteLine(text)} ${confirmed(decision.outcome) ? "was" : "wasn't"} added${repeated ? " a second time" : ""}.`;
	}
	if (results.some((r) => r.outcome.kind === "denied"))
		return { kind: "denied", ...reply };
	return {
		kind: complete(results, model) ? "answered" : "incomplete",
		...reply,
	};
}

export function openNotebook(
	directory: string,
	initial?: { recovery: Exercise["recovery"]; connection?: Connection },
) {
	const scope = { directory, project: directory };
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const id = initial ? undefined : listSessions(scope)[0]?.id;
	if (!initial && !id) return;
	const session = openSession({ ...scope, id });
	let service: ReturnType<typeof openNotebookService>;
	try {
		service = openNotebookService(
			join(directory, `${session.id}.sqlite`),
			initial && {
				recovery: initial.recovery,
				model: initial.connection?.name,
			},
		);
	} catch (error) {
		session.close();
		throw error;
	}
	const { store, journal } = session;
	const settings = createToolSettings(scope);
	function driver() {
		const name = service.exercise.model;
		if (name === undefined) return { model: script, engine: undefined };
		const selected =
			initial?.connection ?? connection(session.pendingSettings()?.connection);
		if (selected.name !== name) throw new ConnectionError("setup");
		return modelDriver({ connection: selected }, { onUsage: reportUsage });
	}

	async function verified(result: ToolResult) {
		const { outcome, runId, call } = result;
		if (outcome.kind === "effect")
			return isDeepStrictEqual(result, service.read(result));
		if (outcome.kind !== "value") return false;
		const state = await store.load(runId);
		if (!state) return false;
		let offset = 0;
		while (offset <= state.results.length) {
			const record = await journal.load(runId, offset);
			if (!record?.entries.length) return false;
			const match = record.entries.find((entry) =>
				isDeepStrictEqual(entry.call, call),
			);
			if (match)
				return (
					match.kind === "confirmed" &&
					isDeepStrictEqual(outcome.value, {
						confirmedBy: "user",
						occurred: match.occurred,
					})
				);
			offset += record.entries.length;
		}
		return false;
	}

	const tool: ManagedTool = {
		title: "Add a notebook line",
		handler: {
			tool: {
				name: "append",
				description: "Add one line to the example notebook.",
				schema: {
					type: "object",
					properties: { text: { type: "string" } },
					required: ["text"],
					additionalProperties: false,
				},
			},
			authorize: (_, signal) => signal,
			execute(request, { signal, permitted }) {
				if (!permitted()) throw new Error("Permission changed.");
				return service.append(request, signal);
			},
		},
		access: () => "ask",
		describe: ({ call }) =>
			`Add ${quoteLine(call.arguments.text)} to the notebook?`,
		read: service.read,
		lookup: service.lookup,
		verifyResult: verified,
	};

	async function drive(
		approve: ApproveTool,
		signal: AbortSignal,
	): Promise<Result> {
		const current = await session.current();
		if (current?.status === "cancelled" || signal.aborted)
			return { kind: "cancelled" };
		if (current?.status === "answered")
			return finished(current, service.exercise.model);
		let declined = false;
		const access = createToolAccess({
			store,
			journal,
			settings,
			tools: () => [tool],
			async approve(request, active, target) {
				if (declined) return false;
				const decision = await approve(request, active, target);
				if (decision === false) declined = true;
				return decision;
			},
		});
		const { engine, model } = driver();
		const host = createModelHost({ ...access, engine }, model);
		const request = current
			? await session.resume(host)
			: await session.start(task, host, {
					expected: names.map((text) => ({
						name: "append",
						arguments: { text },
					})),
					model: service.exercise.model,
					connection: initial?.connection,
				});
		const result = await recordRun(
			{ ...scope, session: session.id },
			host,
			request,
			{
				notebook(results) {
					const { lines, repeats } = service.inspect();
					return {
						lines: lines.length,
						repeats,
						complete: complete(
							[...(current?.results ?? []), ...results],
							service.exercise.model,
						),
					};
				},
				signal,
				onEvent: session.observe,
			},
		);
		if (result.kind === "candidate") {
			const state = await session.current();
			if (state?.status === "answered")
				return finished(state, service.exercise.model);
		}
		if (result.kind === "cancelled") return { kind: "cancelled" };
		if (result.kind === "pending") {
			const { report, event } = result;
			if (report.status === "needs_approval") return { kind: "needs_approval" };
			if (report.status === "missing") {
				const pending = "unresolved" in report ? report.unresolved : undefined;
				if (!pending) return { kind: "lost" };
				return {
					kind: "unconfirmed",
					request: pending,
					verified: [...(current?.results ?? []), ...report.results].filter(
						(item) => item.outcome.kind === "effect",
					),
					confirm: (occurred) =>
						host.dispatcher.confirm(event, { ...pending, occurred }, signal),
				};
			}
		}
		return { kind: "failed" };
	}

	return {
		drive,
		exercise: service.exercise,
		inspect: service.inspect,
		close() {
			try {
				service.close();
			} finally {
				session.close();
			}
		},
	};
}
