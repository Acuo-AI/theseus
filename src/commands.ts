export const exitStatus = {
	answered: 0,
	failed: 1,
	invalid: 2,
	configuration: 3,
	needs_approval: 4,
	denied: 5,
	unresolved: 6,
	cancelled: 130,
};

export interface CliCommand {
	name: string;
	usage: string;
	summary: string;
	run(args: string[]): number | Promise<number>;
}

export async function route(
	args: string[],
	commands: readonly CliCommand[],
	version: string,
	output: Pick<Console, "log" | "error"> = console,
): Promise<number> {
	const describe = (command: CliCommand) =>
		`  theseus ${command.usage}  ${command.summary}`;
	const help = [
		`Theseus ${version}`,
		"",
		"Usage  theseus [command]",
		"",
		...commands.map(describe),
		"  theseus --help  List the available commands. Also accepts -h or help.",
	].join("\n");
	const invalid = () => {
		output.error(`Unrecognized command or option.\n\n${help}`);
		return 2;
	};
	const [name, ...rest] = args;
	if (name === "") return invalid();
	const helpFlag = (value: string) => value === "--help" || value === "-h";
	if (name === "help" || helpFlag(name)) {
		if (rest.length) return invalid();
		output.log(help);
		return 0;
	}
	const startup = !args.length || name.startsWith("-");
	const command = commands.find((item) => item.name === (startup ? "" : name));
	if (!command) {
		if (args.length) return invalid();
		output.log(help);
		return 0;
	}
	if (!startup && rest.length === 1 && helpFlag(rest[0])) {
		output.log(describe(command));
		return 0;
	}
	return command.run(startup ? args : rest);
}
