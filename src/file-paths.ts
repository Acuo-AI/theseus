import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	statSync,
	type BigIntStats,
} from "node:fs";
import { homedir } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";

export const errors = {
	denied: "Choose a file or folder you have permission to use.",
	missing: "Check the path and make sure the file or folder still exists.",
	file: "Select a regular file.",
	folder: "Select a folder to list its contents.",
	exists:
		"A file or folder already exists there. Choose another name or edit the existing file.",
	changed: "The file or its path changed. Read it again before continuing.",
	ambiguous: "Choose text that appears exactly once in the current file.",
	selection: "Choose a valid file selection. Line numbers start at one.",
	line: "That line doesn’t exist in this file. Check the line number.",
	text: "Use a UTF-8 text file or a UTF-16 text file with a byte order mark.",
	access:
		"Check the path, file permissions and available storage, then try again.",
	verify:
		"The change could not be verified. Check the file before trying again.",
};

export class FileError extends Error {}

export function failure(error: unknown) {
	if (error instanceof FileError) return error;
	const code = (error as NodeJS.ErrnoException)?.code;
	return new FileError(
		code === "ENOENT" || code === "ENOTDIR"
			? errors.missing
			: code === "EEXIST"
				? errors.exists
				: errors.access,
	);
}

export type FileScope = { project?: string; directory?: string };

export function projectRoot(project = process.cwd()) {
	return realpathSync.native(project);
}

export function inside(folder: string, path: string) {
	const local = relative(folder, path);
	return local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

function identity(info: BigIntStats) {
	return [info.dev, info.ino].join("/");
}

function version(info: BigIntStats) {
	return [
		identity(info),
		info.size,
		info.ctimeNs,
		info.mtimeNs,
		info.nlink,
	].join("/");
}

export function digest(value: Buffer | string) {
	return createHash("sha256").update(value).digest("hex");
}

function resolvePath(root: string, path: string) {
	if (
		typeof path !== "string" ||
		!path ||
		!path.isWellFormed() ||
		path.includes("\0")
	)
		throw new FileError(errors.missing);
	if (
		process.platform === "win32" &&
		(/^[\\/]{2}[.?][\\/]/.test(path) ||
			path.replace(/^[a-z]:[\\/]/i, "").includes(":"))
	)
		throw new FileError(errors.denied);
	return isAbsolute(path) ? path : `${root}${sep}${path}`;
}

export function fileSpace({
	project = process.cwd(),
	directory = join(homedir(), ".theseus"),
}: FileScope) {
	const root = projectRoot(project);
	const original = identity(statSync(root, { bigint: true }));
	const privatePath = resolve(directory);
	function currentProject() {
		return (
			projectRoot(project) === root &&
			identity(statSync(root, { bigint: true })) === original
		);
	}
	function allowed(path: string, explicit: boolean) {
		if (!explicit && !inside(root, path)) return false;
		const privateRoot = lstatSync(privatePath, { throwIfNoEntry: false })
			? realpathSync.native(privatePath)
			: privatePath;
		return !inside(privateRoot, path);
	}
	function locate(
		path: string,
		mode: "select" | "create" | "existing" = "existing",
	) {
		const explicit = mode === "select";
		if (!currentProject()) throw new FileError(errors.changed);
		const input = resolvePath(root, path);
		if (!explicit && !inside(root, input) && !inside(resolve(project), input))
			throw new FileError(errors.denied);
		const creating = mode === "create";
		const target = creating
			? join(realpathSync.native(dirname(input)), basename(input))
			: realpathSync.native(input);
		if (!allowed(target, explicit)) throw new FileError(errors.denied);
		const parent = identity(statSync(dirname(target), { bigint: true }));
		const info = lstatSync(target, { bigint: true, throwIfNoEntry: false });
		if (creating && info) throw new FileError(errors.exists);
		if (!creating && !info) throw new FileError(errors.missing);
		if (
			info?.isSymbolicLink() ||
			(!explicit && info?.isFile() && info.nlink !== 1n)
		)
			throw new FileError(errors.denied);
		const type = info?.isDirectory()
			? "directory"
			: info?.isFile()
				? "file"
				: creating
					? "new"
					: "other";
		const stamp = info ? version(info) : undefined;
		const current = () => {
			try {
				const next = locate(path, mode);
				if (
					next.target === target &&
					next.parent === parent &&
					next.stamp === stamp
				)
					return;
			} catch {
				throw new FileError(errors.changed);
			}
			throw new FileError(errors.changed);
		};
		function read() {
			if (type !== "file") throw new FileError(errors.file);
			current();
			const fd = openSync(
				target,
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
			try {
				if (version(fstatSync(fd, { bigint: true })) !== stamp)
					throw new FileError(errors.changed);
				const data = readFileSync(fd);
				if (version(fstatSync(fd, { bigint: true })) !== stamp)
					throw new FileError(errors.changed);
				current();
				return data;
			} finally {
				closeSync(fd);
			}
		}
		return {
			target,
			parent,
			type,
			stamp,
			info,
			current,
			read,
			name: relative(root, target) || ".",
		};
	}
	return { root, directory: privatePath, locate, currentProject };
}

export type FileTarget = ReturnType<ReturnType<typeof fileSpace>["locate"]>;

export function textContent(data: Buffer) {
	const prefix = data.subarray(0, 2).toString("hex");
	const encoding =
		prefix === "fffe" ? "utf-16le" : prefix === "feff" ? "utf-16be" : "utf-8";
	let text: string;
	try {
		text = new TextDecoder(encoding, { fatal: true }).decode(data);
	} catch {
		throw new FileError(errors.text);
	}
	if (text.includes("\0")) throw new FileError(errors.text);
	const bom =
		encoding !== "utf-8" || data.subarray(0, 3).toString("hex") === "efbbbf";
	return {
		text,
		encode(content: string) {
			const bytes = Buffer.from(
				(bom ? "\ufeff" : "") + content,
				encoding === "utf-8" ? "utf8" : "utf16le",
			);
			return encoding === "utf-16be" ? bytes.swap16() : bytes;
		},
	};
}
