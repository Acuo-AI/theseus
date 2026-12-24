import type { Compaction, ModelMessage, Tool } from "./index.js";
import type { openSession } from "./sessions.js";

type Conversation = ReturnType<typeof openSession>;

type Upcoming = {
	input: string;
	instructions?: string;
	context?: string;
	tools?: Tool[];
};

const instruction =
	"Summarize this conversation for the next turn. Preserve the target, latest instructions and corrections, source facts, decisions, denials and unfinished work. Keep references exact. Return only the summary. Do not call tools.";
const overhead = 8;
const background =
	"Earlier discussion for context only. Verify actions and permissions separately.\n";

function tokens(text: string) {
	return Math.ceil(text.length / 4) + overhead;
}

function size(messages: ModelMessage[]) {
	return messages.reduce((n, m) => n + tokens(m.content), 0);
}

function reserve(upcoming?: Upcoming) {
	if (!upcoming) return 0;
	const { input, instructions, context, tools } = upcoming;
	return (
		tokens(input) +
		(instructions ? tokens(instructions) : 0) +
		(context ? tokens(context) : 0) +
		(tools?.length ? tokens(JSON.stringify(tools)) : 0)
	);
}

async function summarize(
	messages: ModelMessage[],
	source: Compaction,
	signal: AbortSignal,
	current: () => boolean,
) {
	const available =
		source.contextTokens - source.outputTokens - tokens(instruction);
	let summary: ModelMessage | undefined;
	let index = 0;
	let offset = 0;
	while (index < messages.length) {
		signal.throwIfAborted();
		if (!current()) return;
		const batch: ModelMessage[] = summary ? [summary] : [];
		let room = available - size(batch);
		const start = index;
		const from = offset;
		while (index < messages.length && room > overhead) {
			const { role, content } = messages[index];
			let end = Math.min(content.length, offset + (room - overhead) * 4);
			if (
				end < content.length &&
				/[\uD800-\uDBFF]/.test(content.charAt(end - 1))
			)
				end--;
			const part = content.slice(offset, end);
			batch.push({ role, content: part });
			room -= tokens(part);
			if (end < content.length) {
				offset = end;
				break;
			}
			offset = 0;
			index++;
		}
		if (start === index && from === offset)
			throw new Error("No space for conversation history");
		const text = await source.summarize(
			[...batch, { role: "user", content: instruction }],
			signal,
		);
		signal.throwIfAborted();
		if (typeof text !== "string" || !text.trim())
			throw new Error("Invalid summary");
		summary = { role: "assistant", content: background + text };
	}
	return summary;
}

export async function compactConversation(
	session: Conversation,
	source: Compaction,
	signal: AbortSignal,
	upcoming?: Upcoming,
) {
	try {
		signal.throwIfAborted();
		const { messages, current, commit } = session.stageContext();
		if (!messages.length) return "empty";
		const { contextTokens, outputTokens } = source;
		const available = contextTokens - outputTokens;
		const reserved = reserve(upcoming);
		const limit = available - reserved;
		const target =
			Math.floor(
				Math.min(
					contextTokens * 0.8,
					available - Math.min(65536, Math.floor(available / 4)),
				),
			) - reserved;
		const before = size(messages);
		if (upcoming && before < target) return "unchanged";
		const latest = messages.slice(-2);
		const retain =
			messages.length > 2 && size(latest) + tokens(background) < target;
		const tail = retain ? latest : [];
		const earlier = messages.slice(0, messages.length - tail.length);
		const requests = earlier.filter((m) => m.role === "user");
		const latestRequest = retain ? undefined : requests.pop();
		const protectedSize =
			size(tail) + (latestRequest ? tokens(latestRequest.content) : 0);
		if (before <= protectedSize + tokens(background)) return "unchanged";
		const summary = await summarize(earlier, source, signal, current);
		signal.throwIfAborted();
		if (!summary || !current()) return "stale";
		const kept = [summary, ...tail];
		if (latestRequest) kept.unshift(latestRequest);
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
