import { projectRoot } from "./file-paths.ts";
import { activeInspection } from "./inspection.ts";
import { commandEnvironment } from "./process-environment.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Tool, ToolResult } from "./index.js";
import type { ManagedTool } from "./permissions.js";
import { emptyObservation, runChild } from "./process-child.ts";
import type { ProcessOutput } from "./process-child.js";
import { describeCommand, errors, selectCommand } from "./process-command.ts";
import type { Invocation } from "./process-command.js";
import { processRecords } from "./process-records.ts";
import type { Change, Observation } from "./process-records.js";
import type { ToolRequest } from "./tools.js";

export type { ProcessOutput, Invocation };

export type ConfirmedChange = ToolRequest & { receipt: Change };

export interface ProcessOptions {
	project?: string;
	directory?: string;
	host?: string;
	env?: NodeJS.ProcessEnv;
	credentialNames?: Iterable<string> | (() => Iterable<string>);
	access?(invocation?: Invocation): ReturnType<ManagedTool["access"]>;
	onOutput?(event: ProcessOutput): void;
	lookupChange?(
		request: ToolRequest,
	): ConfirmedChange | undefined | Promise<ConfirmedChange | undefined>;
}

const name = "run_command";
const title = "Run a local command";

function definition(): Tool {
	return {
		name,
		description:
			"Run one local executable with literal arguments in a working directory. To use a shell, specify the interpreter and its arguments explicitly. A successful exit alone does not verify a change.",
		schema: {
			type: "object",
			properties: {
				executable: { type: "string", minLength: 1 },
				args: { type: "array", items: { type: "string" }, writeOnly: true },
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

export function processTitle(tool: Tool) {
	if (tool.name === name && isDeepStrictEqual(tool, definition())) return title;
}

export function processDiagnostic(
	result: ToolResult,
	report?: ReturnType<typeof processTool>["report"],
) {
	const { call, outcome } = result;
	if (call.name !== name) return;
	if (outcome.kind === "effect") {
		const actual = report?.(result);
		if (!actual) return;
		if (outcome.receipt.stopped) return errors.stopped;
		if (actual.exitCode === null) return errors.interrupted;
		if (actual.exitCode !== 0)
			return `The command exited with code ${actual.exitCode}.`;
		if (outcome.receipt.outputError) return errors.output;
		return;
	}
	if (outcome.kind !== "failed") return;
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
	if (change)
		return {
			kind: "effect",
			receipt: {
				change,
				exitCode,
				signal,
				stopped,
				...(outputError ? { outputError } : {}),
			},
		};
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
	host,
	env = process.env,
	credentialNames = [],
	access = () => "ask",
	onOutput,
	lookupChange,
}: ProcessOptions = {}) {
	const root = projectRoot(project);
	const source = { ...env };
	const protectedNames = new Set<string>();
	function environment() {
		const names =
			typeof credentialNames === "function"
				? credentialNames()
				: credentialNames;
		for (const key of names) protectedNames.add(key.toUpperCase());
		return commandEnvironment(source, protectedNames);
	}
	const records = processRecords(root, directory, host, outcome);
	const selections = new WeakMap<
		ToolRequest,
		ReturnType<typeof selectCommand>
	>();
	function selection(request: ToolRequest) {
		let selected = selections.get(request);
		if (!selected) {
			selected = selectCommand(request, root, environment().env);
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

	function read(request: ToolRequest) {
		const result = records.read(request);
		if (
			lookupChange &&
			result &&
			result.outcome.kind !== "effect" &&
			records.record(request)?.started
		)
			return;
		return result;
	}

	const tool: ManagedTool = {
		title,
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
				const { env, protectedValues } = environment();
				if (!records.reserve(request)) return records.read(request);
				if (
					!permitted() ||
					signal.aborted ||
					!isDeepStrictEqual(target, selectCommand(request, root, env))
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
					env,
					protectedValues,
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
		read,
		async lookup(request) {
			const stored = read(request);
			if (stored) return stored;
			const observation = records.record(request);
			if (observation) return complete(request, observation);
		},
		verifyResult(result) {
			const verified = records.verifyResult(result);
			if (verified && result.outcome.kind === "value")
				activeInspection()?.verified(result, "command");
			return verified;
		},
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
