import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";
import {
	agent,
	ndJsonStream,
	PROTOCOL_VERSION,
	RequestError,
	type AgentContext,
	type SessionConfigOption,
	type SessionUpdate,
	type PromptResponse,
} from "@agentclientprotocol/sdk";
import {
	openConversation,
	perform,
	ConnectionError,
	SetupError,
	type Conversation,
} from "./client.ts";
import { connections } from "./connections.ts";
import { fileSpace } from "./file-paths.ts";
import type { ToolResult } from "./index.ts";
import type { Usage } from "./inspection-record.ts";
import { requestMeasurement } from "./inspection-store.ts";
import { modelRequest, reportedUsage } from "./inspection-view.ts";
import {
	actionText,
	exitStatus,
	inputFor,
	messages,
	reviewTarget,
	type Evidence,
} from "./output.ts";
import { processDiagnostic } from "./processes.ts";
import type { Connection } from "./provider.ts";
import { observe } from "./run.ts";

type Session = {
	conversation: Conversation;
	project: string;
	currentProject(): boolean;
	models: Map<string, Connection>;
	model?: string;
	active?: { controller: AbortController; task: Promise<PromptResponse> };
};

function invalid(message: string): never {
	throw RequestError.invalidParams(undefined, message);
}

function failure(error: unknown) {
	if (error instanceof RequestError) return error;
	return new RequestError(
		-32603,
		error instanceof ConnectionError || error instanceof SetupError
			? error.message
			: messages.failed,
	);
}

function config(session: Session): SessionConfigOption[] {
	const options = Array.from(session.models, ([value, profile]) => ({
		value,
		name: profile.model + " (" + profile.name + ")",
	}));
	const select = "Choose a model";
	if (!session.model) options.unshift({ value: select, name: select });
	return [
		{
			id: "model",
			category: "model",
			type: "select",
			name: "Model",
			currentValue: session.model ?? select,
			options,
		},
	];
}

function selectModel(session: Session, value: unknown) {
	if (session.active) invalid("Wait for the current reply or cancel it first.");
	if (typeof value !== "string" || !session.models.has(value)) {
		session.model = undefined;
		invalid("Select a model from the saved connections.");
	}
	session.model = value;
}

function newSession(project: string): Session {
	if (!isAbsolute(project)) invalid("Choose an absolute project path.");
	try {
		if (!statSync(project).isDirectory()) invalid("Choose a project folder.");
		const { currentProject } = fileSpace({ project });
		const profiles = connections().list();
		if (!profiles.length) invalid("Connect a model in Theseus first.");
		const models = new Map<string, Connection>();
		for (const profile of profiles) {
			const id = profiles.some(
				(p) => p.model === profile.model && p.name !== profile.name,
			)
				? profile.model + " (" + profile.name + ")"
				: profile.model;
			models.set(id, profile);
		}
		return {
			project,
			currentProject,
			models,
			conversation: openConversation({ project }),
		};
	} catch (error) {
		if (error instanceof ConnectionError || error instanceof RequestError)
			throw failure(error);
		invalid("Check the project folder and access to saved conversations.");
	}
}

function counts(project: string, session: string, run: string) {
	const report = requestMeasurement({ project, session }, run);
	if (!report || report.partial) return;
	const requests = report.requests.filter(modelRequest).map(reportedUsage);
	if (!requests.length) return;
	function sum(name: keyof Usage) {
		let total = 0;
		for (const request of requests) {
			const value = request[name];
			if (value === undefined) return;
			total += value;
		}
		if (Number.isSafeInteger(total)) return total;
	}
	const inputTokens = sum("inputTokens");
	const outputTokens = sum("outputTokens");
	const used = requests.at(-1)?.totalTokens;
	const totalTokens = sum("totalTokens");
	if (
		inputTokens === undefined ||
		outputTokens === undefined ||
		totalTokens === undefined
	)
		return { used };
	const usage = {
		inputTokens,
		outputTokens,
		totalTokens,
		cachedReadTokens: sum("cachedTokens"),
		cachedWriteTokens: sum("cacheWriteTokens"),
		thoughtTokens: sum("reasoningTokens"),
	};
	return { used, usage };
}

