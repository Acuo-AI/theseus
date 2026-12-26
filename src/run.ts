import { addAbortSignal } from "node:stream";
import { buffer } from "node:stream/consumers";
import { attachmentContext, selectAttachment } from "./attachments.ts";
import { FileError, textContent } from "./file-paths.ts";
import { isDeepStrictEqual } from "node:util";
import { quote } from "./process-command.ts";
import type { ProcessOutput } from "./process-child.js";
import {
	approvalLabel,
	commandReports,
	unconfirmedText,
	messages,
	exitStatus,
	inputFor,
	parseRun,
	publicText,
	resultFor,
	type Evidence,
	type Outcome,
	type Format,
} from "./output.ts";
import type { Event, Tool, ToolCall } from "./index.js";
import type { Conversation } from "./client.js";
import type { HostResult } from "./host.js";
import type { DispatchReport, RecoveryReport, ToolRequest } from "./tools.js";

function recovered(report: DispatchReport): report is RecoveryReport {
	return (
		"assisted" in report &&
		typeof report.assisted === "boolean" &&
		"failures" in report &&
		Array.isArray(report.failures)
	);
}

export function observe(evidence: Evidence, format?: Format) {
	let pending: HostResult["report"];
	let runId: string | undefined;
	let revision = 0;
	let resumed = false;
	let tools: Tool[] | undefined;
	const labelFor = (call: ToolCall) =>
		approvalLabel(
			(tools ?? evidence.tools)?.find((tool) => tool.name === call.name),
			call,
			evidence.inspect,
		);
	let sawCandidate = false;
	let settled = false;
	let batch: { runId: string; calls: ToolCall[] } | undefined;
	const emit = (item: object) => {
		if (format === "jsonl") console.log(quote(item));
	};
	function progress(message: string) {
		if (!message) return;
		if (format === "text") console.error(message);
		emit({ type: "progress", message });
	}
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
		output({ text }: ProcessOutput) {
			if (!settled && !sawCandidate) progress(text);
		},
		approval(request: ToolRequest) {
			if (
				request.runId !== runId ||
				batch?.runId !== request.runId ||
				!batch.calls.some((call) => isDeepStrictEqual(call, request.call))
			)
				return;
			return labelFor(request.call);
		},
		dispatch(report: NonNullable<HostResult["report"]>) {
			if (!settled && !sawCandidate) pending = report;
		},
		event(event: Event) {
			if (settled || sawCandidate) return;
			runId ??= event.runId;
			if (event.runId !== runId || event.revision < revision) return;
			revision = event.revision;
			if (event.kind === "calls" || event.kind === "resumed")
				tools ??= evidence.tools ?? [];
			switch (event.kind) {
				case "started":
					emit({ type: "started" });
					break;
				case "resumed":
					resumed = true;
					batch = { runId: event.runId, calls: event.pending };
					break;
				case "calls":
					batch = { runId: event.runId, calls: event.calls };
					emit({ type: "requested", count: event.calls.length });
					break;
				case "candidate":
					sawCandidate = true;
					break;
				case "accepted":
					pending = undefined;
					accept(event.results);
					break;
				case "progress":
					progress(publicText(event.text));
					break;
			}
		},
		finish(
			result?: HostResult,
			aborted = false,
			session?: Conversation,
			previous: Evidence["results"] = [],
		) {
			settled = true;
			const report = result?.report ?? pending;
			const approval =
				!aborted &&
				result?.kind === "pending" &&
				report?.status === "needs_approval" &&
				batch?.runId === runId
					? batch?.calls[report.results.length]
					: undefined;
			if (
				report &&
				recovered(report) &&
				(report.status !== "unexpected" ||
					report.failures.some(
						(failure) =>
							failure.index === report.results.length &&
							failure.reason === "unexpected",
					)) &&
				report.results.length
			)
				accept(report.results, true);
			const unconfirmed = [];
			if (
				report &&
				!recovered(report) &&
				batch &&
				Array.isArray(report.results)
			) {
				for (const [i, item] of report.results.entries()) {
					const call = batch.calls[i];
					if (
						!call ||
						item?.runId !== batch.runId ||
						!isDeepStrictEqual(item.call, call)
					)
						break;
					if (item.outcome?.kind === "effect") {
						const label = labelFor(call);
						if (label) unconfirmed.push(label);
					}
				}
			}
			if (session && runId) {
				const changes = [
					...previous.filter((item) => item.runId !== runId),
					...evidence.results.filter((item) => item.runId === runId),
				]
					.filter((item) => item.outcome.kind === "effect")
					.map(({ call }) => labelFor(call) ?? null);
				if (
					approval ||
					resumed ||
					changes.length ||
					unconfirmed.length ||
					result?.kind === "suspended"
				)
					session.recordActivity(runId, revision, {
						approval: approval
							? (labelFor(approval) ?? { description: "", details: [] })
							: undefined,
						changes,
						unconfirmed,
					});
			}
			const warning = unconfirmedText(unconfirmed);
			const stop = (status: Exclude<Outcome, "answered">) =>
				resultFor(
					evidence,
					undefined,
					status,
					warning ? [messages[status], warning].join(" ") : undefined,
				);
			if (result?.kind === "candidate") return resultFor(evidence, result.text);
			if (
				aborted ||
				result?.kind === "cancelled" ||
				report?.status === "cancelled"
			)
				return stop("cancelled");
			if (report?.status === "needs_approval") return stop("needs_approval");
			if (report?.status === "error" || report?.status === "invalid")
				return stop("failed");
			if (result || (report && report.status !== "complete"))
				return stop("unresolved");
			if (sawCandidate) return resultFor(evidence);
			return stop("failed");
		},
	};
}

