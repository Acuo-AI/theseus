import {
	perform,
	type Decision,
	type ClientOptions,
	type Conversation,
} from "./client.ts";
import { appendAttachments, type Attachment } from "./attachments.ts";
import type { HostResult } from "./host.js";
import {
	publicText,
	resultFor,
	reviewTarget,
	type Evidence,
} from "./output.ts";
import type { QueuedRequest } from "./queue.js";
import { observe } from "./run.ts";
import type { ApprovalLabel } from "./sessions.js";
import { steer } from "./steering.ts";

export const queueAction = {
	name: "/queue",
	key: "Ctrl+Q",
	help: "Queue this message as a separate request.",
};

type Options = {
	session: Conversation;
	options: ClientOptions;
	signal: AbortSignal;
	pendingMaintenance?: Promise<unknown>[];
	replacePrompt: boolean;
	context?: string;
	attachments?: readonly Attachment[];
	finished(evidence: Evidence): void;
	current(prompt: string): void;
	answered(): void;
	restore(input: string): void;
	progress(text: string): void;
	onCompaction?(message: string): void;
	approve(
		label: ApprovalLabel,
		signal: AbortSignal,
	): Promise<boolean | undefined>;
};

export function foreground({
	session,
	options,
	signal,
	pendingMaintenance,
	replacePrompt,
	context,
	attachments,
	finished,
	current,
	answered,
	restore,
	progress,
	onCompaction,
	approve,
}: Options) {
	const evidence: Evidence = { results: [], expected: [] };
	const view = observe(evidence);
	let active: ReturnType<typeof steer> | undefined;
	let loaded = false;
	let awaitingDelivery = false;
	function deliver() {
		answered();
		awaitingDelivery = false;
	}
	const corrections: string[] = [];
	const additions: Attachment[] = [];
	let attached: string | undefined;

	const permission: Decision = async (request, access, target) => {
		if (
			signal.aborted ||
			access.aborted ||
			(active && !(await active.mayAsk(request)))
		)
			return;
		const label = active ? active.approval(request) : view.approval(request);
		if (!label || signal.aborted || access.aborted) return;
		const tool = options.host
			? active
				? active.tool(request.call.name)
				: evidence.tools?.find(({ name }) => name === request.call.name)
			: undefined;
		const review =
			target === undefined ? label : reviewTarget(target, request.call, tool);
		if (review) return approve(review, AbortSignal.any([signal, access]));
	};

	async function run(input?: string, queued?: QueuedRequest) {
		let completed: HostResult | undefined;
		let summary: ReturnType<typeof view.finish> | undefined;
		try {
			completed = await perform({
				options,
				session,
				input,
				signal,
				pendingMaintenance,
				evidence,
				context,
				attachments,
				onOutput({ text }) {
					if (!signal.aborted) progress(text);
				},
				replacePrompt,
				queued: queued?.id,
				approve: permission,
				onDispatch: view.dispatch,
				onAnswer: deliver,
				onCompaction,
				onEvent(event) {
					loaded = true;
					if (event.kind === "candidate")
						awaitingDelivery =
							resultFor(evidence, event.text).outcome === "answered";
					view.event(event);
					if (event.kind === "progress" && !signal.aborted)
						progress(publicText(event.text));
				},
				async runAssignment(binding) {
					loaded = true;
					const job = steer({
						host: binding.host,
						factory: binding.factory,
						session,
						binding,
						queue: session.requests,
						signal,
						pendingMaintenance,
						saved() {
							awaitingDelivery = true;
						},
						answered: deliver,
						current,
						progress,
					});
					active = job;
					const result = job.start(input, queued, session.lastTurn()?.input);
					if (
						corrections.length &&
						job.correct(corrections.join("\n"), attached, additions)
					)
						corrections.length = 0;
					const response = await result;
					summary = response;
					return response.completed;
				},
			});
		} finally {
			if (corrections.length) restore(corrections.join("\n"));
			if (!active) summary = view.finish(completed, signal.aborted, session);
			finished(active?.evidence() ?? evidence);
		}
		return { outcome: summary?.outcome, completed };
	}

	function correct(
		input: string,
		context?: string,
		files: readonly Attachment[] = [],
	) {
		if (active) return active.correct(input, context, files);
		if (loaded) return false;
		if (context) attached = appendAttachments(attached, context);
		additions.push(...files);
		corrections.push(input);
		return true;
	}

	return {
		run,
		correct,
		editable: () => !!active || !loaded,
		awaitingDelivery: () => awaitingDelivery,
	};
}
