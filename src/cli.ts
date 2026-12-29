#!/usr/bin/env node
import { readFileSync } from "node:fs";
import type { CliCommand } from "./commands.ts";

let version: string;
const commands: CliCommand[] = [
	{
		name: "acp",
		usage: "acp [--unattended]",
		summary:
			"Connect an Agent Client Protocol client over standard input and output.",
		run: async (args) => (await import("./acp.ts")).acp(args, version),
	},
	{
		name: "doctor",
		usage: "doctor [--host file] [--model name] [--project folder]",
		summary: "Check the installation, storage and connections.",
		run: async (args) => (await import("./doctor.ts")).doctor(args),
	},
	{
		name: "",
		usage: "[--host file] [--model name] [--project folder]",
		summary: "Start a conversation.",
		run: async (args) => (await import("./terminal.ts")).terminal(args, false),
	},
	{
		name: "inspect",
		usage: "inspect --last [--project folder | notebook]",
		summary: "Show the last request's results, timing and usage.",
		run: async (args) =>
			(await import("./inspection-command.ts")).inspectCommand(args),
	},
	{
		name: "demo",
		usage: "demo [--recovery saved|lookup|missing] [--model name]",
		summary: "Try the notebook offline or with a saved model.",
		run: async (args) => (await import("./notebook-command.ts")).notebook(args),
	},
	{
		name: "resume",
		usage: "resume [name] [--host file] [--model name] [--project folder]",
		summary:
			"Return to a conversation or use theseus resume notebook for the demo.",
		run: async (args) =>
			args.length === 1 && args[0] === "notebook"
				? (await import("./notebook-command.ts")).notebook([], true)
				: (await import("./terminal.ts")).terminal(args, true),
	},
	{
		name: "run",
		usage:
			"run [--host path | --unattended] [--model name] [--project folder] [--attach file] [--format text|json|jsonl] [prompt]",
		summary:
			"Ask a question or pipe a request. --unattended permits project files and commands for one run in an isolated workspace.",
		run: async (args) => (await import("./run.ts")).run(args),
	},
];

try {
	const { route } = await import("./commands.ts");
	version = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	).version;
	process.exitCode = await route(process.argv.slice(2), commands, version);
} catch {
	const diagnostic = process.argv[2] === "doctor";
	console.error(
		diagnostic
			? "The Theseus package is missing or incomplete. Restore the pinned preview with npm ci --ignore-scripts."
			: "Theseus couldn't start. Check the local installation and try again.",
	);
	process.exitCode = diagnostic ? 3 : 1;
}
