import { reportText } from "./terminal-view.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
	lastRequest,
	measurements,
	type InspectionScope,
} from "./inspection-store.ts";
import { describeRun, describeUsage } from "./inspection-view.ts";
import { exitStatus } from "./output.ts";

type Shell = {
	options: InspectionScope;
	session?: { id: string };
	present(title: string, choices: string[], select: () => void): void;
	show(message: string): void;
};

const unreadable =
	"Couldn't read the saved measurements. Check the project and session storage.";

export const inspectionActions = [
	{
		name: "/inspect",
		help: "See the last request's results, timing and usage.",
	},
	{ name: "/usage", help: "See usage for this conversation." },
].map(({ name, help }) => ({
	name,
	help,
	run(shell: Shell, argument: string) {
		if (argument) return shell.show(`Use ${name} on its own.`);
		if (!shell.session) return shell.show("Open a conversation first.");
		const scope = { ...shell.options, session: shell.session.id };
		try {
			const report =
				name === "/inspect"
					? describeRun(lastRequest(scope))
					: describeUsage(measurements(scope));
			shell.present(report, [], () => {});
		} catch {
			shell.show(unreadable);
		}
	},
}));

function parse(args: string[], scope: InspectionScope) {
	try {
		const { values, positionals, tokens } = parseArgs({
			args,
			allowPositionals: true,
			tokens: true,
			options: { last: { type: "boolean" }, project: { type: "string" } },
		});
		const flags = tokens.filter((token) => token.kind === "option");
		if (
			!values.last ||
			flags.length !== new Set(flags.map((flag) => flag.name)).size
		)
			return;
		if (positionals.length) {
			if (
				values.project !== undefined ||
				positionals.length !== 1 ||
				positionals[0] !== "notebook"
			)
				return;
			const directory = join(homedir(), ".theseus", "notebook");
			return { directory, project: directory };
		}
		if (values.project !== undefined && !values.project.trim()) return;
		return { ...scope, project: values.project ?? scope.project };
	} catch {
		return;
	}
}

export function inspectCommand(
	args: string[],
	output: Pick<Console, "log" | "error"> = console,
	scope: InspectionScope = {},
) {
	const selected = parse(args, scope);
	if (!selected) {
		output.error(
			"Use theseus inspect --last [--project path] or theseus inspect --last notebook.",
		);
		return exitStatus.invalid;
	}
	try {
		const text = describeRun(lastRequest(selected));
		output.log(output === console ? reportText(text) : text);
		return exitStatus.answered;
	} catch {
		output.error(unreadable);
		return exitStatus.configuration;
	}
}
