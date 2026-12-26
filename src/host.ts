import type { AssignmentFactory } from "./assignment-host.js";
import type { Preferences, ContextSelection } from "./preferences.js";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { protocolVersion } from "./index.ts";
import { maintenance } from "./maintenance.ts";
import { checkCompletion } from "./validation.ts";
import type {
	Command,
	createHarness,
	Engine,
	Event,
	Model,
	ModelMessage,
	Store,
	ToolCall,
	ToolResult,
} from "./index.js";
import type {
	createDispatcher,
	createRecoverableDispatcher,
	DispatchReport,
	PendingEvent,
	RecoveryJournal,
	RecoveryOptions,
	RecoveryReport,
	ToolRequest,
} from "./tools.js";

import type { ManagedTool, ToolChoice } from "./permissions.js";
import type { McpPolicy } from "./mcp-tools.js";
import type { ProcessOptions } from "./processes.js";
export type { ManagedTool, ToolChoice } from "./permissions.js";

export interface HostOptions {
	mcpTools?(policy?: McpPolicy): ManagedTool[];
	localCommand?(
		policy?: Pick<ProcessOptions, "access" | "lookupChange">,
	): ManagedTool;
	manageTools?(tools: () => readonly ManagedTool[]): Omit<
		RecoveryOptions,
		"store" | "journal"
	> & {
		inventory(): ToolChoice[];
		approve?: HostOptions["approve"];
	};
	approve(
		request: ToolRequest,
		signal: AbortSignal,
	): boolean | undefined | Promise<boolean | undefined>;
	sessionId?: string;
	preferences?: Preferences;
	history?: ModelMessage[];
	modelName?: string;
	connectModel?(select?: () => ContextSelection): {
		model: Model;
		engine: Engine;
		store: Store;
		journal: RecoveryJournal;
	};
	listModels?(): readonly string[];
	context?: string;
}

export interface Host {
	maintenance?: readonly Maintenance[];
	assignment?: AssignmentFactory;
	inventory?(): ToolChoice[];
	modelName?: string;
	listModels?(): readonly string[];
	expectedEffects?(input: string): Pick<ToolCall, "name" | "arguments">[];
	harness: ReturnType<typeof createHarness>;
	dispatcher:
		| ReturnType<typeof createDispatcher>
		| ReturnType<typeof createRecoverableDispatcher>;
	store?: Store;
	journal?: RecoveryJournal;
	engine?: Engine;
	close?(): void | Promise<void>;
}

export type HostRequest = { runId: string } & (
	| { kind: "start"; input: string; instructions?: string }
	| { kind: "resume" | "suspend" | "cancel"; revision: number }
);

export type MaintenanceInput =
	| Extract<HostRequest, { kind: "start" }>
	| Extract<Event, { kind: "candidate" }>;

export interface MaintenanceUsage {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	cachedTokens?: number;
	cacheWriteTokens?: number;
	uncachedTokens?: number;
	reasoningTokens?: number;
	cost?: number;
}

export type Maintenance = (
	| { owner: "reply" }
	| { owner: "independent"; signal: AbortSignal }
) & {
	after: "start" | "answer";
	purpose: "title" | "summary" | "maintenance";
	authorize(
		request: MaintenanceInput,
		signal: AbortSignal,
	): AbortSignal | false | undefined | Promise<AbortSignal | false | undefined>;
	run(
		request: MaintenanceInput,
		context: {
			signal: AbortSignal;
			reportUsage(usage: MaintenanceUsage): void;
		},
	): void | Promise<void>;
};

export interface MaintenanceReport {
	owner: Maintenance["owner"];
	purpose: Maintenance["purpose"];
	result: "completed" | "failed" | "cancelled" | "denied";
	elapsed: number;
	usage: MaintenanceUsage[];
}

export interface RunOptions {
	signal?: AbortSignal;
	onMaintenance?(report: MaintenanceReport): void | Promise<void>;
	onEvent?(event: Event): void | Promise<void>;
	onDispatch?(report: Report): void;
}

type Report = DispatchReport | RecoveryReport;
type Finished = Event & { kind: "candidate" | "suspended" | "cancelled" };
export type HostResult =
	| (Finished & { report?: Report })
	| { kind: "pending"; event: PendingEvent; report: Report };

function validate(host: Host) {
	if (
		typeof host?.harness?.run !== "function" ||
		typeof host?.dispatcher?.discover !== "function" ||
		typeof host?.dispatcher?.dispatch !== "function" ||
		(host.close !== undefined && typeof host.close !== "function")
	)
		throw new Error(
			"Return a harness with run(), a dispatcher with discover() and dispatch(), and an optional close() function.",
		);
}

async function release(host: Host) {
	if (typeof host?.close === "function") await host.close();
}

export async function loadHost(
	path: string,
	{ cwd = process.cwd(), ...options }: HostOptions & { cwd?: string },
): Promise<Host> {
	let module: { createHost?: (options: HostOptions) => Host | Promise<Host> };
	try {
		module = await import(pathToFileURL(resolve(cwd, path)).href);
	} catch {
		throw new Error(
			"Could not load the host. Check the file path and its imports.",
		);
	}
	if (typeof module.createHost !== "function")
		throw new Error(
			"Export a createHost({ approve }) function from the selected module.",
		);
	let host: Host;
	try {
		host = await module.createHost(options);
	} catch {
		throw new Error(
			"Could not start the host. Check createHost and its configuration.",
		);
	}
	try {
		validate(host);
		return host;
	} catch (error) {
		await release(host);
		throw error;
	}
}

