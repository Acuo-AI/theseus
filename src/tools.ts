import { isDeepStrictEqual } from "node:util";
import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { protocolVersion } from "./index.ts";
import { journalGuard, recoverySession } from "./recovery.ts";
import type {
	Confirmation,
	Reconciliation,
	RecoveryOptions,
	RecoveryReport,
} from "./recovery.js";
export type {
	Confirmation,
	RecoveryJournal,
	RecoveryOptions,
	RecoveryRecord,
	RecoveryReport,
} from "./recovery.js";
import type {
	Event,
	RunState,
	Store,
	Tool,
	ToolCall,
	ToolResult,
} from "./index.js";

type Awaitable<T> = T | Promise<T>;
export type ToolRequest = Pick<ToolResult, "runId" | "call">;
export type PendingEvent = Extract<Event, { kind: "calls" | "resumed" }>;
export interface ToolHandler {
	tool: Tool;
	authorize(
		request: ToolRequest,
		signal: AbortSignal,
	): Awaitable<AbortSignal | false | undefined>;
	execute(
		request: ToolRequest,
		context: { signal: AbortSignal; progress(): void },
	): Awaitable<ToolResult | undefined>;
}
export type DispatchReport = {
	status:
		| "complete"
		| "needs_approval"
		| "cancelled"
		| "stale"
		| "invalid"
		| "missing"
		| "unexpected"
		| "error";
	results: ToolResult[];
};
export type DispatchTrace = {
	index: number;
	kind:
		| "checking"
		| "progress"
		| ToolResult["outcome"]["kind"]
		| DispatchReport["status"];
};
export interface DispatchOptions {
	store: Pick<Store, "load">;
	handlers(): readonly ToolHandler[];
	trace?(event: DispatchTrace): void;
}

function copy<T>(value: T): T | undefined {
	try {
		const parsed = JSON.parse(JSON.stringify(value));
		if (isDeepStrictEqual(value, parsed)) return parsed;
	} catch {
		return undefined;
	}
}

function freeze<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		for (const child of Object.values(value)) freeze(child);
		Object.freeze(value);
	}
	return value;
}

function fields(value: unknown) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function identifier(value: unknown) {
	return typeof value === "string" && value.trim().length > 0;
}

function describe({ name, description, schema }: Tool): Tool {
	const tool = copy({ name, description, schema });
	if (
		!tool ||
		!identifier(name) ||
		typeof description !== "string" ||
		!fields(schema)
	)
		throw new Error("Provide a tool name, description and JSON schema");
	return tool;
}

function validateBatch(state: RunState, calls: ToolCall[]) {
	try {
		return validCalls(state, calls);
	} catch {
		return false;
	}
}

function validCalls(state: RunState, calls: ToolCall[]) {
	if (
		!calls.length ||
		!Array.isArray(state.results) ||
		!Array.isArray(state.tools)
	)
		return false;
	const names = new Map(state.tools.map((tool) => [tool.name, tool]));
	if (names.size !== state.tools.length) return false;
	const ids = new Set(state.results.map((result) => result.call.id));
	if (ids.size !== state.results.length) return false;
	const schemas = new Map<string, (data: unknown) => boolean>();
	for (const call of calls) {
		const tool = names.get(call.name);
		if (
			!tool ||
			!identifier(call.id) ||
			!identifier(call.name) ||
			ids.has(call.id) ||
			!fields(call.arguments) ||
			Object.keys(call).length !== 3
		)
			return false;
		ids.add(call.id);
		let validate = schemas.get(tool.name);
		if (!validate) {
			const { schema } = tool;
			if (!fields(schema) || schema.$async) return false;
			const Validator =
				schema.$schema === "https://json-schema.org/draft/2020-12/schema"
					? Ajv2020
					: schema.$schema === "https://json-schema.org/draft/2019-09/schema"
						? Ajv2019
						: Ajv;
			const validator = new Validator({
				formats: fullFormats,
				ownProperties: true,
				logger: false,
			});
			const check = validator.compile(schema);
			validate = (data) => check(data) === true;
			schemas.set(tool.name, validate);
		}
		if (!validate(call.arguments)) return false;
	}
	return true;
}

