import {
	createHarness,
	protocolVersion,
	type Command,
	type Event,
	type RunState,
} from "@acuo/theseus";
import {
	createDispatcher,
	createRecoverableDispatcher,
	type RecoveryJournal,
	type RecoveryReport,
	type PendingEvent,
	type DispatchReport,
	type ToolHandler,
} from "@acuo/theseus/tools";
import { connectMcpTool, type McpToolOptions } from "@acuo/theseus/mcp";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createDshEngine, type DshOptions } from "@acuo/theseus/dsh";
import {
	createAssignment,
	type AssignmentOptions,
	type AssignmentCommand,
	type AssignmentEvent,
	type Delivery,
} from "@acuo/theseus/assignments";

export async function correct(
	options: AssignmentOptions,
	command: AssignmentCommand,
) {
	const assignment = createAssignment(options);
	const events: AssignmentEvent[] = [];
	for await (const event of assignment.run(command)) {
		if (await assignment.isCurrent(event)) events.push(event);
	}
	const saved: Delivery | undefined = await assignment.retryDelivery(
		command.kind === "correct" ? command.nextRunId : command.runId,
	);
	return { events, saved };
}
const options: DshOptions = { contextTokens: 8192, outputTokens: 1024 };
const engine = createDshEngine(options);
let saved: RunState | undefined;
const handler: ToolHandler = {
	tool: {
		name: "add",
		description: "Add two numbers",
		schema: { type: "object" },
	},
	authorize: (_request, signal) => signal,
	execute(request, { signal, progress }) {
		signal.throwIfAborted();
		progress();
		return { ...request, outcome: { kind: "value", value: 12 } };
	},
};
const dispatcher = createDispatcher({
	store: { load: () => saved },
	handlers: () => [handler],
});
export async function recover(journal: RecoveryJournal, event: PendingEvent) {
	const owner = createRecoverableDispatcher({
		store: { load: () => saved },
		handlers: () => [handler],
		journal,
		read: () => undefined,
		verifyResult: () => false,
	});
	const report: RecoveryReport = await owner.dispatch(event);
	if (report.unresolved)
		await owner.confirm(event, { ...report.unresolved, occurred: true });
	return owner.retryDelivery(event);
}
export async function connect() {
	const transport: McpToolOptions["transport"] = new StdioClientTransport({
		command: "node",
	});
	const connection = await connectMcpTool({
		transport,
		server: "studio",
		tool: "stamp",
		authorize: handler.authorize,
		readResult: (reply) => ({ kind: "value", value: reply.content.length }),
	});
	if (!connection) return;
	const remote: ToolHandler = connection.handler;
	await connection.close();
	return remote.tool;
}
const harness = createHarness({
	engine,
	store: {
		load: () => saved,
		commit(next, expected) {
			if ((saved?.revision ?? 0) !== expected) return false;
			saved = next;
			return true;
		},
	},
	async *model(turn, signal) {
		if (!signal.aborted) yield { kind: "candidate", text: turn.input };
	},
	verifyResult: () => false,
});
const command: Command = {
	version: protocolVersion,
	runId: "run",
	kind: "start",
	input: "Ready",
	instructions: "",
	tools: [],
};
const events: Event[] = [];
for await (const event of harness.run(command)) {
	events.push(event);
	if (event.kind === "calls") {
		const report: DispatchReport = await dispatcher.dispatch(event);
		if (report.status === "complete") {
			const next: Command = {
				...event,
				kind: "results",
				results: report.results,
			};
			for await (const reply of harness.run(next)) events.push(reply);
		}
	}
}
