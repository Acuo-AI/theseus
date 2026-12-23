import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const npm = process.env.npm_execpath;
if (!npm) throw new Error("Run mise run archive");

const source = JSON.parse(readFileSync("package.json", "utf8"));
const { name, version, license, description, type, exports, dependencies } =
	source;
const destination = resolve(process.argv[2] ?? ".build");
const staging = mkdtempSync(join(tmpdir(), "theseus package "));

try {
	mkdirSync(join(staging, ".build"));
	for (const file of [...source.files, "LICENSE", "README.md"]) {
		copyFileSync(file, join(staging, file));
	}
	writeFileSync(
		join(staging, "package.json"),
		`${JSON.stringify({ name, version, license, description, type, exports, dependencies }, null, 2)}\n`,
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
			destination,
		],
		{ cwd: staging },
	);
	process.stdout.write(metadata);
} finally {
	rmSync(staging, { recursive: true, force: true });
}
