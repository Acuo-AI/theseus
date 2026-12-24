import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createModelHost, modelDriver } from "./connections.ts";
import { runHost } from "./host.ts";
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
					const added = isDeepStrictEqual(outcome.value, {
						confirmedBy: "user",
						occurred: true,
					});
					return `You confirmed ${name} ${added ? "was" : "wasn't"} added.`;
				}
				return `I didn't add ${name}.`;
			})
			.join(" ");
	}
	yield { kind: "candidate", text };
};

type Result =
	| { kind: "answered" | "denied" | "incomplete"; answer: string }
	| { kind: "lost" | "cancelled" | "failed" | "needs_approval" }
	| {
			kind: "unconfirmed";
			request: ToolRequest;
			verified: ToolResult[];
			confirm(occurred: boolean): Promise<boolean>;
	  };

function finished(state: RunState): Result {
	const { results } = state;
	const answer = state.candidate ?? "";
	if (results.some((r) => r.outcome.kind === "denied"))
		return { kind: "denied", answer };
	const complete =
		results.length === names.length &&
		results.every(
			({ call, outcome }, i) =>
				call.arguments.text === names[i] &&
				(outcome.kind === "effect" || outcome.kind === "value"),
		);
	return { kind: complete ? "answered" : "incomplete", answer };
}

export function openNotebook(directory: string, initial?: Exercise) {
	const scope = { directory, project: directory };
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const id = initial ? undefined : listSessions(scope)[0]?.id;
	if (!initial && !id) return;
	const session = openSession({ ...scope, id });
	let service: ReturnType<typeof openNotebookService>;
	try {
		service = openNotebookService(
			join(directory, `${session.id}.sqlite`),
			initial,
		);
	} catch (error) {
		session.close();
		throw error;
	}
	const { store, journal } = session;
	const settings = createToolSettings(scope);
	const { connection } = service.exercise;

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
		if (current?.status === "answered") return finished(current);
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
		const { engine, model } = connection
			? modelDriver({ connection })
			: { model: script, engine: undefined };
		const host = createModelHost({ ...access, engine }, model);
		const request = current
			? await session.resume(host)
			: await session.start(task, host);
		const result = await runHost(host, request, {
			signal,
			onEvent: session.observe,
		});
		if (result.kind === "candidate") {
			const state = await session.current();
			if (state?.status === "answered") return finished(state);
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