function matches(result: ToolResult, request: ToolRequest) {
	if (
		!fields(result) ||
		Object.keys(result).length !== 3 ||
		result.runId !== request.runId ||
		!isDeepStrictEqual(result.call, request.call)
	)
		return false;
	const { outcome } = result;
	if (!fields(outcome) || Object.keys(outcome).length !== 2) return false;
	switch (outcome.kind) {
		case "value":
			return Object.hasOwn(outcome, "value");
		case "effect":
			return fields(outcome.receipt) && Object.keys(outcome.receipt).length > 0;
		case "failed":
		case "denied":
			return identifier(outcome.reason);
		default:
			return false;
	}
}

async function invoke(
	handler: ToolHandler,
	request: ToolRequest,
	signal: AbortSignal,
	report: (kind: DispatchTrace["kind"]) => void,
) {
	let running = true;
	try {
		return await handler.execute(request, {
			signal,
			progress() {
				if (running && !signal.aborted) report("progress");
			},
		});
	} finally {
		running = false;
	}
}

function interrupted(
	state: RunState | undefined,
	event: PendingEvent,
	calls: ToolCall[],
	signal: AbortSignal,
	tools?: Tool[],
): "cancelled" | "stale" | undefined {
	if (
		signal.aborted ||
		(state?.runId === event.runId && state.status === "cancelled")
	)
		return "cancelled";
	if (
		!state ||
		state.version !== protocolVersion ||
		state.runId !== event.runId ||
		state.revision !== event.revision ||
		state.status !== "waiting" ||
		!isDeepStrictEqual(state.pending, calls) ||
		(tools && !isDeepStrictEqual(state.tools, tools))
	)
		return "stale";
}

