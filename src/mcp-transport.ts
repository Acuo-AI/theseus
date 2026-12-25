import { projectRoot } from "./file-paths.ts";
import { createHash } from "node:crypto";
import {
	Client,
	DEFAULT_REQUEST_TIMEOUT_MSEC,
	SdkHttpError,
	StreamableHTTPClientTransport,
	type Tool,
	UnauthorizedError,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import manifest from "../package.json" with { type: "json" };
import {
	McpError,
	type McpDefinition,
	type McpEndpoint,
} from "./mcp-settings.ts";

export class McpAccessError extends McpError {}

const denied = "Access denied. Check the credentials for this server.";
export const serverUnavailable =
	"Server unavailable. Check the connection in /mcp.";

export function failure(error: unknown) {
	if (error instanceof McpError) return error;
	if (
		error instanceof UnauthorizedError ||
		(error instanceof SdkHttpError &&
			(error.status === 401 || error.status === 403))
	)
		return new McpAccessError(denied);
	return new McpError(serverUnavailable);
}

class RemoteTransport extends StreamableHTTPClientTransport {
	private closing?: Promise<void>;
	override close() {
		this.closing ??= this.terminateSession()
			.catch(() => {})
			.then(() => super.close());
		return this.closing;
	}
}

export function credential(endpoint: McpEndpoint, env = process.env) {
	if ("command" in endpoint || !endpoint.keyEnv) return;
	const token = env[endpoint.keyEnv];
	if (
		!/^[A-Za-z_][A-Za-z0-9_]*$/.test(endpoint.keyEnv) ||
		!token ||
		!/^[\x21-\x7e]+$/.test(token)
	)
		throw new McpAccessError(denied);
	return token;
}

export function transport(
	endpoint: McpEndpoint,
	project?: string,
	token?: string,
) {
	if ("command" in endpoint) {
		const [command, ...args] = endpoint.command;
		if (!command?.trim() || !args.every((arg) => typeof arg === "string"))
			throw new McpError("Enter a program and its arguments as a JSON array.");
		return new StdioClientTransport({
			command,
			args,
			cwd: projectRoot(project),
			stderr: "ignore",
		});
	}
	const url = URL.parse(endpoint.url);
	if (
		!url ||
		url.username ||
		url.password ||
		!["http:", "https:"].includes(url.protocol) ||
		(token &&
			url.protocol !== "https:" &&
			!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
	)
		throw new McpError(
			"Check the server URL. Use HTTPS for remote credentials.",
		);
	return new RemoteTransport(url, {
		requestInit: {
			headers: token ? { authorization: `Bearer ${token}` } : {},
			redirect: "error",
			credentials: "omit",
		},
		fetch(input, init) {
			if (init?.method === "DELETE")
				return fetch(input, {
					...init,
					signal: AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MSEC),
				});
			return fetch(input, init);
		},
	});
}

export function protect(value: unknown, token?: string) {
	if (!token) return;
	const encoded = JSON.stringify(value);
	if (
		encoded.includes(JSON.stringify(token).slice(1, -1)) ||
		encoded.includes(encodeURIComponent(token))
	)
		throw new McpError(
			"The server returned a credential. Check its configuration.",
		);
}

export function definition(tool: Tool): McpDefinition {
	const { name, description, inputSchema } = tool;
	if (
		!name.trim() ||
		/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) ||
		inputSchema.type !== "object"
	)
		throw new McpError("The server listed an invalid operation.");
	return {
		name,
		description: description ?? "",
		schema: {
			$schema: "https://json-schema.org/draft/2020-12/schema",
			...inputSchema,
		},
		fingerprint: createHash("sha256")
			.update(
				JSON.stringify(tool, (_key, value) =>
					value && typeof value === "object" && !Array.isArray(value)
						? Object.fromEntries(
								Object.entries(value).sort(([a], [b]) =>
									a < b ? -1 : a > b ? 1 : 0,
								),
							)
						: value,
				),
			)
			.digest("hex"),
	};
}

export async function discover(
	endpoint: McpEndpoint,
	signal: AbortSignal,
	project?: string,
	env?: NodeJS.ProcessEnv,
) {
	const client = new Client(
		{ name: "theseus", version: manifest.version },
		{ logger: {} },
	);
	try {
		signal.throwIfAborted();
		const token = credential(endpoint, env);
		await client.connect(transport(endpoint, project, token), { signal });
		const name = client.getServerVersion()?.name;
		if (!name?.trim() || !client.getServerCapabilities()?.tools)
			throw new McpError("The server has no tool list.");
		const listing = await client.listTools(undefined, {
			signal,
			cacheMode: "refresh",
		});
		const tools = listing.tools.map(definition);
		if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
			throw new McpError("The server listed a tool name more than once.");
		protect([name, tools], token);
		return { name, tools };
	} catch (error) {
		signal.throwIfAborted();
		throw failure(error);
	} finally {
		await client.close();
	}
}
