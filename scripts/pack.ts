import { execFileSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const source = JSON.parse(readFileSync("package.json", "utf8"));
const { name, license, description, type, bin, exports, dependencies } = source;
export interface Archive {
	name: string;
	version: string;
	filename: string;
	integrity: string;
	files: { path: string; mode: number }[];
}

export function pack(
	destination: string,
	version: string = source.version,
): Archive {
	const npm = process.env.npm_execpath;
	if (!npm) throw new Error("Run mise run archive");
	const staging = mkdtempSync(join(tmpdir(), "theseus package "));

	try {
		mkdirSync(join(staging, ".build"));
		mkdirSync(join(staging, "docs"));
		for (const file of [...source.files, "LICENSE", "README.md"]) {
			copyFileSync(file, join(staging, file));
		}
		chmodSync(join(staging, bin.theseus), 0o755);
		writeFileSync(
			join(staging, "package.json"),
			`${JSON.stringify({ name, version, license, description, type, bin, exports, dependencies }, null, 2)}\n`,
		);
		const metadata = execFileSync(
			process.execPath,
			[
				npm,
				"pack",
				"--offline",
				"--ignore-scripts",
				"--json",
				"--pack-destination",
				resolve(destination),
			],
			{ cwd: staging },
		);
		return JSON.parse(metadata.toString())[0];
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

if (import.meta.main)
	console.log(JSON.stringify([pack(process.argv[2] ?? ".build")], null, 2));
