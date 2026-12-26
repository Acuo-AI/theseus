import {
	createHarness,
	protocolVersion,
	type Adapters,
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
import {
	createFileReader,
	selectTools,
	type Selection,
	type FileReaderOptions,
} from "@acuo/theseus/selection";
import { connectMcpTool, type McpToolOptions } from "@acuo/theseus/mcp";
import {
	openSession,
	listSessions,
	type WorkerOptions,
} from "@acuo/theseus/sessions";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createEngine, type EngineOptions } from "@acuo/theseus/engine";
import {
	loadHost,
	runHost,
	type Host,
	type HostOptions,
	type Maintenance,
	type MaintenanceReport,
	type ManagedTool,
} from "@acuo/theseus/host";
import {
	createAssignment,
	type AssignmentOptions,
	type AssignmentCommand,
	type AssignmentEvent,
	type ChecklistOptions,
	type ChecklistStep,
	type Delivery,
} from "@acuo/theseus/assignments";

export function plannedWork(
	options: AssignmentOptions,
	steps: ChecklistStep[],
) {
	const checklist: ChecklistOptions = {
		placement: "recorded",
		steps: (_input, current) => (current.length ? current : steps),
	};
	return createAssignment({ ...options, checklist });
}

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

const options: EngineOptions = { contextTokens: 8192, outputTokens: 1024 };
const engine = createEngine(options);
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
export function manage({ manageTools }: HostOptions, journal: RecoveryJournal) {
	const tool: ManagedTool = {
		handler,
		title: "Add two numbers",
		access: () => "allowed",
		describe: ({ call }) =>
			`Add ${call.arguments.left} and ${call.arguments.right}?`,
		read: () => undefined,
		verifyResult: () => false,
	};
	const policy = manageTools?.(() => [tool]);
	if (!policy) return;
	const store = { load: () => saved };
	return {
		inventory: policy.inventory(),
		ordinary: createDispatcher({ store, ...policy }),
		recovery: createRecoverableDispatcher({ store, journal, ...policy }),
	};
}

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
export function mcp({ mcpTools }: HostOptions) {
	return mcpTools?.({
		access: ({ label, operation }, request) =>
			label === "art" &&
			operation === "stamp" &&
			(!request || request.call.arguments.color === "teal")
				? "ask"
				: "denied",
	});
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
export function configured(adapters: Adapters, options: Selection) {
	return createHarness(selectTools(adapters, () => options));
}

export function files(adapters: Adapters, options: FileReaderOptions) {
	const reader = createFileReader(options);
	const model = reader.model(adapters.model);
	const { store } = adapters;
	const dispatcher = createDispatcher({ ...reader, store });
	const harness = createHarness({
		...adapters,
		model,
		verifyResult: reader.verifyResult,
	});
	return { dispatcher, harness } satisfies Host;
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
export async function useHost(file?: string) {
	const options: HostOptions = {
		approve: ({ call }, signal) => call.name === "add" && !signal.aborted,
	};
	const host: Host = file
		? await loadHost(file, options)
		: { harness, dispatcher };
	return runHost(
		host,
		{ kind: "start", runId: "consumer", input: "Add" },
		{
			onEvent(event) {
				events.push(event);
			},
		},
	);
}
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

export async function reopen(project: string) {
	const [saved] = listSessions({ project });
	const session = openSession({ project, id: saved?.id });
	try {
		const journal: RecoveryJournal = session.journal;
		const state: RunState | undefined = await session.current();
		if (state) return journal.load(state.runId, state.results.length);
		return session.history();
	} finally {
		session.close();
	}
}

export async function withTitle(host: Host, reports: MaintenanceReport[]) {
	const title: Maintenance = {
		owner: "reply",
		after: "start",
		purpose: "title",
		authorize: (_, signal) => signal,
		run(_, { signal, reportUsage }) {
			signal.throwIfAborted();
			reportUsage({ totalTokens: 4, cacheWriteTokens: 2, uncachedTokens: 1 });
		},
	};
	return runHost(
		{ ...host, maintenance: [title] },
		{ kind: "start", runId: "title", input: "Read the order." },
		{
			onMaintenance(report) {
				reports.push(report);
			},
		},
	);
}

export async function resumeWorker(
	session: ReturnType<typeof openSession>,
	parent: ReturnType<typeof openSession>,
	options: WorkerOptions,
	access: AbortSignal,
) {
	const worker = session.worker(options);
	for await (const reply of worker.resume()) {
		if (reply.kind === "saved" || reply.kind === "candidate") {
			return worker.handoff(parent, reply, undefined, ({ answer }) => ({
				access,
				outcome: { kind: "value", value: answer },
			}));
		}
	}
}
