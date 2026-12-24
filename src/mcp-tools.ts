import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CallToolResult } from "@modelcontextprotocol/client";
import {
	protocolVersion,
	type Json,
	type ToolCall,
	type ToolResult,
} from "./index.ts";
import { connectMcpTool } from "./mcp.ts";
import {
	McpError,
	mcpSettings,
	type McpDefinition,
	type McpEndpoint,
	type McpServer,
} from "./mcp-settings.ts";
import {
	McpAccessError,
	credential,
	definition,
	discover,
	failure,
	protect,
	transport,
} from "./mcp-transport.ts";
import {
	createToolAccess,
	type ApproveTool,
	type ManagedTool,
} from "./permissions.ts";
import type { SessionScope } from "./sessions.js";
import { createToolSettings } from "./tool-settings.ts";
import { createDispatcher, type ToolRequest } from "./tools.ts";

type Target = {
	label: string;
	server: string;
	operation: string;
	endpoint: McpEndpoint;
};
type Outcome = ToolResult["outcome"] | undefined;

export type McpOptions = SessionScope & {
	env?: NodeJS.ProcessEnv;
	approve?: ApproveTool;
	access?(
		target: Target,
		request?: ToolRequest,
	): ReturnType<ManagedTool["access"]>;
	verify?(
		reply: CallToolResult,
		request: ToolRequest,
		target: Target,
		signal: AbortSignal,
	): Outcome | Promise<Outcome>;
};

const unavailable = "Operation unavailable. Check its definition in /mcp.";
const denied = "Permission denied";

export async function connectServer(
	options: McpOptions,
	label: string,
	endpoint: McpEndpoint,
	signal: AbortSignal,
) {
	if (!label || /[\s\p{Cc}\p{Cf}]/u.test(label))
		throw new McpError("Choose a server name without spaces.");
	const settings = mcpSettings(options);
	const existing = settings.list().find((server) => server.label === label);
	const { tools, name } = await discover(
		endpoint,
		signal,
		options.project,
		options.env,
	);
	signal.throwIfAborted();
	if (existing && isDeepStrictEqual(endpoint, existing.endpoint)) {
		if (name !== existing.name)
			throw new McpError(
				"The server identity changed. Check the connection in /mcp.",
			);
		return { server: existing, tools };
	}
	const server = settings.update(
		{ label, name, endpoint, selected: [] },
		existing?.revision,
	);
	return { server, tools };
}

function field(schema: Json | undefined, key: string) {
	if (schema && typeof schema === "object" && !Array.isArray(schema))
		return schema[key];
}

function visible(value: Json, schema?: Json): Json {
	if (field(schema, "writeOnly") === true) return "[private]";
	if (!value || typeof value !== "object") return value;
	if (Array.isArray(value))
		return value.map((item) => visible(item, field(schema, "items")));
	const properties = field(schema, "properties");
	return Object.fromEntries(
		Object.entries(value).map(([key, child]) => [
			key,
			/secret|password|token|credential|authorization|api[-_]?key/i.test(key)
				? "[private]"
				: visible(child, field(properties, key)),
		]),
	);
}