export async function run(args: string[]) {
	const { format, options } = parseRun(args);
	const evidence: Evidence = { results: [], expected: [] };
	let delivered: number | undefined;
	const finish = (result: ReturnType<typeof resultFor>) => {
		if (delivered !== undefined) return delivered;
		if (format === "text") {
			if (result.outcome === "answered") console.log(result.answer);
			else console.error(result.message);
		} else {
			const commands = commandReports(evidence);
			console.log(quote(commands.length ? { ...result, commands } : result));
		}
		return exitStatus[result.outcome];
	};
	const fail = (status: Exclude<Outcome, "answered">, message?: string) =>
		finish(resultFor(evidence, undefined, status, message));
	if (!options) return fail("invalid");
	const controller = new AbortController();
	const pendingMaintenance: Promise<unknown>[] = [];
	const { signal } = controller;
	const stop = () => controller.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		const pipe = process.stdin.isTTY
			? ""
			: textContent(await buffer(addAbortSignal(signal, process.stdin))).text;
		const request = inputFor(options.prompt, pipe);
		if (!request) return fail("invalid");
		signal.throwIfAborted();
		const attachments =
			options.attach?.map((path) => selectAttachment(options, path)) ?? [];
		const context = attachmentContext(attachments, request.context, signal);
		const { openConversation, perform, SetupError, ConnectionError } =
			await import("./client.ts");
		const view = observe(evidence, format);
		let session: Conversation | undefined;
		let completed: HostResult | undefined;
		try {
			try {
				session = openConversation(options);
				completed = await perform({
					options,
					pendingMaintenance,
					session,
					signal,
					input: request.input,
					context,
					attachments,
					approve: () => undefined,
					evidence,
					onDispatch: view.dispatch,
					onOutput: view.output,
					onEvent: view.event,
					onAnswer(answer) {
						delivered = finish(view.finish(answer, signal.aborted, session));
					},
				});
			} catch (error) {
				if (!signal.aborted && error instanceof ConnectionError) {
					view.finish(completed, signal.aborted, session);
					return fail(
						["setup", "missing", "credentials", "model", "storage"].includes(
							error.code,
						)
							? "configuration"
							: "failed",
						error.message,
					);
				}
				if (!signal.aborted && error instanceof SetupError)
					return fail("configuration", error.message);
			}
			return (
				delivered ?? finish(view.finish(completed, signal.aborted, session))
			);
		} finally {
			session?.close();
		}
	} catch (error) {
		if (!signal.aborted && error instanceof FileError)
			return fail("failed", error.message);
		return fail(signal.aborted ? "cancelled" : "failed");
	} finally {
		const release = () => {
			process.removeListener("SIGINT", stop);
			process.removeListener("SIGTERM", stop);
		};
		if (pendingMaintenance.length)
			void Promise.allSettled(pendingMaintenance).then(release);
		else release();
	}
}