function dispatcher(
	{ store, handlers, trace }: DispatchOptions,
	recovery?: ReturnType<typeof recoverySession>,
) {
	type Batch = { revision: number; first?: string };
	const started = new Map<string, Batch>();

	function discover() {
		const tools = handlers().map((handler) => describe(handler.tool));
		if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
			throw new Error("Provide one handler per tool");
		return tools;
	}

	function lookup(tool: Tool) {
		const found = handlers().filter(
			(handler) => handler.tool.name === tool.name,
		);
		if (found.length === 1 && isDeepStrictEqual(describe(found[0].tool), tool))
			return found[0];
	}

	async function dispatch(
		input: PendingEvent,
		signal = new AbortController().signal,
	): Promise<DispatchReport> {
		const results: ToolResult[] = [];
		let index = 0;
		function report(kind: DispatchTrace["kind"]) {
			try {
				if (trace)
					Promise.resolve(trace({ index, kind })).catch(() => undefined);
			} catch {
				return;
			}
		}
		function finish(status: DispatchReport["status"]): DispatchReport {
			report(status);
			return { status, results };
		}
		if (signal.aborted) return finish("cancelled");
		const event = copy(input);
		if (!event) return finish("invalid");
		let batch: Batch | undefined;
		let attempted = false;
		let phase: "checking" | "reserved" | "invoked" = "checking";
		try {
			const { runId, revision, version } = event;
			const calls =
				event.kind === "calls"
					? event.calls
					: event.kind === "resumed"
						? event.pending
						: undefined;
			if (
				!Array.isArray(calls) ||
				version !== protocolVersion ||
				!identifier(runId) ||
				!Number.isSafeInteger(revision) ||
				revision < 1
			)
				return finish("invalid");
			const saved = await store.load(runId);
			let stopped = interrupted(saved, event, calls, signal);
			if (stopped || !saved) return finish(stopped ?? "stale");
			const state = copy(saved);
			if (!state || !validateBatch(state, calls)) return finish("invalid");
			const current = async () => {
				return interrupted(
					await store.load(runId),
					event,
					calls,
					signal,
					state.tools,
				);
			};
			if (recovery) {
				const status = await recovery.open(state, current);
				if (status === "confirmed") return { status: "complete", results };
				if (status) return finish(status);
			} else journalGuard(store, runId)?.(undefined, state.results.length);
			const prior = started.get(runId);
			if (prior && (prior.revision >= revision || prior.first === calls[0].id))
				return finish("stale");
			batch = { revision, first: calls[0].id };
			started.set(runId, batch);
			for (const [offset, call] of calls.entries()) {
				index = offset;
				phase = "checking";
				const tool = state.tools.find((entry) => entry.name === call.name);
				if (!tool) return finish("invalid");
				const request = freeze({ runId, call });
				report("checking");
				if (recovery) {
					stopped = await current();
					if (stopped) return finish(stopped);
					const restored = await recovery.evidence(
						index,
						request,
						signal,
						current,
					);
					if (restored) {
						if (restored === "skip") continue;
						if (typeof restored === "string")
							return finish((await current()) ?? restored);
						results.push(restored);
						report(restored.outcome.kind);
						stopped = await current();
						if (stopped) return finish(stopped);
						continue;
					}
				}
				const handler = lookup(tool);
				const execute = handler?.execute;
				const authorize = handler?.authorize;
				if (signal.aborted) return finish("cancelled");
				const grant = handler
					? await handler.authorize(request, signal)
					: false;
				if (signal.aborted) return finish("cancelled");
				stopped = await current();
				if (stopped) return finish(stopped);
				if (grant === undefined) return finish("needs_approval");
				const permitted = () =>
					!!handler &&
					handler === lookup(tool) &&
					handler.authorize === authorize &&
					handler.execute === execute &&
					grant instanceof AbortSignal &&
					!grant.aborted;
				let authorized = permitted();
				if (recovery && authorized && !signal.aborted) {
					if (!(await recovery.claim(index))) return finish("stale");
					phase = "reserved";
					stopped = await current();
					if (stopped) {
						await recovery.release(index);
						return finish(stopped);
					}
					authorized = permitted();
				}
				if (signal.aborted) {
					if (recovery && phase === "reserved") await recovery.release(index);
					return finish("cancelled");
				}
				let result: ToolResult;
				if (!handler || !grant || !authorized) {
					result = {
						...request,
						outcome: { kind: "denied", reason: "Permission denied" },
					};
				} else {
					const active = AbortSignal.any([signal, grant]);
					attempted = true;
					phase = "invoked";
					const reply = await invoke(handler, request, active, report);
					const response = copy(reply);
					if (!response || !matches(response, request)) {
						const reason = reply === undefined ? "missing" : "unexpected";
						if (recovery && !(await recovery.lost(index, reason)))
							return finish("stale");
						return finish((await current()) ?? reason);
					}
					result = response;
				}
				if (recovery) {
					const status = await recovery.accept(index, result, authorized);
					if (status) return finish(status);
				}
				results.push(result);
				report(results[index].outcome.kind);
				if (signal.aborted) return finish("cancelled");
				stopped = await current();
				if (stopped) return finish(stopped);
			}
			return finish(results.length === calls.length ? "complete" : "missing");
		} catch {
			if (recovery && batch)
				await recovery.failure(index, phase).catch(() => undefined);
			return finish(signal.aborted ? "cancelled" : "error");
		} finally {
			if (batch && !attempted) batch.first = undefined;
		}
	}
	return { discover, dispatch };
}

export function createDispatcher(options: DispatchOptions) {
	return dispatcher(options);
}

export function createRecoverableDispatcher(options: RecoveryOptions) {
	async function run(
		event: PendingEvent,
		mode: "dispatch" | "retry" | "reconcile" | Confirmation,
		signal?: AbortSignal,
		scope?: Reconciliation,
	): Promise<RecoveryReport> {
		const recovery = recoverySession(options, mode, copy, matches, scope);
		const driver = dispatcher(options, recovery);
		return recovery.finish(await driver.dispatch(event, signal));
	}
	return {
		discover: createDispatcher(options).discover,
		dispatch: (event: PendingEvent, signal?: AbortSignal) =>
			run(event, "dispatch", signal),
		retryDelivery: (event: PendingEvent, signal?: AbortSignal) =>
			run(event, "retry", signal),
		reconcile: (
			event: PendingEvent,
			signal?: AbortSignal,
			scope?: Reconciliation,
		) => run(event, "reconcile", signal, scope),
		async confirm(
			event: PendingEvent,
			confirmation: Confirmation,
			signal?: AbortSignal,
		) {
			const answer = copy(confirmation);
			if (!answer || typeof answer !== "object") return false;
			return (await run(event, answer, signal)).status === "complete";
		},
	};
}
