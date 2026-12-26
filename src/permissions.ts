import { isDeepStrictEqual } from "node:util";
import type { Store, Tool, ToolResult } from "./index.js";
import type { Preference, ToolSettings } from "./tool-settings.js";
import type { RecoveryOptions, ToolHandler, ToolRequest } from "./tools.js";

type Access = "allowed" | "ask" | "denied";
export type ApproveTool = (
	request: ToolRequest,
	signal: AbortSignal,
	description: string,
) => boolean | undefined | Promise<boolean | undefined>;

export interface ManagedTool
	extends Pick<
		RecoveryOptions,
		"read" | "lookup" | "verifyResult" | "onDenied"
	> {
	title: string;
	handler: Omit<ToolHandler, "execute"> & {
		execute(
			request: ToolRequest,
			context: Parameters<ToolHandler["execute"]>[1] & {
				permitted(): boolean;
				recheck(): Promise<boolean>;
			},
		): ReturnType<ToolHandler["execute"]>;
	};
	access(request?: ToolRequest): Access;
	describe(request: ToolRequest): string | undefined;
}

export type ToolChoice = {
	title: string;
	description?: string;
	visible: boolean;
	status: Access | "revoked" | "managed";
	policy?: Access;
	change?(patch: Partial<Preference>): void;
};

interface ToolPolicy {
	tools(): readonly ManagedTool[];
	settings: ToolSettings;
	approve?: ApproveTool;
	prompts?: Map<ToolRequest, (signal: AbortSignal) => ReturnType<ApproveTool>>;
	archived?(
		request: ToolRequest,
	): Pick<ManagedTool, "read" | "verifyResult"> | undefined;
}

interface Options extends ToolPolicy {
	store: Store;
	journal: RecoveryOptions["journal"];
}

function status(owner: Access, { mode }: Preference) {
	if (owner !== "ask" && owner !== "allowed") return "denied";
	if (mode === "revoke") return "revoked";
	if (mode === "ask") return "ask";
	return owner;
}

function denied(request: ToolRequest): ToolResult {
	return {
		runId: request.runId,
		call: request.call,
		outcome: { kind: "denied", reason: "Permission denied" },
	};
}

export function createToolAccess({ store, journal, ...policy }: Options) {
	return { store, journal, ...createToolPolicy(policy) };
}

