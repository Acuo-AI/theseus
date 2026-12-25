import { recordSummary } from "./inspection-store.ts";
import {
	background,
	planHistory,
	pressure,
	size,
	structure,
	tokens,
} from "./budget.ts";
import type { Compaction, Tool } from "./index.js";
import type { openSession } from "./sessions.js";

type Conversation = ReturnType<typeof openSession>;

type Upcoming = {
	input: string;
	instructions?: string;
	context?: string;
	tools?: Tool[];
};

function reserve(upcoming?: Upcoming) {
	if (!upcoming) return 0;
	const { input, instructions, context, tools } = upcoming;
	return (
		tokens(input) +
		(instructions ? tokens(instructions) : 0) +
		(context ? tokens(context) : 0) +
		(tools?.length ? structure(tools) : 0)
	);
}

export async function compactConversation(
	session: Conversation,
	source: Compaction,
	signal: AbortSignal,
	upcoming?: Upcoming | number,
	historyTokens?: number,
	evidence?: readonly number[],
) {
	try {
		signal.throwIfAborted();
		const { messages, current, commit, summarized } = session.stageContext();
		if (!messages.length) return "empty";
		const { contextTokens, outputTokens } = source;
		const available = contextTokens - outputTokens;
		const limit =
			typeof upcoming === "number" ? upcoming : available - reserve(upcoming);
		const reserved = available - limit;
		const target = pressure(contextTokens, outputTokens) - reserved;
		const before = historyTokens ?? size(messages);
		if (
			limit <= tokens(background) ||
			(upcoming !== undefined &&
				(before < target || (summarized && before <= limit)))
		)
			return "unchanged";
		const { protectedSize, compact } = planHistory(
			messages,
			Math.min(limit, before - 1),
			source,
			evidence,
		);
		if (before <= limit && before <= protectedSize + tokens(background))
			return "unchanged";
		const kept = await compact(signal, current);
		signal.throwIfAborted();
		if (!current()) return "stale";
		if (!kept) return "failed";
		return commit(kept) ? "compacted" : "stale";
	} catch {
		return signal.aborted ? "cancelled" : "failed";
	}
}

export const compactionMessages = {
	empty: "Nothing to compact yet.",
	unchanged: "There's no earlier context to shorten.",
	compacted:
		"Earlier messages summarized. The full conversation is still available.",
	cancelled: "Compaction stopped. You can keep chatting.",
	stale:
		"The conversation changed. Try /compact again to include the latest messages.",
	failed:
		"Couldn't compact the conversation. Keep chatting or try /compact again.",
};

type SummaryHost = {
	harness: { compaction?: Compaction };
	close?(): void | Promise<void>;
};

type Shell = {
	options?: { project?: string };
	session?: Conversation;
	show(message: string): void;
};

export function compactAction<T extends Shell>(
	open: (
		shell: T,
		session: Conversation,
		signal: AbortSignal,
	) => Promise<SummaryHost>,
) {
	return {
		name: "/compact",
		help: "Summarize earlier messages and keep the full transcript.",
		async run(shell: T, argument: string, signal: AbortSignal) {
			if (argument) return shell.show("Use /compact on its own.");
			const session = shell.session;
			if (!session?.lastTurn()) return shell.show(compactionMessages.empty);
			let host: SummaryHost | undefined;
			let notice: string;
			try {
				signal.throwIfAborted();
				host = await open(shell, session, signal);
				signal.throwIfAborted();
				if (shell.session !== session) return;
				const source = host.harness.compaction;
				notice = source
					? compactionMessages[
							await recordSummary(
								{
									project: shell.options?.project,
									session: session.id,
									previousTurns: session.turnCount(),
								},
								signal,
								() => compactConversation(session, source, signal),
							)
						]
					: "Summaries aren't available with this setup. Your conversation is unchanged.";
			} catch {
				notice = signal.aborted
					? compactionMessages.cancelled
					: compactionMessages.failed;
			} finally {
				await host?.close?.();
			}
			if (shell.session === session) shell.show(notice);
		},
	};
}
