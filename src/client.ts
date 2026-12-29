import {
	recordRun,
	type InspectionOwner,
	savePreparation,
} from "./inspection-store.ts";
import {
	Inspection,
	measuredConnection,
	measuredModel,
	reportUsage,
} from "./inspection.ts";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { compactConversation, compactionMessages } from "./compaction.ts";
import { visibleMessages } from "./engine-history.ts";
import type { ContextSelection } from "./preferences.js";
import {
	loadHost,
	type Host,
	type RunOptions,
	type HostResult,
} from "./host.ts";
import {
	connections,
	createModelHost,
	modelDriver,
	type ModelOptions,
	type Selection,
} from "./connections.ts";
import {
	connection,
	ConnectionError,
	protect,
	type Usage,
} from "./provider.ts";
import { publicText, resultFor, toolTitle, type Evidence } from "./output.ts";
import { appendAttachments, type Attachment } from "./attachments.ts";
import { fileActivity, fileTools, projectRead } from "./files.ts";
import { fileSpace, inside } from "./file-paths.ts";
import { fileEvidenceModel, retainHistory } from "./file-evidence.ts";
import { mcpReceipts, mcpTools, type McpPolicy } from "./mcp-tools.ts";
import { McpError } from "./mcp-settings.ts";
import { fileReview } from "./file-claims.ts";
import { configuredSearch, standaloneWeb, webSettings } from "./web.ts";
import { webEngine, webModel, withoutPageLinks } from "./web-sources.ts";
import {
	localCommands,
	serverKeys,
	type CommandClient,
} from "./command-client.ts";
import {
	openSession,
	type SessionOptions,
	type RequestSettings,
} from "./sessions.ts";
import { createToolSettings, type ToolSettings } from "./tool-settings.ts";
import {
	createToolAccess,
	createToolPolicy,
	type ApproveTool,
	type ManagedTool,
	type ToolChoice,
} from "./permissions.ts";
import type { Compaction, Model, Tool } from "./index.js";
import type { PendingEvent, ToolRequest } from "./tools.js";

export class SetupError extends Error {}
export { ConnectionError };
export type Decision = (
	request: ToolRequest,
	signal: AbortSignal,
	target?: string,
) => ReturnType<ApproveTool>;
type ToolContext = {
	project?: string;
	settings: ToolSettings;
	approve: ApproveTool;
};
export type ClientOptions = ModelOptions & {
	project?: string;
	unattended?: boolean;
	tools?(context: ToolContext): readonly ManagedTool[];
};
export type Conversation = ReturnType<typeof openSession>;
type Preflight = ReturnType<typeof modelDriver>["preflight"];

function requestOptions(options: ClientOptions, saved?: RequestSettings) {
	if (!saved) return options;
	return {
		...options,
		model: saved.model,
		selection:
			saved.connection === undefined
				? undefined
				: connections().restore(
						connection(saved.connection),
						saved.deferred,
						options,
					),
	};
}

export function summaryHost(
	shell: { options: ClientOptions },
	session: Conversation,
) {
	return clientHost(
		requestOptions(shell.options, session.pendingSettings()),
		session,
		() => undefined,
	);
}

function reportCompaction(
	result: Awaited<ReturnType<typeof compactConversation>>,
	report?: (message: string) => void,
) {
	if (result === "compacted" || result === "failed")
		report?.(compactionMessages[result]);
}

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

function projectFiles(project: string | undefined, session: Conversation) {
	return {
		project,
		previousRuns(runId: string) {
			const state = session.requests.current();
			if (!state) return [];
			const runs = [...state.previous, state.current].map((run) => run.runId);
			const index = runs.indexOf(runId);
			return index > 0 ? runs.slice(0, index).reverse() : [];
		},
	};
}

