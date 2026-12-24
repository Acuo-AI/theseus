import { isDeepStrictEqual } from "node:util";
import type { Store, ToolResult } from "./index.js";
import type { Preference, ToolSettings } from "./tool-settings.js";
import type { RecoveryOptions, ToolHandler, ToolRequest } from "./tools.js";

type Access = "allowed" | "ask" | "denied";
export type ApproveTool = (
	request: ToolRequest,
	signal: AbortSignal,
	description: string,
) => boolean | undefined | Promise<boolean | undefined>;

export interface ManagedTool
	extends Pick<RecoveryOptions, "read" | "lookup" | "verifyResult"> {
	title: string;
	handler: Omit<ToolHandler, "execute"> & {
		execute(
			request: ToolRequest,
			context: Parameters<ToolHandler["execute"]>[1] & { permitted(): boolean },
		): ReturnType<ToolHandler["execute"]>;
	};
	access(request?: ToolRequest): Access;
	describe(request: ToolRequest): string | undefined;
}

export type ToolChoice = {
	title: string;
	visible: boolean;
	status: Access | "revoked" | "managed";
	policy?: Access;
	change?(patch: Partial<Preference>): void;
};

interface Options {
	store: Store;
	journal: RecoveryOptions["journal"];
	tools(): readonly ManagedTool[];
	settings: ToolSettings;
	approve?: ApproveTool;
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

export function createToolAccess({
	store,
	journal,
	tools,
	settings,
	approve,
}: Options) {
	const adapters = new WeakMap<ManagedTool, ReturnType<typeof bind>>();

	function find(name: string) {
		const matches = tools().filter(({ handler }) => handler.tool.name === name);
		if (matches.length === 1) return matches[0];
	}

	function inventory() {
		return tools().map((tool) => {
			const name = tool.handler.tool.name;
			const saved = settings.read(name);
			const policy = tool.access();
			return {
				policy,
				title: tool.title,
				visible: saved.visible,
				status: status(policy, saved),
				change: (patch) => settings.change(name, saved, patch),
			} satisfies ToolChoice;
		});
	}

	function bind(tool: ManagedTool) {
		const { handler, access, describe } = tool;
		const { authorize, execute } = handler;
		const current = () =>
			tool.handler === handler &&
			handler.authorize === authorize &&
			handler.execute === execute &&
			tool.access === access &&
			tool.describe === describe;
		const approved = new WeakMap<ToolRequest, () => boolean>();

		const adapter: ToolHandler = {
			get tool() {
				return handler.tool;
			},
			async authorize(request, signal) {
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
				const grant = await handler.authorize(request, signal);
				if (grant === undefined) return;
				if (!(grant instanceof AbortSignal)) return false;
				const active = AbortSignal.any([signal, grant]);
				if (active.aborted) return false;
				const target = decision === "ask" ? tool.describe(request) : undefined;
				const valid = () =>
					!active.aborted &&
					current() &&
					find(name) === tool &&
					isDeepStrictEqual(handler.tool, definition) &&
					isDeepStrictEqual(request, operation) &&
					settings.read(name).revision === saved.revision &&
					!settings.denied(request) &&
					permitted() === decision &&
					(decision !== "ask" || target === tool.describe(request));
				if (!valid()) return false;
				if (decision === "ask") {
					if (!target?.trim() || !approve) return;
					const answer = await approve(request, active, target);
					if (answer === false) settings.deny(request);
					if (!valid()) return false;
					if (answer !== true) return;
				}
				approved.set(request, valid);
				return active;
			},
			execute(request, context) {
				const valid = approved.get(request);
				approved.delete(request);
				if (!valid) return denied(request);
				if (!valid() || context.signal.aborted) {
					settings.deny(request);
					return denied(request);
				}
				return handler.execute(request, { ...context, permitted: valid });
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
		const receipt = await find(request.call.name)?.read(request, signal);
		return receipt ?? (settings.denied(request) ? denied(request) : undefined);
	};
	const lookup: RecoveryOptions["lookup"] = (request, signal) =>
		find(request.call.name)?.lookup?.(request, signal);
	const verifyResult: RecoveryOptions["verifyResult"] = (result) =>
		(result.outcome.kind === "denied" &&
			settings.denied(result) &&
			isDeepStrictEqual(result, denied(result))) ||
		(find(result.call.name)?.verifyResult(result) ?? false);

	return {
		store,
		journal,
		handlers,
		inventory,
		read,
		lookup,
		verifyResult,
		onDenied: settings.deny,
	};
}