export function createToolPolicy({
	tools,
	settings,
	approve,
	prompts,
	archived,
}: ToolPolicy) {
	const adapters = new WeakMap<ManagedTool, ReturnType<typeof bind>>();
	const owners = new Map<
		string,
		Pick<ManagedTool, "read" | "lookup" | "verifyResult">
	>();
	const denials = new WeakMap<
		ToolRequest,
		NonNullable<ManagedTool["onDenied"]>
	>();

	function find(name: string) {
		const matches = tools().filter(({ handler }) => handler.tool.name === name);
		if (matches.length === 1) return matches[0];
	}

	function owner(
		request: ToolRequest,
	): Pick<ManagedTool, "read" | "lookup" | "verifyResult"> | undefined {
		return (
			owners.get(settings.requestKey(request)) ??
			find(request.call.name) ??
			archived?.(request)
		);
	}

	function onDenied(request: ToolRequest) {
		settings.deny(request);
		const notify = denials.get(request);
		denials.delete(request);
		return notify?.(request);
	}

	function inventory() {
		return tools().map((tool) => {
			const name = tool.handler.tool.name;
			const saved = settings.read(name);
			const policy = tool.access();
			return {
				policy,
				title: tool.title,
				description: tool.handler.tool.description,
				visible: saved.visible,
				status: status(policy, saved),
				change: (patch) => settings.change(name, saved, patch),
			} satisfies ToolChoice;
		});
	}

	function bind(tool: ManagedTool) {
		const {
			handler,
			access,
			describe,
			read,
			lookup,
			verifyResult,
			onDenied: notify,
		} = tool;
		const { authorize, execute } = handler;
		const receipts = Object.freeze({
			read: read.bind(tool),
			lookup: lookup?.bind(tool),
			verifyResult: verifyResult.bind(tool),
		});
		const current = () =>
			tool.handler === handler &&
			handler.authorize === authorize &&
			handler.execute === execute &&
			tool.access === access &&
			tool.describe === describe &&
			tool.read === read &&
			tool.lookup === lookup &&
			tool.verifyResult === verifyResult &&
			tool.onDenied === notify;
		const approved = new WeakMap<ToolRequest, () => boolean>();

		const adapter: ToolHandler = {
			get tool() {
				return handler.tool;
			},
			async authorize(request, signal) {
				approved.delete(request);
				if (notify) denials.set(request, notify.bind(tool));
				const { name } = request.call;
				const saved = settings.read(name);
				const permitted = () =>
					tool.access() === "denied"
						? "denied"
						: status(tool.access(request), saved);
				const decision = permitted();
				if (
					!saved.visible ||
					decision === "denied" ||
					decision === "revoked" ||
					settings.denied(request)
				)
					return false;
				const definition = structuredClone(handler.tool);
				const operation = structuredClone(request);
				const declined = Promise.withResolvers<false>();
				async function ask(active: AbortSignal, target?: string) {
					if (!target?.trim() || !approve) return;
					const allowed = await approve(request, active, target);
					if (allowed === false) {
						settings.deny(operation);
						declined.resolve(false);
					}
					return allowed;
				}
				let reviewed: string | undefined;
				let answer: Promise<boolean | undefined> | undefined;
				prompts?.set(request, (active) => {
					if (answer) return answer;
					reviewed = tool.describe(request);
					answer = ask(active, reviewed);
					return answer;
				});
				let grant: AbortSignal | false | undefined;
				try {
					grant = await Promise.race([
						handler.authorize(request, signal),
						declined.promise,
					]);
				} finally {
					prompts?.delete(request);
				}
				if (grant === undefined)
					return answer && (await answer) === false ? false : undefined;
				if (!(grant instanceof AbortSignal)) return false;
				const active = AbortSignal.any([signal, grant]);
				if (active.aborted) return false;
				const target = answer ? reviewed : tool.describe(request);
				const valid = () =>
					!active.aborted &&
					current() &&
					find(name) === tool &&
					isDeepStrictEqual(handler.tool, definition) &&
					isDeepStrictEqual(request, operation) &&
					settings.read(name).revision === saved.revision &&
					!settings.denied(request) &&
					permitted() === decision &&
					target === tool.describe(request);
				if (!valid()) return false;
				if (decision === "ask" || answer) {
					const allowed = await (answer ?? ask(active, target));
					if (!valid()) return false;
					if (allowed !== true) return;
				}
				approved.set(request, valid);
				return active;
			},
			async execute(request, context) {
				const valid = approved.get(request);
				approved.delete(request);
				if (!valid) return denied(request);
				if (!valid() || context.signal.aborted) {
					await onDenied(request);
					return denied(request);
				}
				const key = settings.requestKey(request);
				if (!owners.has(key)) owners.set(key, receipts);
				return execute.call(handler, request, {
					...context,
					permitted: valid,
					async recheck() {
						return !!context.current && (await context.current()) && valid();
					},
				});
			},
		};
		return { adapter, current };
	}

	function handlers() {
		const available: ToolHandler[] = [];
		for (const tool of tools()) {
			if (!settings.read(tool.handler.tool.name).visible) continue;
			let cached = adapters.get(tool);
			if (!cached?.current()) {
				cached = bind(tool);
				adapters.set(tool, cached);
			}
			available.push(cached.adapter);
		}
		return available;
	}

	const read: RecoveryOptions["read"] = async (request, signal) => {
		const receipt = await owner(request)?.read(request, signal);
		return receipt ?? (settings.denied(request) ? denied(request) : undefined);
	};
	const lookup: RecoveryOptions["lookup"] = (request, signal) =>
		owner(request)?.lookup?.(request, signal);
	const verifyResult: RecoveryOptions["verifyResult"] = (result, history) =>
		(result.outcome.kind === "denied" &&
			settings.denied(result) &&
			isDeepStrictEqual(result, denied(result))) ||
		(owner(result)?.verifyResult(result, history) ?? false);

	function mayShowResult(definition: Tool) {
		const tool = find(definition.name);
		const saved = settings.read(definition.name);
		if (
			!saved.visible ||
			!tool ||
			!isDeepStrictEqual(tool.handler.tool, definition)
		)
			return false;
		const access = status(tool.access(), saved);
		return access === "allowed" || access === "ask";
	}

	async function canReplay(result: ToolResult, definition: Tool) {
		const name = result.call.name;
		const tool = find(name);
		if (!tool) return false;
		const request = { runId: result.runId, call: result.call };
		const allowed = () => {
			const saved = settings.read(name);
			return (
				find(name) === tool &&
				isDeepStrictEqual(tool.handler.tool, definition) &&
				saved.visible &&
				!settings.denied(request) &&
				status(tool.access(), saved) === "allowed" &&
				status(tool.access(request), saved) === "allowed"
			);
		};
		return allowed() && (await tool.verifyResult(result)) === true && allowed();
	}

	return {
		handlers,
		inventory,
		canReplay,
		mayShowResult,
		read,
		lookup,
		verifyResult,
		onDenied,
	};
}
