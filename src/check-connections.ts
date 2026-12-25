import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/client";
import { connections } from "./connections.ts";
import type { Finding } from "./doctor.ts";
import { mcpSettings, type McpServer } from "./mcp-settings.ts";
import { discover, McpAccessError } from "./mcp-transport.ts";
import { publicText } from "./output.ts";
import { checkConnection, ConnectionError } from "./provider.ts";
import type { SessionScope } from "./sessions.js";

function label(value: string, key?: string) {
	if (key && value.includes(key)) return "";
	const text = publicText(value).replace(/[\p{Cf}\s]/gu, " ");
	return text ? ` “${text}”` : "";
}

export async function modelCheck(
	name?: string,
	directory?: string,
	env = process.env,
): Promise<Finding> {
	let who = "The selected model";
	let keyEnv: string | undefined;
	try {
		const saved = connections({ directory, env });
		if (!name && !saved.list().length)
			return {
				message: "No model selected. You can use theseus demo offline.",
			};
		const model = saved.resolve(name);
		keyEnv = model.keyEnv;
		who += label(model.name, model.keyEnv ? env[model.keyEnv] : undefined);
		if (model.keyEnv && !env[model.keyEnv]?.trim())
			return {
				message:
					who +
					" needs the API key environment variable " +
					model.keyEnv +
					". Set it before starting Theseus.",
				failed: true,
			};
		const confirmed = await checkConnection(
			model,
			AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MSEC),
			env,
		);
		return {
			message: confirmed
				? `${who} is available.`
				: `${who} has a reachable server. It doesn't list models. Confirm the model with a request.`,
		};
	} catch (error) {
		const message =
			error instanceof ConnectionError && error.code === "credentials" && keyEnv
				? `Check the API key environment variable ${keyEnv} and account access.`
				: error instanceof ConnectionError
					? error.message
					: "Check the model endpoint and settings in /model.";
		return { message: `${who} couldn't be verified. ${message}`, failed: true };
	}
}

async function serverCheck(
	server: McpServer,
	project?: string,
	env = process.env,
): Promise<Finding> {
	const { endpoint, name, selected } = server;
	let who = "The selected tool server";
	try {
		const key =
			"keyEnv" in endpoint && endpoint.keyEnv
				? env[endpoint.keyEnv]
				: undefined;
		who += label(server.label, key);
		const current = await discover(
			endpoint,
			AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MSEC),
			project,
			env,
		);
		if (
			name !== current.name ||
			!selected.every(({ name, fingerprint }) =>
				current.tools.some(
					(tool) => name === tool.name && fingerprint === tool.fingerprint,
				),
			)
		)
			return {
				message: `${who} changed. Review the selected tools in /mcp and /tools.`,
				failed: true,
			};
		return { message: `${who} lists the selected tools.` };
	} catch (error) {
		const next =
			error instanceof McpAccessError
				? "Check its credential in /mcp."
				: "Check its connection in /mcp.";
		return { message: `${who} is unavailable. ${next}`, failed: true };
	}
}

export async function serverChecks(
	options: SessionScope,
	env = process.env,
): Promise<Finding[]> {
	try {
		const servers = mcpSettings(options).list(true);
		return await Promise.all(
			servers
				.filter(({ selected }) => selected.length)
				.map((server) => serverCheck(server, options.project, env)),
		);
	} catch {
		return [
			{
				message:
					"I can't read your selected tool servers. Check the saved /mcp settings.",
				failed: true,
			},
		];
	}
}
