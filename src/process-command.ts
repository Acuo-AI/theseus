import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, sep } from "node:path";
import type { ToolRequest } from "./tools.js";

export type Invocation = {
	executable: string;
	args: readonly string[];
	cwd: string;
	path?: string;
};

export const errors = {
	command:
		"The command couldn't start. Check the executable and its permissions.",
	cwd: "Check the working directory and its permissions.",
	input: "Check the executable, arguments and working directory.",
	stopped: "The command was stopped. Check for changes before trying again.",
	interrupted:
		"The command was interrupted. Check for changes before trying again.",
	output: "The command ran, but some output couldn't be read.",
};

export function quote(text: string | object) {
	return JSON.stringify(text).replace(
		/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

function absolute(cwd: string, path: string) {
	if (isAbsolute(path)) return path;
	return cwd + sep + path;
}

function findExecutable(
	executable: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
) {
	const windows = process.platform === "win32";
	const path = windows
		? Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1]
		: env.PATH;
	const explicit =
		executable.includes("/") || (windows && executable.includes("\\"));
	const directories = explicit
		? [cwd]
		: (path ?? (windows ? "" : "/usr/bin:/bin")).split(delimiter);
	const extensions =
		windows && !/\.(exe|com)$/i.test(executable) ? [".exe", ".com", ""] : [""];
	for (const directory of directories) {
		const base = absolute(cwd, directory);
		for (const extension of extensions) {
			try {
				const path = realpathSync.native(
					absolute(base, executable + extension),
				);
				accessSync(path, constants.X_OK);
				const info = statSync(path, { bigint: true });
				if (info.isFile())
					return {
						path,
						version: [
							info.dev,
							info.ino,
							info.ctimeNs,
							info.mtimeNs,
							info.size,
						],
					};
			} catch {}
		}
	}
}

function token(value: unknown): value is string {
	return (
		typeof value === "string" && !value.includes("\0") && value.isWellFormed()
	);
}

export function selectCommand(
	request: ToolRequest,
	project: string,
	env: NodeJS.ProcessEnv,
) {
	const { executable, args = [], cwd = "." } = request.call.arguments;
	if (
		!token(executable) ||
		!executable ||
		!Array.isArray(args) ||
		!args.every(token) ||
		!token(cwd) ||
		!cwd
	)
		return { error: errors.input };
	const folder = absolute(project, cwd);
	let target = folder;
	let directory: bigint[] | undefined;
	try {
		target = realpathSync.native(folder);
		const info = statSync(target, { bigint: true });
		if (info.isDirectory()) directory = [info.dev, info.ino];
	} catch {
		directory = undefined;
	}
	const match = directory ? findExecutable(executable, target, env) : undefined;
	const invocation: Invocation = Object.freeze({
		executable,
		args: Object.freeze([...args]),
		cwd: target,
		path: match?.path,
	});
	return {
		invocation,
		directory,
		version: match?.version,
		error: !directory ? errors.cwd : match ? undefined : errors.command,
	};
}

export function describeCommand({
	invocation,
}: ReturnType<typeof selectCommand>) {
	if (!invocation) return;
	const { executable, path, args, cwd } = invocation;
	const command = [executable, ...args].map(quote).join(" ");
	return [
		`Run ${command}?`,
		...(path && path !== executable ? [`Executable ${quote(path)}`] : []),
		`Working directory ${quote(cwd)}`,
	].join("\n");
}
