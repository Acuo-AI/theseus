import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Tool, ToolResult } from "./index.js";
import type { ManagedTool } from "./permissions.js";
import {
	emptyObservation,
	runChild,
	type ProcessOutput,
} from "./process-child.ts";
import {
	describeCommand,
	errors,
	selectCommand,
	type Invocation,
} from "./process-command.ts";
import {
	processRecords,
	type Change,
	type Observation,
} from "./process-records.ts";
import type { ToolRequest } from "./tools.js";

export type { ProcessOutput, Invocation };

export type ConfirmedChange = ToolRequest & { receipt: Change };

export interface ProcessOptions {
	project?: string;
	directory?: string;
	env?: NodeJS.ProcessEnv;
	credentialNames?: Iterable<string>;
	access?(invocation?: Invocation): ReturnType<ManagedTool["access"]>;
	onOutput?(event: ProcessOutput): void;
	lookupChange?(
		request: ToolRequest,
	): ConfirmedChange | undefined | Promise<ConfirmedChange | undefined>;
}

const name = "run_command";

function commandEnvironment(
	env: NodeJS.ProcessEnv,
	credentialNames: Iterable<string>,
) {
	const privateNames = new Set(
		Array.from(credentialNames, (key) => key.toUpperCase()),
	);
	const secret =
		/(?:^|[^a-z0-9])(?:api_?key|auth(?:orization|_?token)?|access_?key|bearer|token|password|passwd|credentials?|private_?key|secret|session_?(?:id|key)|cookies?)(?:[^a-z0-9]|$)/i;
	return Object.fromEntries(
		Object.entries(env).filter(
			([key, value]) =>
				value !== undefined &&
				!privateNames.has(key.toUpperCase()) &&
				!secret.test(key) &&
				!/^[a-z][a-z0-9+.-]*:\/\/[^/\s]*:[^/\s]*@/i.test(value),
		),
	);
}

function definition(): Tool {
	return {
		name,
		description:
			"Run one local executable with literal arguments in a working directory. To use a shell, specify the interpreter and its arguments explicitly. A successful exit alone does not verify a change.",
		schema: {
			type: "object",
			properties: {
				executable: { type: "string", minLength: 1 },
				args: { type: "array", items: { type: "string" } },
				cwd: {
					type: "string",
					minLength: 1,
					description:
						"Working directory, relative to the project or absolute. Defaults to the project.",
				},
			},
			required: ["executable"],
			additionalProperties: false,
		},
	};
}

export function processDiagnostic({ call, outcome }: ToolResult) {
	if (call.name !== name || outcome.kind !== "failed") return;
	if (
		Object.values(errors).includes(outcome.reason) ||
		/^The command exited with code -?\d+\.$/.test(outcome.reason)
	)
		return outcome.reason;
}

function outcome(
	observation: Observation,
	change?: Change,
): ToolResult["outcome"] {
	const { started, stopped, exitCode, signal, stdout, stderr, outputError } =
		observation;
	if (!started) return { kind: "failed", reason: errors.command };
	if (change && (stopped || exitCode === 0))
		return { kind: "effect", receipt: { change, exitCode, signal, stopped } };
	if (stopped) return { kind: "failed", reason: errors.stopped };
	if (exitCode === null) return { kind: "failed", reason: errors.interrupted };
	if (exitCode !== 0)
		return {
			kind: "failed",
			reason: `The command exited with code ${exitCode}.`,
		};
	if (outputError) return { kind: "failed", reason: errors.output };
	return { kind: "value", value: { exitCode, stdout, stderr } };
}

export function processTool({
	project = process.cwd(),
	directory = join(homedir(), ".theseus"),
	env = process.env,
	credentialNames = [],
	access = () => "ask",
	onOutput,
	lookupChange,
}: ProcessOptions = {}) {
	const root = realpathSync.native(project);
	const environment = commandEnvironment(env, credentialNames);
	const records = processRecords(root, directory);
	const selections = new WeakMap<
		ToolRequest,
		ReturnType<typeof selectCommand>
	>();
	function selection(request: ToolRequest) {
		let selected = selections.get(request);
		if (!selected) {
			selected = selectCommand(request, root, environment);
			selections.set(request, selected);
		}
		return selected;
	}

	async function complete(request: ToolRequest, observation: Observation) {
		const proof = observation.started
			? await lookupChange?.(structuredClone(request))
			: undefined;
		const change = proof?.receipt;
		if (
			proof !== undefined &&
			(!proof ||
				proof.runId !== request.runId ||
				!isDeepStrictEqual(proof.call, request.call) ||
				!change ||
				typeof change !== "object" ||
				Array.isArray(change) ||
				!Object.keys(change).length ||
				!isDeepStrictEqual(change, JSON.parse(JSON.stringify(change))))
		)
			return;
		return records.finish(request, outcome(observation, change), change);
	}

	const tool: ManagedTool = {
		title: "Run a local command",
		access: (request) => access(request && selection(request).invocation),
		describe: (request) => describeCommand(selection(request)),
		handler: {
			tool: definition(),
			authorize(request, signal) {
				selection(request);
				return signal;
			},
			async execute(request, { permitted, signal, progress }) {
				const target = selection(request);
				if (!records.reserve(request)) return records.read(request);
				if (
					!permitted() ||
					signal.aborted ||
					!isDeepStrictEqual(target, selectCommand(request, root, environment))
				) {
					return records.finish(
						request,
						{
							kind: "denied",
							reason: "Permission denied",
						},
						undefined,
						emptyObservation(),
					);
				}
				if (!target.invocation || target.error) {
					return records.finish(
						request,
						{
							kind: "failed",
							reason: target.error ?? errors.input,
						},
						undefined,
						emptyObservation(),
					);
				}
				const observation = await runChild(
					target.invocation,
					environment,
					signal,
					(event) => {
						progress();
						return onOutput?.(event);
					},
				);
				if (!records.observe(request, observation))
					return records.read(request);
				return complete(request, observation);
			},
		},
		read: records.read,
		async lookup(request) {
			const stored = records.read(request);
			if (stored) return stored;
			const observation = records.record(request);
			if (observation) return complete(request, observation);
		},
		verifyResult: records.verifyResult,
	};
	function report(result: ToolResult) {
		if (result.call.name !== name || !records.verifyResult(result)) return;
		const saved = records.record(result);
		if (!saved?.started) return;
		const { exitCode, signal, stdout, stderr } = saved;
		return { exitCode, ...(signal ? { signal } : {}), stdout, stderr };
	}

	return { ...tool, record: records.record, report };
}