function standaloneTools(
	options: ClientOptions,
	session: Conversation,
	approve: Decision,
	command = localCommands(scope(options), new Set()),
) {
	const owner = scope(options);
	const workspace =
		options.unattended && !options.tools ? fileSpace(owner) : undefined;
	const search = options.tools ? undefined : configuredSearch();
	const choices = createToolSettings({
		...owner,
		askInitially: options.tools
			? undefined
			: (name) => (!workspace && projectRead(name)) || name === "read_page",
	});
	const settings = webSettings(choices, owner, search);
	const tools = options.tools?.({
		project: options.project,
		settings,
		approve,
	}) ?? [
		...fileTools({
			...projectFiles(options.project, session),
			settings,
			access: (operation) =>
				workspace || projectRead(operation) ? "allowed" : "ask",
		}),
		command({
			access: (invocation) =>
				workspace &&
				invocation &&
				inside(workspace.root, invocation.cwd) &&
				workspace.currentProject()
					? "allowed"
					: "ask",
		}),
		...standaloneWeb(settings, owner, search),
		...mcpTools(owner),
	];
	return createToolAccess({
		store: session.store,
		journal: session.journal,
		tools: () => tools,
		archived: options.tools
			? undefined
			: (request) => mcpReceipts(owner, request),
		settings,
		approve,
	});
}

const mcpPolicies = new WeakMap<Host, McpPolicy>();

export async function mcpAuthority(
	{ options, session }: { options: ClientOptions; session?: Conversation },
	signal: AbortSignal,
) {
	if (!options.host) return;
	if (!session) throw new McpError("Open a conversation to test this tool.");
	signal.throwIfAborted();
	const host = await clientHost(options, session, () => undefined);
	const policy = mcpPolicies.get(host);
	if (!policy || signal.aborted) {
		await host.close?.();
		signal.throwIfAborted();
		throw new McpError("The selected host hasn't enabled MCP tools.");
	}
	return { ...policy, close: () => host.close?.() };
}