function review(request: ToolRequest, tool: McpDefinition) {
	return JSON.stringify(visible(request.call.arguments, tool.schema)).replace(
		/[\p{Cf}\p{Zl}\p{Zp}]/gu,
		(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

function operation(
	options: McpOptions,
	server: McpServer,
	tool: McpDefinition,
): ManagedTool {
	const settings = mcpSettings(options);
	const { label, name, endpoint } = server;
	const target = {
		label,
		server: name,
		operation: tool.name,
		endpoint: structuredClone(endpoint),
	};
	const credentials = new WeakMap<ToolRequest, string | undefined>();
	const title = `${label} / ${tool.name}`;
	const current = () => settings.current(server);
	return {
		title,
		access(request) {
			if (!current()) return "denied";
			return options.access?.(target, request) ?? "ask";
		},
		describe(request) {
			return `Run ${title} with ${review(request, tool)}?`;
		},
		handler: {
			tool: {
				name: `mcp/${encodeURIComponent(label)}/${encodeURIComponent(tool.name)}`,
				description: [title, tool.description].filter(Boolean).join(". "),
				schema: tool.schema,
			},
			authorize(request, signal) {
				try {
					const token = credential(endpoint, options.env);
					protect(request, token);
					credentials.set(request, token);
					return signal;
				} catch {
					return false;
				}
			},
			async execute(request, context) {
				const { signal, permitted } = context;
				const result = (outcome: ToolResult["outcome"]) =>
					settings.save({ ...request, outcome });
				let attempted = false;
				try {
					signal.throwIfAborted();
					if (!credentials.has(request))
						return result({ kind: "denied", reason: denied });
					const token = credentials.get(request);
					credentials.delete(request);
					const allowed = () =>
						permitted() &&
						current() &&
						token === credential(endpoint, options.env);
					if (!allowed()) return result({ kind: "denied", reason: denied });
					const connection = await connectMcpTool(
						{
							transport: transport(endpoint, options.project, token),
							server: name,
							tool: tool.name,
							acceptDefinition: (live) =>
								definition(live).fingerprint === tool.fingerprint,
							authorize: () => (allowed() ? signal : false),
							async readResult(reply) {
								const outcome = await options.verify?.(
									reply,
									request,
									target,
									signal,
								);
								if (outcome) protect(outcome, token);
								return outcome;
							},
						},
						signal,
					);
					if (!connection)
						return result({ kind: "failed", reason: unavailable });
					try {
						const { handler } = connection;
						const remote = {
							...request,
							call: { ...request.call, name: handler.tool.name },
						};
						const grant = await handler.authorize(remote, signal);
						if (!allowed()) return result({ kind: "denied", reason: denied });
						if (!grant || grant.aborted)
							return result({ kind: "failed", reason: unavailable });
						attempted = true;
						const reply = await handler.execute(remote, context);
						if (reply) return result(reply.outcome);
					} finally {
						await connection.close();
					}
				} catch (error) {
					if (signal.aborted) return;
					const cause = failure(error);
					if (cause instanceof McpAccessError)
						return result({ kind: "denied", reason: cause.message });
					if (!attempted)
						return result({ kind: "failed", reason: cause.message });
				}
			},
		},
		read: settings.read,
		verifyResult: settings.verifyResult,
	};
}

export function mcpTools(options: McpOptions): ManagedTool[] {
	return mcpSettings(options)
		.list()
		.flatMap((server) =>
			server.selected.map((tool) => operation(options, server, tool)),
		);
}

export async function testOperation(
	options: McpOptions,
	label: string,
	name: string,
	args: ToolCall["arguments"],
	signal: AbortSignal,
) {
	const server = mcpSettings(options).get(label);
	let tool = server.selected.find((entry) => entry.name === name);
	if (!tool) {
		const listing = await discover(
			server.endpoint,
			signal,
			options.project,
			options.env,
		);
		if (listing.name === server.name)
			tool = listing.tools.find((entry) => entry.name === name);
	}
	if (!tool) throw new McpError(unavailable);
	let replied = false;
	const selected = operation(
		{
			...options,
			verify(...args) {
				replied = true;
				return options.verify?.(...args);
			},
		},
		server,
		tool,
	);
	const position = {
		version: protocolVersion,
		revision: 1,
		runId: randomUUID(),
	} as const;
	const calls = [
		{ id: randomUUID(), name: selected.handler.tool.name, arguments: args },
	];
	const access = createToolAccess({
		store: {
			load: () => ({
				...position,
				status: "waiting",
				input: "",
				instructions: "",
				tools: [selected.handler.tool],
				results: [],
				pending: calls,
			}),
			commit: () => false,
		},
		journal: { load: () => undefined, commit: () => false },
		settings: createToolSettings(options),
		tools: () => [selected],
		approve: options.approve,
	});
	const report = await createDispatcher(access).dispatch(
		{ ...position, kind: "calls", calls },
		signal,
	);
	return { ...report, replied };
}
