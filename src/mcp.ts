import { isDeepStrictEqual } from "node:util";
import manifest from "../package.json" with { type: "json" };
import {
	Client,
	type CallToolResult,
	type Tool as McpTool,
	type Transport,
} from "@modelcontextprotocol/client";
import type { Tool, ToolResult } from "./index.js";
import type { ToolHandler, ToolRequest } from "./tools.js";

type Outcome = ToolResult["outcome"] | undefined;
export interface McpToolOptions {
	transport: Transport;
	server: string;
	tool: string;
	authorize: ToolHandler["authorize"];
	acceptDefinition?(definition: McpTool): boolean;
	readResult(
		reply: CallToolResult,
		request: ToolRequest,
	): Outcome | Promise<Outcome>;
}
export interface McpConnection {
	handler: ToolHandler;
	close(): Promise<void>;
}

async function send<T>(
	source: AbortSignal | undefined,
	operation: (signal: AbortSignal) => Promise<T>,
) {
	source?.throwIfAborted();
	const controller = new AbortController();
	const abort = () => controller.abort();
	source?.addEventListener("abort", abort, { once: true });
	try {
		return await operation(controller.signal);
	} finally {
		source?.removeEventListener("abort", abort);
	}
}

export async function connectMcpTool(
	{
		transport,
		server,
		tool,
		authorize,
		readResult,
		acceptDefinition,
	}: McpToolOptions,
	signal?: AbortSignal,
): Promise<McpConnection | undefined> {
	const client = new Client(
		{ name: "theseus", version: manifest.version },
		{ logger: {} },
	);
	let open = true;
	let revision = 0;
	let checked = 0;
	client.onclose = () => {
		open = false;
	};
	client.setNotificationHandler("notifications/tools/list_changed", () => {
		revision++;
	});
	async function close() {
		open = false;
		await client.close();
	}
	async function find(signal: AbortSignal) {
		const { tools } = await client.listTools(undefined, {
			signal,
			cacheMode: "refresh",
		});
		const matches = tools.filter((entry) => entry.name === tool);
		if (matches.length === 1) return matches[0];
	}
	let connected = false;
	try {
		await send(signal, (signal) => client.connect(transport, { signal }));
		if (
			client.getServerVersion()?.name !== server ||
			!client.getServerCapabilities()?.tools
		)
			return;
		const selected = await send(signal, find);
		signal?.throwIfAborted();
		if (
			!open ||
			!selected ||
			(acceptDefinition && !acceptDefinition(structuredClone(selected)))
		)
			return;
		const descriptor: Tool = {
			name: `${encodeURIComponent(server)}/${encodeURIComponent(tool)}`,
			description: selected.description ?? "",
			schema: {
				$schema: "https://json-schema.org/draft/2020-12/schema",
				...selected.inputSchema,
			},
		};
		const handler: ToolHandler = {
			get tool() {
				return structuredClone(descriptor);
			},
			async authorize(request, signal) {
				if (!open) return false;
				const grant = await authorize(request, signal);
				if (grant === undefined && open) return;
				if (
					!open ||
					!(grant instanceof AbortSignal) ||
					grant.aborted ||
					signal.aborted
				)
					return false;
				if (checked !== revision) {
					const current = revision;
					const listed = await send(AbortSignal.any([signal, grant]), find);
					if (!isDeepStrictEqual(selected, listed)) return false;
					checked = current;
				}
				return open && checked === revision ? grant : false;
			},
			async execute(request, { signal, progress }) {
				if (
					!open ||
					checked !== revision ||
					request.call.name !== descriptor.name
				)
					return;
				const reply = await send(signal, (signal) =>
					client.callTool(
						{ name: tool, arguments: request.call.arguments },
						{ signal, onprogress: progress, toolDefinition: selected },
					),
				);
				const outcome: Outcome = reply.isError
					? { kind: "failed", reason: "The tool reported a failure" }
					: await readResult(reply, request);
				if (outcome) return { ...request, outcome };
			},
		};
		connected = true;
		return { handler, close };
	} finally {
		if (!connected) await close();
	}
}