function events(harness: Host["harness"], command: Command) {
	const stream = harness.run(command);
	if (typeof stream?.[Symbol.asyncIterator] !== "function")
		throw new Error("Return an async sequence of events from harness.run().");
	return stream;
}

async function cancel(
	harness: Host["harness"],
	{ version, runId, revision }: Event,
	onEvent: RunOptions["onEvent"],
): Promise<Finished> {
	for await (const event of events(harness, {
		kind: "cancel",
		version,
		runId,
		revision,
	})) {
		if (event.kind !== "cancelled") break;
		await onEvent?.(structuredClone(event));
		return { ...event, kind: "cancelled" };
	}
	throw new Error(
		"Check the saved run before continuing. Cancellation was not confirmed.",
	);
}

async function advance(
	harness: Host["harness"],
	command: Command,
	{ signal, onEvent }: RunOptions,
): Promise<Finished | PendingEvent> {
	let active: Event | undefined;
	let revision = command.kind === "start" ? 0 : command.revision;
	let stopping:
		| {
				revision: number;
				result: Promise<Finished>;
				settled: Promise<Finished | undefined>;
		  }
		| undefined;
	function stop() {
		if (!active) return;
		const result = cancel(harness, active, onEvent);
		stopping = {
			revision: active.revision,
			result,
			settled: result.catch(() => undefined),
		};
	}
	signal?.addEventListener("abort", stop, { once: true });
	try {
		for await (const event of events(harness, command)) {
			if (event.runId !== command.runId || event.revision < revision) continue;
			revision = event.revision;
			active = undefined;
			if (stopping?.revision === event.revision) return await stopping.result;
			await onEvent?.(structuredClone(event));
			if (event.kind === "candidate") return event;
			if (event.kind === "cancelled" || event.kind === "suspended")
				return { ...event, kind: event.kind };
			if (signal?.aborted) return await cancel(harness, event, onEvent);
			if (
				event.kind === "calls" ||
				(event.kind === "resumed" && event.pending.length)
			)
				return event;
			active = event;
		}
	} finally {
		signal?.removeEventListener("abort", stop);
		if (stopping) await stopping.settled;
	}
	if (stopping) return stopping.result;
	throw new Error("The host stopped without a result. Reload the saved run.");
}

export async function runHost(
	host: Host,
	request: HostRequest,
	options: RunOptions = {},
): Promise<HostResult> {
	const work = maintenance(host, options);
	if (!work) return drive(host, request, options);
	const results: ToolResult[] = [];
	let expected: Pick<ToolCall, "name" | "arguments">[] | undefined;
	let answer: Extract<MaintenanceInput, { kind: "candidate" }> | undefined;
	try {
		const completed = await drive(host, request, {
			...options,
			async onEvent(event) {
				if (request.kind === "start" && !expected)
					expected = structuredClone(
						host.expectedEffects?.(request.input) ?? [],
					);
				if (event.kind === "started" && request.kind === "start")
					work.start(request);
				if (event.kind === "accepted")
					results.push(...structuredClone(event.results));
				await options.onEvent?.(event);
			},
		});
		if (completed.kind === "candidate") {
			const { missing, denied, failed } = checkCompletion(
				results,
				expected ?? [],
			);
			if (!missing && !denied && !failed) answer = completed;
		}
		return completed;
	} finally {
		work.finish(answer);
	}
}

async function drive(
	host: Host,
	request: HostRequest,
	options: RunOptions,
): Promise<HostResult> {
	try {
		validate(host);
		const { harness, dispatcher } = host;
		const version = protocolVersion;
		let command: Command =
			request.kind === "start"
				? {
						...request,
						version,
						instructions: request.instructions ?? "",
						tools: dispatcher.discover(),
					}
				: { ...request, version };
		while (true) {
			const event = await advance(harness, command, options);
			if (event.kind !== "calls" && event.kind !== "resumed") return event;
			const report = await dispatcher.dispatch(
				structuredClone(event),
				options.signal,
			);
			if (typeof report?.status !== "string")
				throw new Error("Return a dispatch report from dispatcher.dispatch().");
			options.onDispatch?.(structuredClone(report));
			if (options.signal?.aborted)
				return { ...(await cancel(harness, event, options.onEvent)), report };
			if (report.status !== "complete")
				return { kind: "pending", event, report };
			const calls = event.kind === "calls" ? event.calls : event.pending;
			const { runId, revision } = event;
			const { results } = report;
			if (
				!Array.isArray(results) ||
				results.length !== calls.length ||
				!calls.every(
					(call, i) =>
						results[i]?.runId === runId &&
						isDeepStrictEqual(results[i].call, call),
				)
			)
				return {
					kind: "pending",
					event,
					report: { ...report, status: "unexpected" },
				};
			command = { kind: "results", version, runId, revision, results };
		}
	} finally {
		await release(host);
	}
}

export { assignmentFactory } from "./assignment-host.ts";