async function turn(
	client: AgentContext,
	session: Session,
	connection: Connection,
	input: string,
	signal: AbortSignal,
	unattended: boolean,
	interactive: boolean,
): Promise<PromptResponse> {
	const { project, conversation } = session;
	const sessionId = conversation.id;
	const evidence: Evidence = { results: [], expected: [] };
	const view = observe(evidence);
	const calls = new Map<string, string>();
	const update = (update: SessionUpdate) =>
		client.notify("session/update", { sessionId, update });
	const message = (text: string) =>
		update({
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text },
		});
	async function result(item: ToolResult) {
		const toolCallId = calls.get(item.call.id);
		if (!toolCallId) return;
		calls.delete(item.call.id);
		const diagnostic = processDiagnostic(item, evidence.command);
		const command = evidence.command?.(item);
		const failed =
			diagnostic ||
			item.outcome.kind === "failed" ||
			item.outcome.kind === "denied";
		const text =
			diagnostic ??
			(item.outcome.kind === "denied" ? messages.denied : undefined);
		await update({
			sessionUpdate: "tool_call_update",
			toolCallId,
			status: failed ? "failed" : "completed",
			...(text
				? { content: [{ type: "content", content: { type: "text", text } }] }
				: {}),
			...(command
				? { rawOutput: { exitCode: command.exitCode, signal: command.signal } }
				: {}),
		});
	}
	let completed: Awaited<ReturnType<typeof perform>> | undefined;
	let failureReason: unknown;
	let run: string | undefined;
	try {
		completed = await perform({
			options: { project, selection: { connection }, unattended },
			session: conversation,
			replacePrompt: conversation.canReplacePrompt(),
			signal,
			input,
			evidence,
			onDispatch: view.dispatch,
			async onEvent(event) {
				run ??= event.runId;
				view.event(event);
				switch (event.kind) {
					case "calls":
					case "resumed":
						for (const call of event.kind === "calls"
							? event.calls
							: event.pending) {
							const toolCallId = randomUUID();
							calls.set(call.id, toolCallId);
							const label = view.approval({ runId: event.runId, call });
							await update({
								sessionUpdate: "tool_call",
								toolCallId,
								title: label ? actionText(label) : "Run a tool",
								status: "in_progress",
							});
						}
						break;
					case "accepted":
						for (const item of event.results) await result(item);
						break;
				}
			},
			async approve(request, pending, target) {
				if (!interactive) return;
				const toolCallId = calls.get(request.call.id);
				const label = target
					? reviewTarget(target, request.call)
					: view.approval(request);
				if (!label || !toolCallId) return;
				const choice = await client
					.request(
						"session/request_permission",
						{
							sessionId,
							toolCall: { toolCallId, title: actionText(label) },
							options: [
								{ optionId: "allow", kind: "allow_once", name: "Allow once" },
								{ optionId: "deny", kind: "reject_once", name: "Decline" },
							],
						},
						{ cancellationSignal: pending, stopWaitingOnCancel: true },
					)
					.catch(() => undefined);
				if (pending.aborted || !choice) return;
				if (choice.outcome.outcome === "cancelled") {
					session.active?.controller.abort();
					return;
				}
				return choice.outcome.optionId === "allow";
			},
		});
	} catch (error) {
		failureReason = error;
	}
	const outcome = view.finish(completed, signal.aborted, conversation);
	for (const item of evidence.results) await result(item);
	for (const toolCallId of calls.values())
		await update({
			sessionUpdate: "tool_call_update",
			toolCallId,
			status: "failed",
		});
	let totals: ReturnType<typeof counts>;
	if (run) {
		try {
			totals = counts(project, sessionId, run);
		} catch {
			totals = undefined;
		}
	}
	if (totals?.used !== undefined)
		await update({
			sessionUpdate: "usage_update",
			used: totals.used,
			size: connection.contextTokens,
		});
	const usage = totals?.usage ? { usage: totals.usage } : {};
	if (outcome.outcome === "cancelled")
		return { stopReason: "cancelled", ...usage };
	if (failureReason) throw failure(failureReason);
	if (outcome.outcome === "answered") {
		await message(outcome.answer);
		return { stopReason: "end_turn", ...usage };
	}
	if (outcome.outcome === "denied") {
		await message(outcome.message);
		return { stopReason: "refusal", ...usage };
	}
	throw new RequestError(-32603, outcome.message);
}

