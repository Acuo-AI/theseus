import { createHash, randomUUID } from "node:crypto";
import {
	accessSync,
	constants,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ClientOptions } from "./client.js";

export const choices = [
	"Try Theseus without a model",
	"Connect a model",
	"Open an existing project",
];

export function projects({
	directory = join(homedir(), ".theseus"),
	cwd = process.cwd(),
} = {}) {
	const root = realpathSync(cwd);
	const id = createHash("sha256").update(root).digest("hex");
	const folder = join(directory, "projects");
	const file = join(folder, `${id}.json`);

	function select(input: string) {
		const name = input.replace(/^~[\\/]/, () => `${homedir()}/`);
		const host = realpathSync(resolve(root, name));
		if (!statSync(host).isFile()) throw new Error();
		accessSync(host, constants.R_OK);
		return { host, project: dirname(host) };
	}

	function saved() {
		let record: string;
		try {
			record = readFileSync(file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		const { host } = JSON.parse(record);
		if (typeof host !== "string" || !isAbsolute(host)) throw new Error();
		const current = select(host);
		if (current.host !== host) throw new Error();
		return current;
	}

	function save(host: string) {
		mkdirSync(folder, { mode: 0o700, recursive: true });
		const next = join(folder, randomUUID());
		try {
			writeFileSync(next, JSON.stringify({ host }), {
				flag: "wx",
				mode: 0o600,
				flush: true,
			});
			renameSync(next, file);
		} catch (error) {
			try {
				unlinkSync(next);
			} catch {}
			throw error;
		}
	}
	function useModel() {
		try {
			if (saved()) return;
		} catch {
			unlinkSync(file);
		}
	}
	return { select, saved, save, useModel };
}

export const moved =
	"I can't open the saved project. Choose its host file again.";
export const brokenModel = "Check your saved models with theseus doctor.";

export function startup(
	options: ClientOptions,
	resume: boolean,
	modelReady: () => boolean,
	settings = projects(),
) {
	if (options.host || options.model || options.project) return;
	try {
		const saved = settings.saved();
		if (saved) {
			Object.assign(options, saved);
			return;
		}
	} catch {
		return { problem: moved };
	}
	if (resume) return;
	try {
		if (!modelReady()) return {};
	} catch {
		return { problem: brokenModel };
	}
}
