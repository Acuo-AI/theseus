import {
	mcpSettings,
	McpError,
	type McpEndpoint,
	type McpServer,
} from "./mcp-settings.ts";
import {
	connectServer,
	testOperation,
	type McpOptions,
	type McpPolicy,
} from "./mcp-tools.ts";
import type { SessionScope } from "./sessions.js";

type Menu = (
	index: number | undefined,
	signal: AbortSignal,
) => void | Promise<void>;
type Shell = {
	options: Pick<SessionScope, "project" | "host">;
	present(title: string, choices: string[], choose: Menu): void;
	show(message: string): void;
	editor: { insert(text: string): void };
};
const add =
	'Use /mcp add NAME stdio ["program","argument"] or /mcp add NAME http URL [KEY_ENV].';
const test = "Use /mcp test NAME TOOL followed by a JSON object.";

function parseEndpoint(kind: string, value: string): McpEndpoint {
	if (kind === "stdio") {
		const command = JSON.parse(value);
		if (
			Array.isArray(command) &&
			command.every((part) => typeof part === "string")
		)
			return { command };
	}
	if (kind === "http") {
		const [url, keyEnv, ...rest] = value.split(/\s+/);
		if (url && !rest.length) return keyEnv ? { url, keyEnv } : { url };
	}
	throw new McpError(add);
}

function summary({
	results,
	status,
	replied,
}: Awaited<ReturnType<typeof testOperation>>) {
	const [result] = results;
	if (status === "cancelled")
		return "Stopped. Check the server for any changes.";
	if (status === "invalid")
		return "Check the arguments against the selected schema.";
	if (status === "needs_approval") return "Approval is still needed.";
	if (!result && replied)
		return "The server replied. Check the result before trying again.";
	if (!result)
		return "The result is unconfirmed. Check the server before trying again.";
	switch (result.outcome.kind) {
		case "effect":
			return "The server change was verified.";
		case "value":
			return "The operation returned a verified result.";
		case "failed":
		case "denied":
			return result.outcome.reason;
	}
}

function ask(shell: Shell, signal: AbortSignal, question: string) {
	return new Promise<boolean | undefined>((resolve) => {
		const stop = () => resolve(undefined);
		if (signal.aborted) return stop();
		signal.addEventListener("abort", stop, { once: true });
		shell.present(question, ["Decline", "Allow once"], (index) => {
			signal.removeEventListener("abort", stop);
			resolve(index === undefined ? undefined : index === 1);
		});
	});
}

export function mcpAction<T extends Shell = Shell>(
	config?: (shell: T) => McpOptions,
	authority?: (
		shell: T,
		signal: AbortSignal,
	) => Promise<(McpPolicy & { close(): void | Promise<void> }) | undefined>,
) {
	return {
		name: "/mcp",
		help: "Connect a server, inspect its tools or test an operation.",
		async run(shell: T, argument: string, signal: AbortSignal) {
			const options: McpOptions = config?.(shell) ?? shell.options;
			const settings = mcpSettings(options);

			async function safely(
				active: AbortSignal,
				work: () => void | Promise<void>,
			) {
				try {
					active.throwIfAborted();
					await work();
				} catch (error) {
					shell.show(
						active.aborted
							? "Stopped."
							: error instanceof McpError
								? error.message
								: "Check your MCP settings.",
					);
				}
			}

			function menu(
				title: string,
				choices: string[],
				action: (index: number, active: AbortSignal) => void | Promise<void>,
			) {
				shell.present(title, choices, (index, active) => {
					if (index !== undefined)
						return safely(active, () => action(index, active));
				});
			}

			async function inspect(
				label: string,
				endpoint: McpEndpoint,
				active: AbortSignal,
				reconnect?: McpServer,
			) {
				const { server, tools } = await connectServer(
					options,
					label,
					endpoint,
					active,
					reconnect,
				);
				const heading = `Connected to ${label}. Choose an operation to inspect.`;
				if (!tools.length)
					return shell.show(
						`Connected to ${label}. No operations are available.`,
					);
				menu(
					heading,
					tools.map(({ name }) => name),
					(index) => {
						const tool = tools[index];
						const enabled = server.selected.some(
							(entry) => entry.fingerprint === tool.fingerprint,
						);
						menu(
							`${label} / ${tool.name}`,
							[
								"Inspect argument schema",
								"Test with arguments",
								enabled ? "Remove from /tools" : "Add to /tools",
							],
							(choice) => {
								if (choice === 0) {
									shell.present(
										[tool.description, JSON.stringify(tool.schema, null, 2)]
											.filter(Boolean)
											.join("\n"),
										[],
										() => {},
									);
								} else if (choice === 1) {
									shell.editor.insert(`/mcp test ${label} ${tool.name} `);
									shell.show("Enter arguments as a JSON object.");
								} else {
									settings.select(server, tool, !enabled);
									shell.show(
										enabled
											? "Removed from /tools."
											: "Added to /tools. Review access in /permissions.",
									);
								}
							},
						);
					},
				);
			}

			function select(server: McpServer) {
				menu(
					server.label,
					["Reconnect and list tools", "Remove connection"],
					(index, active) => {
						if (index === 0)
							return inspect(server.label, server.endpoint, active, server);
						settings.remove(server);
						shell.show(`Removed ${server.label}.`);
					},
				);
			}

			await safely(signal, async () => {
				if (!argument.trim()) {
					const servers = settings.list();
					if (!servers.length) return shell.show(add);
					return menu(
						"MCP servers",
						[...servers.map((entry) => entry.label), "Add a server"],
						(index) =>
							servers[index] ? select(servers[index]) : shell.show(add),
					);
				}
				const match = /^(add|test)\s+(\S+)\s+(\S+)\s+(.+)$/u.exec(
					argument.trim(),
				);
				if (!match) return shell.show(argument.startsWith("test") ? test : add);
				const [, action, label, operation, input] = match;
				try {
					if (action === "add")
						return await inspect(
							label,
							parseEndpoint(operation, input),
							signal,
						);
					const args = JSON.parse(input);
					if (!args || typeof args !== "object" || Array.isArray(args))
						return shell.show(test);
					const owner = await authority?.(shell, signal);
					try {
						signal.throwIfAborted();
						const report = await testOperation(
							{
								...options,
								...owner,
								approve:
									options.approve ??
									((_request, active, question) =>
										ask(shell, active, question)),
							},
							label,
							operation,
							args,
							signal,
						);
						shell.show(summary(report));
					} finally {
						await owner?.close();
					}
				} catch (error) {
					if (error instanceof SyntaxError)
						return shell.show(action === "add" ? add : test);
					throw error;
				}
			});
		},
	};
}
