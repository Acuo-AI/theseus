import {
	clientHost,
	perform,
	type ClientOptions,
	type Conversation,
} from "./client.ts";
import type { HostOptions } from "./host.js";
import type { Tool } from "./index.js";
import { messages, publicText, type Evidence } from "./output.ts";
import type { QueuedRequest } from "./queue.js";
import { observe } from "./run.ts";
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
	current(prompt: string): void;
	restore(input: string): void;
	progress(text: string): void;
	approve(
		tool: Tool | undefined,
		...args: Parameters<HostOptions["approve"]>
	): ReturnType<HostOptions["approve"]>;
};

export function foreground({
	session,
	options,
	signal,
	current,
	restore,
	progress,
	approve,
}: Options) {
	let active: ReturnType<typeof steer> | undefined;
	let loaded = false;
	const corrections: string[] = [];

	const permission: HostOptions["approve"] = async (request, access) => {
		if (
			signal.aborted ||
			access.aborted ||
			(active && !(await active.mayAsk(request)))
		)
			return;
		const tool = discover().find((tool) => tool.name === request.call.name);
		if (signal.aborted || access.aborted) return;
		return approve(tool, request, AbortSignal.any([signal, access]));
	};
	let discover: () => Tool[] = () => [];

	async function run(input?: string, queued?: QueuedRequest) {
		const host = await clientHost(options, session, permission).catch(
			(error) => {
				if (corrections.length) restore(corrections.join("\n"));
				throw error;
			},
		);
		loaded = true;
		let release = true;
		try {
			signal.throwIfAborted();
			discover = () => host.dispatcher.discover();
			const queue = session.requests;
			if (host.assignment && (input !== undefined || queue.current())) {
				active = steer({
					host,
					factory: host.assignment,
					signal,
					queue,
					current,
					progress,
				});
				const result = active.start(input, queued, session.lastTurn()?.input);
				if (corrections.length && active.correct(corrections.join("\n")))
					corrections.length = 0;
				return await result;
			}
			if (input === undefined && queue.current())
				throw new Error("Resume with the original host.");
			const evidence: Evidence = { results: [], expected: [] };
			const view = observe(evidence);
			release = false;
			const result = await perform({
				options,
				session,
				input,
				signal,
				evidence,
				prepared: host,
				queued: queued?.id,
				approve: permission,
				onDispatch: view.dispatch,
				onEvent(event) {
					view.event(event);
					if (event.kind === "progress" && !signal.aborted)
						progress(publicText(event.text));
				},
			});
			return view.finish(result, signal.aborted);
		} finally {
			if (corrections.length) restore(corrections.join("\n"));
			if (release) {
				await active?.settle();
				await host.close?.();
			}
		}
	}

	function correct(input: string) {
		if (active) return active.correct(input);
		if (!loaded) corrections.push(input);
		else return false;
		return true;
	}

	return { run, correct, editable: () => !!active || !loaded };
}

export function notice({
	outcome,
	effects,
}: {
	outcome: string;
	effects: number;
}) {
	const issue =
		outcome === "needs_approval"
			? "Approval is still needed."
			: outcome === "unresolved"
				? messages.unresolved
				: outcome === "failed"
					? messages.failed
					: "";
	if (!effects || outcome === "answered") return issue;
	const changes =
		effects === 1
			? "One change was confirmed."
			: `${effects} changes were confirmed.`;
	return [issue, changes].filter(Boolean).join(" ");
}
