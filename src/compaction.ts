import { background, planHistory, size, structure, tokens } from "./budget.ts";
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
) {
	try {
		signal.throwIfAborted();
		const { messages, current, commit } = session.stageContext();
		if (!messages.length) return "empty";
		const { contextTokens, outputTokens } = source;
		const available = contextTokens - outputTokens;
		const limit =
			typeof upcoming === "number" ? upcoming : available - reserve(upcoming);
		const reserved = available - limit;
		const target =
			Math.floor(
				Math.min(
					contextTokens * 0.8,
					available - Math.min(65536, Math.floor(available / 4)),
				),
			) - reserved;
		const before = size(messages);
		if (
			limit <= tokens(background) ||
			(upcoming !== undefined && before < target)
		)
			return "unchanged";
		const { protectedSize, compact } = planHistory(messages, limit, source);
		if (before <= limit && before <= protectedSize + tokens(background))
			return "unchanged";
		const result = await compact(signal, current);
		signal.throwIfAborted();
		if (!current()) return "stale";
		if (!result) return "failed";
		const { kept, requests, retain } = result;
		const latestRequest = retain ? undefined : requests.pop();
		if (latestRequest) {
			if (size(kept) + tokens(latestRequest.content) <= limit)
				kept.unshift(latestRequest);
			else requests.length = 0;
		}
		const opening = requests[0];
		const first =
			opening && size(kept) + tokens(opening.content) <= limit
				? opening
				: undefined;
		let room = target - size(kept) - (first ? tokens(first.content) : 0);
		for (let i = requests.length - 1; i > 0; i--) {
			room -= tokens(requests[i].content);
			if (room < 0) break;
			kept.unshift(requests[i]);
		}
		if (first) kept.unshift(first);
		if (size(kept) >= before || size(kept) > limit) return "failed";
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
							await compactConversation(session, source, signal)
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
