import {
	accessSync,
	constants,
	lstatSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { moved, projects } from "./first-launch.ts";
import { exitStatus } from "./commands.ts";

const reinstall = "Restore the pinned preview with npm ci --ignore-scripts.";
const missing = "The Theseus package is missing or incomplete.";
const incompatible = "The Theseus package doesn't match the installed command.";

export function installation(
	command = process.argv[1],
	root = fileURLToPath(new URL("../", import.meta.url)),
) {
	let manifest: {
		name?: string;
		version?: string;
		bin?: { theseus?: string };
	};
	try {
		manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	} catch {
		throw new Error(missing);
	}
	if (
		manifest?.name !== "@acuo/theseus" ||
		manifest?.bin?.theseus !== ".build/cli.js" ||
		typeof manifest.version !== "string" ||
		!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(manifest.version)
	)
		throw new Error(incompatible);
	let executable: string;
	try {
		executable = realpathSync(join(root, manifest.bin.theseus));
		accessSync(executable, constants.R_OK);
		for (const name of [
			"index",
			"terminal",
			"run",
			"notebook-command",
			"inspection-command",
		]) {
			const path = join(root, ".build", `${name}.js`);
			if (!statSync(path).isFile()) throw new Error();
			accessSync(path, constants.R_OK);
		}
	} catch {
		throw new Error(missing);
	}
	if (realpathSync(command) !== executable) throw new Error(incompatible);
	const modules = resolve(root, "../..");
	if (basename(modules) === "node_modules") {
		for (const lock of [
			join(dirname(modules), "package-lock.json"),
			join(modules, ".package-lock.json"),
		]) {
			if (!present(lock)) continue;
			const installed = JSON.parse(readFileSync(lock, "utf8"));
			const pin = installed?.packages?.["node_modules/@acuo/theseus"];
			if (pin?.version !== undefined && pin.version !== manifest.version)
				throw new Error(incompatible);
		}
	}
	return manifest.version;
}

function present(path: string) {
	try {
		return lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

export function checkSessions(path: string) {
	let parent = path;
	while (!present(parent)) {
		const next = dirname(parent);
		if (next === parent) throw new Error();
		parent = next;
	}
	if (!statSync(parent).isDirectory()) throw new Error();
	accessSync(parent, constants.R_OK | constants.W_OK | constants.X_OK);
	if (path !== parent) return;
	const file = join(path, "sessions.sqlite");
	if (!present(file)) return;
	if (!statSync(file).isFile()) throw new Error();
	accessSync(file, constants.R_OK | constants.W_OK);
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const tables = new Set(
			db
				.prepare("SELECT name FROM sqlite_schema WHERE type='table'")
				.all()
				.map((row) => row.name),
		);
		const columns = db.prepare("SELECT name FROM pragma_table_info(?)");
		for (const [table, required] of Object.entries({
			turns: "position session run title external state",
			activity: "session run approval changes",
			requests: "session run settings",
			journal: "session run offset record",
			summaries: "session run revision messages",
			handoffs: "session run source offset revision stages",
			waiting: "position session id input",
			assignments: "session id run state",
		})) {
			if (!tables.has(table)) continue;
			const found = new Set(columns.all(table).map((row) => row.name));
			if (required.split(" ").some((key) => !found.has(key))) throw new Error();
		}
	} finally {
		db.close();
	}
}

export type Finding = { message: string; failed?: boolean };

export async function doctor(args: string[]) {
	let options: { host?: string; project?: string; model?: string };
	try {
		const { tokens, values } = parseArgs({
			args,
			options: {
				host: { type: "string" },
				project: { type: "string" },
				model: { type: "string" },
			},
			tokens: true,
		});
		if (
			new Set(tokens.map((t) => t.kind === "option" && t.name)).size !==
				tokens.length ||
			Object.values(values).some((name) => !name?.trim())
		)
			throw new Error();
		options = values;
	} catch {
		console.error("Check the options with theseus doctor --help.");
		return exitStatus.invalid;
	}
	let checks: typeof import("./check-connections.ts");
	let sessionFolder: typeof import("./session-path.ts").sessionFolder;
	try {
		const version = installation();
		checks = await import("./check-connections.ts");
		({ sessionFolder } = await import("./session-path.ts"));
		await import("./terminal.ts");
		await import("./notebook-command.ts");
		await import("./inspection-command.ts");
		await import("./run.ts");
		console.log(`Theseus ${version} is installed.`);
	} catch (error) {
		const message =
			error instanceof Error && error.message === incompatible
				? incompatible
				: missing;
		console.error(`${message} ${reinstall}`);
		return exitStatus.configuration;
	}
	let status = 0;
	function report({ message, failed }: Finding) {
		if (failed) status = exitStatus.configuration;
		console.log(message);
	}
	const directory = join(homedir(), ".theseus");
	const { saved, select } = projects({ directory });
	let valid = true;
	try {
		if (options.host) {
			options.host = select(options.host).host;
		} else if (!options.project && !options.model) {
			Object.assign(options, saved());
		}
		if (options.project && !statSync(options.project).isDirectory())
			throw new Error();
		if (options.host) report({ message: "The project host file is readable." });
	} catch {
		valid = false;
		report({
			message: args.length
				? "Check the project folder, host file and their permissions."
				: moved,
			failed: true,
		});
	}
	try {
		checkSessions(valid ? sessionFolder(options) : join(directory, "sessions"));
		report({ message: "Session storage is accessible." });
	} catch {
		report({
			message:
				"I can't save conversations. Check access to ~/.theseus/sessions.",
			failed: true,
		});
	}
	if (!options.host) report(await checks.modelCheck(options.model));
	else if (valid && options.model)
		report({
			message:
				"The host controls model selection. Check its choices with /model.",
		});
	if (valid) {
		for (const finding of await checks.serverChecks(options)) report(finding);
	}
	return status;
}
