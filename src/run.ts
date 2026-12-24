import { addAbortSignal } from "node:stream";
import { text } from "node:stream/consumers";
import { isDeepStrictEqual } from "node:util";
import {
	exitStatus,
	inputFor,
	parseRun,
	publicText,
	resultFor,
	type Evidence,
	type Outcome,
	type Format,
} from "./output.ts";
import type { Event, ToolCall } from "./index.js";
import type { HostResult } from "./host.js";

function observe(evidence: Evidence, format: Format) {
	let batch: { runId: string; calls: ToolCall[] } | undefined;
	const emit = (item: object) => {
		if (format === "jsonl") console.log(JSON.stringify(item));
	};
	function accept(results: Evidence["results"], partial = false) {
		for (const [index, result] of results.entries()) {
			if (
				!batch ||
				result.runId !== batch.runId ||
				!isDeepStrictEqual(result.call, batch.calls[index])
			)
				throw new Error("Unexpected result.");
			if (partial) evidence.results.push(result);
			emit({ type: "verified", outcome: result.outcome.kind });
		}
		batch = undefined;
	}
	return {
		event(event: Event) {
			switch (event.kind) {
				case "started":
					emit({ type: "started" });
					break;
				case "calls":
					batch = { runId: event.runId, calls: event.calls };
					emit({ type: "requested", count: event.calls.length });
					break;
				case "accepted":
					accept(event.results);
					break;
				case "progress": {
					const message = publicText(event.text);
					if (!message) break;
					if (format === "text") console.error(message);
					emit({ type: "progress", message });
					break;
				}
			}
		},
		finish(result: HostResult) {
			const report = result.report;
			if (
				report &&
				"assisted" in report &&
				(report.status !== "unexpected" ||
					report.failures.some(
						(failure) =>
							failure.index === report.results.length &&
							failure.reason === "unexpected",
					)) &&
				report.results.length
			)
				accept(report.results, true);
			if (result.kind === "candidate") return resultFor(evidence, result.text);
			if (result.kind === "cancelled" || report?.status === "cancelled")
				return resultFor(evidence, undefined, "cancelled");
			if (report?.status === "needs_approval")
				return resultFor(evidence, undefined, "needs_approval");
			if (report?.status === "error" || report?.status === "invalid")
				return resultFor(evidence, undefined, "failed");
			return resultFor(evidence, undefined, "unresolved");
		},
	};
}

export async function run(args: string[]) {
	const { format, options } = parseRun(args);
	const evidence: Evidence = { results: [], expected: [] };
	const finish = (result: ReturnType<typeof resultFor>) => {
		if (format === "text") {
			if (result.outcome === "answered") console.log(result.answer);
			else console.error(result.message);
		} else console.log(JSON.stringify(result));
		return exitStatus[result.outcome];
	};
	const fail = (status: Exclude<Outcome, "answered">, message?: string) =>
		finish(resultFor(evidence, undefined, status, message));
	if (!options) return fail("invalid");
	const controller = new AbortController();
	const { signal } = controller;
	const stop = () => controller.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		const pipe = process.stdin.isTTY
			? ""
			: await text(addAbortSignal(signal, process.stdin));
		const request = inputFor(options.prompt, pipe);
		if (!request) return fail("invalid");
		signal.throwIfAborted();
		const { openConversation, perform, SetupError } = await import(
			"./client.ts"
		);
		const view = observe(evidence, format);
		let completed: ReturnType<typeof view.finish> | undefined;
		try {
			const session = openConversation(options);
			try {
				await perform({
					options,
					session,
					signal,
					input: request.input,
					context: request.context,
					approve: () => undefined,
					evidence,
					onFinish(result) {
						completed = view.finish(result);
					},
					onEvent: view.event,
				});
			} finally {
				session.close();
			}
			if (!completed) return fail("failed");
			return finish(completed);
		} catch (error) {
			if (signal.aborted) return fail("cancelled");
			if (completed && completed.outcome !== "answered")
				return finish(completed);
			if (error instanceof SetupError)
				return fail("configuration", error.message);
			return fail("failed");
		}
	} catch {
		return fail(signal.aborted ? "cancelled" : "failed");
	} finally {
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
	}
}
