import { realpathSync } from "node:fs";
import {
	loadHost,
	runHost,
	type Host,
	type HostOptions,
	type RunOptions,
} from "./host.ts";
import { resultFor, type Evidence } from "./output.ts";
import { openSession, type SessionOptions } from "./sessions.ts";

export class SetupError extends Error {}
export type ClientOptions = { host?: string; model?: string; project?: string };
export type Conversation = ReturnType<typeof openSession>;

export function scope(options: ClientOptions) {
	try {
		return {
			project: options.project,
			host: options.host ? realpathSync(options.host) : undefined,
		};
	} catch {
		throw new SetupError("Check the host path and its permissions.");
	}
}

export function openConversation(
	options: ClientOptions,
	session?: Pick<SessionOptions, "id" | "title">,
) {
	return openSession({ ...scope(options), ...session });
}

export async function clientHost(
	options: ClientOptions,
	session: Conversation,
	approve: HostOptions["approve"],
	context?: string,
) {
	if (!options.host)
		throw new SetupError(
			"Select a model connection or supply --host with a host module.",
		);
	let host: Host;
	try {
		host = await loadHost(options.host, {
			sessionId: session.id,
			history: session.history(),
			approve,
			context,
			modelName: options.model,
		});
	} catch {
		throw new SetupError(
			"Check the host module, its imports and its createHost export.",
		);
	}
	if (options.model && host.modelName !== options.model) {
		await host.close?.();
		throw new SetupError("Choose a model supported by this host.");
	}
	return host;
}

function immutable<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) immutable(child);
	}
	return value;
}

function observedHost(host: Host, evidence: Evidence): Host {
	const { harness, dispatcher } = host;
	return {
		harness,
		dispatcher: {
			discover() {
				evidence.tools = immutable(structuredClone(dispatcher.discover()));
				return evidence.tools;
			},
			dispatch: (event, signal) => dispatcher.dispatch(event, signal),
		},
		close: () => host.close?.(),
	};
}

export async function perform({
	session,
	options,
	input,
	context,
	approve,
	signal,
	onEvent,
	onDispatch,
	evidence = { results: [], expected: [] },
}: RunOptions & {
	options: ClientOptions;
	session: Conversation;
	evidence?: Evidence;
	input?: string;
	context?: string;
	approve: HostOptions["approve"];
}) {
	signal?.throwIfAborted();
	const host = await clientHost(options, session, approve, context);
	let delegated = false;
	try {
		signal?.throwIfAborted();
		const prompt = input ?? session.lastTurn()?.input;
		evidence.expected = structuredClone(
			prompt === undefined ? [] : (host.expectedEffects?.(prompt) ?? []),
		);
		const request =
			input === undefined
				? await session.resume(host)
				: await session.start(input, host);
		if (request.kind === "resume") {
			const state = await session.current(host);
			if (state) {
				evidence.tools = immutable(structuredClone(state.tools));
				evidence.results.push(...structuredClone(state.results));
			}
		}
		const observed = observedHost(host, evidence);
		delegated = true;
		return await runHost(observed, request, {
			signal,
			onDispatch,
			async onEvent(event) {
				if (event.kind === "candidate") {
					const answer = resultFor(evidence, event.text);
					event.text =
						answer.outcome === "answered" ? answer.answer : answer.message;
				}
				session.observe(event);
				if (event.kind === "accepted") {
					const results = structuredClone(event.results);
					await onEvent?.(event);
					evidence.results.push(...results);
				} else await onEvent?.(event);
			},
		});
	} finally {
		if (!delegated) await host.close?.();
	}
}
