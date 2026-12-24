import { realpathSync } from "node:fs";
import {
	loadHost,
	runHost,
	type Host,
	type HostOptions,
	type RunOptions,
} from "./host.ts";
import {
	connections,
	createModelHost,
	modelDriver,
	type ModelOptions,
	type Selection,
} from "./connections.ts";
import { connection, ConnectionError, type Usage } from "./provider.ts";
import { resultFor, type Evidence } from "./output.ts";
import { openSession, type SessionOptions } from "./sessions.ts";

export class SetupError extends Error {}
export { ConnectionError };
export type ClientOptions = ModelOptions & { project?: string };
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
	onUsage?: (usage: Usage) => void,
	bind?: (selected: Selection) => void,
): Promise<Host> {
	const profiles = connections();
	const history = session.history();
	const { store, journal } = session;
	let problem: ConnectionError | undefined;
	function connectModel() {
		try {
			const selected = options.selection ?? {
				connection: profiles.resolve(options.model),
			};
			const driver = modelDriver(selected, { history, context, onUsage });
			bind?.(selected);
			return { ...driver, store, journal };
		} catch (error) {
			if (error instanceof ConnectionError) problem = error;
			throw error;
		}
	}
	if (!options.host) {
		const { model, engine } = connectModel();
		return createModelHost(
			{
				store,
				journal,
				engine,
				handlers: () => [],
				read: () => undefined,
				verifyResult: () => false,
			},
			model,
		);
	}
	let host: Host;
	try {
		host = await loadHost(options.host, {
			sessionId: session.id,
			history,
			approve,
			context,
			modelName: options.model,
			connectModel: options.model ? connectModel : undefined,
			listModels: () => profiles.list().map((c) => c.name),
		});
	} catch {
		if (problem) throw problem;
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

export async function hostModels(
	shell: { options: ClientOptions; session?: Conversation },
	signal: AbortSignal,
	name?: string,
) {
	if (!shell.options.host || !shell.session) return [];
	signal.throwIfAborted();
	const host = await clientHost(
		{ ...shell.options, model: name },
		shell.session,
		() => undefined,
	);
	try {
		signal.throwIfAborted();
		return host.listModels?.() ?? (host.modelName ? [host.modelName] : []);
	} finally {
		await host.close?.();
	}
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
	onUsage,
	evidence = { results: [], expected: [] },
}: RunOptions & {
	options: ClientOptions;
	session: Conversation;
	evidence?: Evidence;
	onUsage?: (usage: Usage) => void;
	input?: string;
	context?: string;
	approve: HostOptions["approve"];
}) {
	signal?.throwIfAborted();
	const saved = input === undefined ? session.pendingSettings() : undefined;
	const selected = saved
		? {
				...options,
				model: saved.model,
				selection:
					saved.connection === undefined
						? undefined
						: { connection: connection(saved.connection) },
			}
		: options;
	if (input === undefined && !selected.host && !selected.selection)
		throw new SetupError(
			"Restore the original model settings before continuing.",
		);
	let active: Selection | undefined;
	const host = await clientHost(
		selected,
		session,
		approve,
		saved?.context ?? context,
		onUsage,
		(selection) => {
			active = selection;
		},
	);
	function checked(text: string, results = evidence.results) {
		const answer = resultFor({ results, expected: evidence.expected }, text);
		return answer.outcome === "answered" ? answer.answer : answer.message;
	}
	let delegated = false;
	try {
		signal?.throwIfAborted();
		const prompt = input ?? session.lastTurn()?.input;
		evidence.expected = structuredClone(
			saved?.expected ??
				(prompt === undefined ? [] : (host.expectedEffects?.(prompt) ?? [])),
		);
		const request =
			input === undefined
				? await session.resume(host, checked)
				: await session.start(
						input,
						host,
						{
							expected: evidence.expected,
							model: host.modelName ?? active?.connection.name,
							connection: active?.connection,
							context,
						},
						checked,
					);
		if (request.kind === "resume") {
			const state = await session.current(host);
			if (state) {
				evidence.tools = immutable(structuredClone(state.tools));
				evidence.results.push(...structuredClone(state.results));
			}
		}
		const observed = observedHost(host, evidence);
		delegated = true;
		const result = await runHost(observed, request, {
			signal,
			onDispatch,
			async onEvent(event) {
				if (event.kind === "candidate") event.text = checked(event.text);
				if (
					event.kind === "progress" &&
					resultFor(evidence, "").outcome !== "answered"
				)
					return;
				session.observe(event);
				if (event.kind === "accepted") {
					const results = structuredClone(event.results);
					await onEvent?.(event);
					evidence.results.push(...results);
				} else await onEvent?.(event);
			},
		});
		return result.kind === "candidate"
			? { ...result, text: checked(result.text) }
			: result;
	} finally {
		if (!delegated) await host.close?.();
	}
}
