import { randomUUID } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	renameSync,
	unlinkSync,
	writeFileSync,
	type BigIntStats,
} from "node:fs";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	digest,
	errors,
	FileError,
	textContent,
	type FileTarget,
} from "./file-paths.ts";
import type { ToolCall } from "./index.js";
import type { ManagedTool } from "./permissions.js";

type Access = Parameters<ManagedTool["handler"]["execute"]>[1];

export function checkAccess(context: Access) {
	if (context.signal.aborted || !context.permitted())
		throw new FileError(errors.denied);
}

function valid(input: unknown): string {
	if (
		typeof input !== "string" ||
		!input.isWellFormed() ||
		input.includes("\0")
	)
		throw new FileError(errors.text);
	return input;
}

export function editBytes(target: FileTarget, args: ToolCall["arguments"]) {
	if (target.type === "new") return { bytes: Buffer.from(valid(args.content)) };
	const bytes = target.read();
	const source = digest(bytes);
	if (args.version !== undefined && args.version !== source)
		throw new FileError(errors.changed);
	const { text, encode } = textContent(bytes);
	const crlf = text.includes("\r\n") && !text.match(/(?<!\r)\n/);
	const adapt = (value: unknown) => {
		const string = valid(value);
		return crlf ? string.replaceAll(/\r?\n/g, "\r\n") : string;
	};
	const before = adapt(args.oldText);
	const after = adapt(args.newText);
	const index = text.indexOf(before);
	if (index === -1 || index !== text.lastIndexOf(before))
		throw new FileError(errors.ambiguous);
	return {
		bytes: encode(
			text.slice(0, index) + after + text.slice(index + before.length),
		),
		passage: {
			offset: text.slice(0, index).replaceAll("\r\n", "\n").length,
			source,
		},
	};
}

function matches(expected: BigIntStats, actual?: BigIntStats) {
	return actual?.ino === expected.ino && actual.dev === expected.dev;
}

export async function saveFile(
	target: FileTarget,
	bytes: Buffer,
	context: Access,
	inspect: (path?: string) => FileTarget,
) {
	const folder = dirname(target.target);
	const path = join(folder, `.theseus-${randomUUID()}`);
	checkAccess(context);
	target.current();
	if (target.info) accessSync(target.target, constants.W_OK);
	const fd = openSync(path, "wx", 0o600);
	const staged = fstatSync(fd, { bigint: true });
	const ours = () =>
		matches(staged, lstatSync(path, { bigint: true, throwIfNoEntry: false }));
	try {
		try {
			writeFileSync(fd, bytes);
			if (target.info) fchmodSync(fd, Number(target.info.mode & 0o777n));
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		await setImmediate();
		if (!(await context.recheck())) throw new FileError(errors.denied);
		checkAccess(context);
		target.current();
		const pending = inspect(path);
		if (!matches(staged, pending.info) || !pending.read().equals(bytes))
			throw new FileError(errors.changed);
		checkAccess(context);
		target.current();
		pending.current();
		if (target.info) renameSync(path, target.target);
		else linkSync(path, target.target);
	} finally {
		if (ours()) unlinkSync(path);
	}
	try {
		const actual = inspect();
		if (
			actual.target !== target.target ||
			!matches(staged, actual.info) ||
			!actual.read().equals(bytes)
		)
			throw new FileError(errors.verify);
		return {
			receipt: {
				path: target.name,
				sha256: digest(bytes),
				bytes: bytes.length,
			},
			verified: actual,
		};
	} catch {
		throw new FileError(errors.verify);
	}
}