export async function acp(args: string[], version: string) {
	const unattended = args[0] === "--unattended";
	if (args.length !== (unattended ? 1 : 0)) {
		console.error("Use theseus acp [--unattended].");
		return exitStatus.invalid;
	}
	const sessions = new Map<string, Session>();
	async function close(session: Session) {
		if (session.active) {
			session.active.controller.abort();
			await Promise.allSettled([session.active.task]);
		}
		if (sessions.delete(session.conversation.id)) session.conversation.close();
	}
	let grant = unattended;
	function get(id: string) {
		const session = sessions.get(id);
		if (!session) throw RequestError.sessionNotFound(id);
		return session;
	}
	const app = agent()
		.onRequest("initialize", () => ({
			protocolVersion: PROTOCOL_VERSION,
			agentInfo: { name: "theseus", version },
			agentCapabilities: { sessionCapabilities: { close: {} } },
			authMethods: [],
		}))
		.onRequest("session/new", ({ params }) => {
			if (params.mcpServers.length)
				invalid("Configure connected tools in Theseus first.");
			const session = newSession(params.cwd);
			try {
				const choices =
					params.configOptions?.filter(
						(option) => option.configId === "model",
					) ?? [];
				if (choices.length > 1) invalid("Choose one model for this session.");
				if (choices[0]) selectModel(session, choices[0].value);
				const sessionId = session.conversation.id;
				sessions.set(sessionId, session);
				return { sessionId, configOptions: config(session) };
			} catch (error) {
				session.conversation.close();
				throw error;
			}
		})
		.onRequest("session/set_config_option", ({ params }) => {
			const session = get(params.sessionId);
			if (params.configId !== "model") invalid("Choose the model setting.");
			selectModel(session, params.value);
			return { configOptions: config(session) };
		})
		.onRequest("session/prompt", async ({ params, client, signal }) => {
			const session = get(params.sessionId);
			if (session.active)
				invalid("Wait for the current reply or cancel it first.");
			const model = session.model && session.models.get(session.model);
			if (!model) invalid("Select a saved model before sending a prompt.");
			const text = params.prompt
				.map((block) => {
					if (block.type !== "text") invalid("Send a text prompt.");
					return block.text;
				})
				.join("");
			const request = inputFor(text, "");
			if (!request) invalid("Enter a prompt.");
			if (
				session.conversation.pendingSettings() &&
				!session.conversation.canReplacePrompt()
			)
				invalid(
					"Use theseus resume in this project to finish the pending request.",
				);
			try {
				if (!session.currentProject()) throw new Error();
			} catch {
				invalid("The project folder changed. Open a new session.");
			}
			const controller = new AbortController();
			const allow = grant;
			grant = false;
			const task = turn(
				client,
				session,
				model,
				request.input,
				AbortSignal.any([controller.signal, signal]),
				allow,
				!unattended,
			);
			session.active = { controller, task };
			try {
				return await task;
			} catch (error) {
				throw failure(error);
			} finally {
				delete session.active;
			}
		})
		.onNotification("session/cancel", ({ params }) =>
			sessions.get(params.sessionId)?.active?.controller.abort(),
		)
		.onRequest("session/close", ({ params }) => close(get(params.sessionId)));
	const stream = ndJsonStream(
		Writable.toWeb(process.stdout),
		Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
	);
	const channel = app.connect(stream);
	const stop = () => channel.close();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		await channel.closed;
	} finally {
		await Promise.all(Array.from(sessions.values(), close));
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
	}
	return 0;
}