export async function clientHost(
	options: ClientOptions,
	session: Conversation,
	decide: Decision,
	context?: string,
	onUsage?: (usage: Usage) => void,
	bind?: (
		selected: Selection,
		inspect: (value: unknown) => void,
		prepare: Preflight,
		attach: (context: string) => void,
	) => void,
	commands?: CommandClient,
	onCompaction?: (message: string) => void,
): Promise<Host> {
	const profiles = connections();
	const { store, journal } = session;
	const approve: Decision = (request, signal, target) => {
		if (target !== undefined) {
			try {
				toolGuard(options).inspect(target);
			} catch {
				return;
			}
		}
		return decide(request, signal, target);
	};
	const active = new Set<string>();
	const localCommand = localCommands(scope(options), active, commands);
	let problem: ConnectionError | undefined;
	let managed: ReturnType<typeof createToolPolicy> | undefined;
	function withVisibility(host: Host): Host {
		if (!managed) return host;
		const { handlers } = managed;
		const visible = () => new Set(handlers().map(({ tool }) => tool.name));
		return {
			store: host.store,
			maintenance: host.maintenance,
			assignment: host.assignment?.bind(host),
			journal: host.journal,
			engine: host.engine,
			dispatcher: host.dispatcher,
			modelName: host.modelName,
			inventory: host.inventory?.bind(host),
			listModels: host.listModels?.bind(host),
			expectedEffects: host.expectedEffects?.bind(host),
			harness: {
				compaction: host.harness.compaction,
				run: (input) => host.harness.run(input, visible),
			},
			close: () => host.close?.(),
		};
	}
	function connectModel(select?: () => ContextSelection) {
		try {
			const selected = options.selection ?? {
				connection: profiles.resolve(options.model),
			};
			if (selected.connection.keyEnv) active.add(selected.connection.keyEnv);
			const guard = profiles.guard(selected.connection, serverKeys());
			const prepare = (context?: string) => {
				let summary: Compaction | undefined;
				const driver = modelDriver(selected, {
					history: session.modelHistory(),
					userContext: () => session.preferences.context(select?.()),
					async requestHistory(tools, signal) {
						if (!managed) return session.modelHistory();
						return session.requestHistory(
							{
								tools,
								connection: selected.connection,
								verifyResult: managed.canReplay,
							},
							signal,
						);
					},
					context,
					onUsage(value) {
						reportUsage(value);
						onUsage?.(value);
					},
					guard,
					async compactHistory(limit, signal, historyTokens, evidence) {
						if (!summary) return;
						const result = await compactConversation(
							session,
							summary,
							signal,
							limit,
							historyTokens,
							evidence,
						);
						signal.throwIfAborted();
						reportCompaction(result, onCompaction);
						if (result === "compacted") return session.modelHistory();
					},
				});
				summary = driver.engine.compaction?.(measuredModel(driver.model));
				return driver;
			};
			let driver = prepare(context);
			bind?.(selected, guard.inspect, driver.preflight, (next) => {
				driver = prepare(next);
			});
			const model: Model = (turn, signal, context) => {
				if (!managed) return driver.model(turn, signal, context);
				const visibleNames = new Set(
					managed.handlers().map(({ tool }) => tool.name),
				);
				const tools = turn.tools.filter(({ name }) => visibleNames.has(name));
				const permitted = tools.filter(managed.mayShowResult);
				if (permitted.length === turn.tools.length) {
					if (context) session.recordModel(turn.runId, context);
					return driver.model(turn, signal, context);
				}
				const results = turn.results.filter(
					({ outcome, call }) =>
						outcome.kind !== "value" ||
						permitted.some((tool) => tool.name === call.name),
				);
				const keep = new Set(results.map(({ call }) => call.id));
				const visible = context && {
					...context,
					messages: visibleMessages(context.messages, permitted, keep),
					history:
						context.history && visibleMessages(context.history, permitted),
				};
				retainHistory(context?.history, visible?.history);
				if (visible) session.recordModel(turn.runId, visible);
				return driver.model({ ...turn, tools, results }, signal, visible);
			};
			return {
				model: measuredConnection(model),
				engine: driver.engine,
				store,
				journal,
			};
		} catch (error) {
			if (error instanceof ConnectionError) problem = error;
			throw error;
		}
	}
	if (!options.host) {
		const { model, engine } = connectModel();
		const access = standaloneTools(options, session, approve, localCommand);
		managed = access;
		return withVisibility({
			...createModelHost(
				{ ...access, engine: options.tools ? engine : webEngine(engine) },
				options.tools
					? model
					: webModel(fileEvidenceModel(model, access.verifyResult)),
			),
			inventory: access.inventory,
		});
	}
	let host: Host;
	let mcpPolicy: McpPolicy | undefined;
	const owner = scope(options);
	try {
		const prompts = new Map<
			ToolRequest,
			(signal: AbortSignal) => ReturnType<Decision>
		>();
		function prompt(request: ToolRequest, signal: AbortSignal) {
			for (const [operation, ask] of prompts)
				if (
					operation.runId === request.runId &&
					isDeepStrictEqual(operation.call, request.call)
				)
					return ask(signal);
			return approve(request, signal);
		}
		host = await loadHost(options.host, {
			sessionId: session.id,
			preferences: session.preferences,
			history: session.modelHistory(),
			approve: prompt,
			localCommand,
			mcpTools({ access, verify } = {}) {
				mcpPolicy = { access, verify };
				return mcpTools({ ...owner, ...mcpPolicy });
			},
			manageTools(tools) {
				managed = createToolPolicy({
					tools,
					archived: (request) => mcpPolicy && mcpReceipts(owner, request),
					settings: createToolSettings(owner),
					approve,
					prompts,
				});
				return { ...managed, approve: prompt };
			},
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
	const result = withVisibility(host);
	if (mcpPolicy) mcpPolicies.set(result, mcpPolicy);
	return result;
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
	let tools: Evidence["tools"];
	return {
		harness,
		maintenance: host.maintenance,
		dispatcher: {
			discover() {
				tools ??= immutable(structuredClone(dispatcher.discover()));
				evidence.tools = tools;
				return tools;
			},
			dispatch: (event, signal) => dispatcher.dispatch(event, signal),
		},
		close: () => host.close?.(),
	};
}

function toolGuard(options: ClientOptions) {
	const profiles = connections().list();
	if (options.selection) profiles.push(options.selection.connection);
	return protect(profiles, process.env, serverKeys());
}

function labelsFor(choices: ToolChoice[], options: ClientOptions) {
	const { inspect } = toolGuard(options);
	return choices.map((choice, index) => {
		const description = toolTitle(choice.description, inspect);
		const title =
			toolTitle(choice.title, inspect) ??
			description ??
			`Tool ${index + 1} (name hidden)`;
		return { ...choice, title, description };
	});
}

export async function toolInventory(
	shell: { options: ClientOptions; session?: Conversation },
	signal: AbortSignal,
): Promise<ToolChoice[]> {
	const { options, session } = shell;
	if (!session) return [];
	signal.throwIfAborted();
	const skip = () => undefined;
	if (!options.host)
		return labelsFor(
			standaloneTools(options, session, skip).inventory(),
			options,
		);
	const host = await clientHost(options, session, skip);
	try {
		signal.throwIfAborted();
		return labelsFor(
			host.inventory?.() ??
				host.dispatcher.discover().map((tool) => ({
					title:
						tool.description.trim() ||
						(typeof tool.schema.title === "string" &&
							tool.schema.title.trim()) ||
						tool.name,
					visible: true,
					status: "managed" as const,
				})),
			options,
		);
	} finally {
		await host.close?.();
	}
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

export function inspectInput(options: ClientOptions, input: string) {
	if (!options.host || options.selection || options.model)
		toolGuard(options).inspect(input);
}

export type AssignmentBinding = {
	inspection: InspectionOwner;
	host: Host;
	close(): Promise<void>;
	factory: NonNullable<Host["assignment"]>;
	settings: RequestSettings;
	evidence: Evidence;
	files?: ReturnType<typeof fileReview>;
	tools: Tool[];
	checked(text: string, results: Evidence["results"], active: Evidence): string;
	inspect(input: string): void;
	attach(context: string, files: readonly Attachment[]): boolean;
	remember(runId: string): void;
	propose(event: PendingEvent): void;
};
export async function perform({
	session,
	options,
	input,
	replacePrompt,
	queued,
	runAssignment,
	context,
	attachments,
	approve,
	signal,
	onEvent,
	onAnswer,
	onMaintenance,
	pendingMaintenance,
	onDispatch,
	onUsage,
	onOutput,
	onCompaction,
	evidence = { results: [], expected: [] },
}: RunOptions &
	CommandClient & {
		options: ClientOptions;
		session: Conversation;
		pendingMaintenance?: Promise<unknown>[];
		onAnswer?(
			event: Extract<HostResult, { kind: "candidate" }>,
		): void | Promise<void>;
		onUsage?: (usage: Usage) => void;
		onCompaction?: (message: string) => void;
		input?: string;
		replacePrompt?: boolean;
		queued?: string;
		runAssignment?(binding: AssignmentBinding): Promise<HostResult>;
		context?: string;
		attachments?: readonly Attachment[];
		approve: Decision;
	}) {
	signal?.throwIfAborted();
	const saved = input === undefined ? session.pendingSettings() : undefined;
	const selected = requestOptions(options, saved);
	if (input === undefined && !selected.host && !selected.selection)
		throw new SetupError(
			"Restore the original model settings before continuing.",
		);
	let labels: ReturnType<typeof toolGuard> | undefined;
	evidence.inspect = (value) => {
		labels ??= toolGuard(selected);
		labels.inspect(value);
	};
	let active: Selection | undefined;
	let check: ((value: unknown) => void) | undefined;
	let preflight: Preflight | undefined;
	let attach: ((context: string) => void) | undefined;
	const open = () =>
		clientHost(
			selected,
			session,
			approve,
			saved?.context ?? context,
			onUsage,
			(selection, inspect, prepare, update) => {
				inspect(input);
				attach = update;
				preflight = prepare;
				check = inspect;
				active = selection;
			},
			{ evidence, onOutput },
			onCompaction,
		);
	let host = await open();
	const setup = new Inspection();
	const report: InspectionOwner = {
		preparation: setup,
		project: options.project,
		session: session.id,
		previousTurns: session.turnCount(),
		queued: !!queued,
	};
	let measuring = false;
	const activity =
		selected.host || selected.tools
			? undefined
			: fileActivity(projectFiles(selected.project, session));
	const files =
		activity &&
		fileReview(selected.project, {
			...activity,
			attachmentCount(runId) {
				const assignment = session.requests.current();
				return activity.attachmentCount(
					assignment?.previous.some((run) => run.runId === runId)
						? assignment.current.runId
						: runId,
				);
			},
		});
	function propose(event: PendingEvent) {
		activity?.propose(
			event.runId,
			event.kind === "calls" ? event.calls : event.pending,
		);
		files?.reset();
	}
	evidence.web = !selected.host && !selected.tools;
	function checked(
		text: string,
		results = evidence.results,
		active = evidence,
	) {
		if (
			files &&
			!files.supported(withoutPageLinks(publicText(text), results), results)
		)
			active.unconfirmed = true;
		const answer = resultFor({ ...active, results }, text);
		return answer.outcome === "answered" ? answer.answer : answer.message;
	}
	let delegated = false;
	try {
		signal?.throwIfAborted();
		let observed = observedHost(host, evidence);
		if (
			input !== undefined &&
			!preflight &&
			host.harness.compaction &&
			session.lastTurn()
		) {
			const source = host.harness.compaction;
			const result = await setup.observe(() =>
				compactConversation(
					session,
					source,
					signal ?? new AbortController().signal,
					{ input, context, tools: observed.dispatcher.discover() },
				),
			);
			signal?.throwIfAborted();
			reportCompaction(result, onCompaction);
			if (result === "compacted") {
				delegated = true;
				await host.close?.();
				signal?.throwIfAborted();
				host = await open();
				delegated = false;
				signal?.throwIfAborted();
				observed = observedHost(host, evidence);
			}
		}
		const prompt = input ?? session.lastTurn()?.input;
		evidence.expected = structuredClone(
			saved?.expected ??
				(prompt === undefined ? [] : (host.expectedEffects?.(prompt) ?? [])),
		);
		if (preflight && input !== undefined) {
			const tools = observed.dispatcher.discover();
			check?.([tools, evidence.expected]);
			const prepare = preflight;
			await setup.observe(() =>
				prepare(input, tools, signal ?? new AbortController().signal),
			);
			signal?.throwIfAborted();
		}
		if (active) delete active.discard;
		const settings = saved ?? {
			expected: evidence.expected,
			model: host.modelName ?? active?.connection.name,
			connection: active?.connection,
			deferred: active?.deferred,
			context,
		};
		if (
			runAssignment &&
			host.assignment &&
			(input !== undefined || session.requests.current())
		) {
			const prior =
				input === undefined ? session.requests.current() : undefined;
			const tools = prior?.current.tools ?? observed.dispatcher.discover();
			const pending = [...(attachments ?? [])];
			check?.([tools, evidence.expected]);
			if (replacePrompt) await session.replaceInput(host);
			measuring = true;
			return await runAssignment({
				inspection: report,
				host,
				async close() {
					delegated = true;
					await host.close?.();
				},
				factory: host.assignment,
				tools,
				checked,
				files,
				propose,
				evidence,
				settings,
				inspect(input) {
					check?.(input);
				},
				attach(context, additions) {
					if (!attach) return false;
					const next = appendAttachments(settings.context, context);
					attach(next);
					settings.context = next;
					pending.push(...additions);
					return true;
				},
				remember(runId) {
					if (files) for (const file of pending) file.remember(runId);
					pending.length = 0;
				},
			});
		}
		if (input === undefined && session.requests.current())
			throw new SetupError("Restore the original host to continue.");
		const request =
			input === undefined
				? await session.resume(host, checked)
				: await session.start(
						input,
						host,
						settings,
						checked,
						replacePrompt,
						queued,
					);
		if (files && input !== undefined)
			for (const file of attachments ?? []) file.remember(request.runId);
		if (request.kind === "resume") {
			const state = await session.current(host);
			if (state) {
				evidence.tools = immutable(structuredClone(state.tools));
				evidence.results.push(...structuredClone(state.results));
			}
		}
		delegated = true;
		measuring = true;
		const result = await recordRun(report, observed, request, {
			evidence,
			signal,
			onAnswer,
			onMaintenance,
			pendingMaintenance,
			onDispatch,
			async onEvent(event) {
				if (event.kind === "candidate") event.text = checked(event.text);
				if (event.kind === "calls" || event.kind === "resumed") propose(event);
				if (event.kind === "progress") {
					if (resultFor(evidence, "").outcome !== "answered") return;
					if (files) event.text = files.progress(publicText(event.text));
					if (!event.text) return;
				}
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
		if (!measuring)
			await savePreparation(report, signal?.aborted ? "cancelled" : "failed");
		if (!delegated) await host.close?.();
	}
}
