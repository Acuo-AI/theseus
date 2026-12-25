import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { connections } from "./connections.ts";
import type { HostOptions } from "./host.js";
import type { Evidence } from "./output.js";
import { type ProcessOptions, processTool } from "./processes.ts";

export function serverKeys(directory = join(homedir(), ".theseus")) {
	const file = join(directory, "mcp.sqlite");
	if (!existsSync(file)) return [];
	const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
	try {
		return db
			.prepare(
				"SELECT DISTINCT json_extract(config, '$.endpoint.keyEnv') AS name FROM servers",
			)
			.all()
			.flatMap(({ name }) => (typeof name === "string" ? [name] : []));
	} finally {
		db.close();
	}
}

export type CommandClient = {
	onOutput?: ProcessOptions["onOutput"];
	evidence?: Evidence;
};

export function localCommands(
	scope: Pick<ProcessOptions, "project" | "host">,
	active: ReadonlySet<string>,
	{ onOutput, evidence }: CommandClient = {},
): NonNullable<HostOptions["localCommand"]> {
	const directory = join(homedir(), ".theseus");
	return (policy) => {
		const command = processTool({
			...scope,
			directory,
			access: policy?.access,
			lookupChange: policy?.lookupChange,
			onOutput,
			credentialNames: () => [
				"THESEUS_SEARCH_KEY",
				"THESEUS_SEARCH_URL",
				...active,
				...connections({ directory })
					.list()
					.flatMap((profile) => (profile.keyEnv ? [profile.keyEnv] : [])),
				...serverKeys(directory),
			],
		});
		if (evidence) evidence.command = command.report;
		return command;
	};
}
