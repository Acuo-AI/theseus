#!/usr/bin/env node
import { readFileSync } from "node:fs";
import type { CliCommand } from "./commands.ts";

const commands: CliCommand[] = [];

try {
	const { route } = await import("./commands.ts");
	const { version } = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	);
	process.exitCode = await route(process.argv.slice(2), commands, version);
} catch {
	console.error(
		"Theseus couldn't start. Check the local installation and try again.",
	);
	process.exitCode = 1;
}
