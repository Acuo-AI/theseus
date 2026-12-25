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
import { gzipSync, gunzipSync } from "node:zlib";
import { readme } from "./readme.ts";

const source = JSON.parse(readFileSync("package.json", "utf8"));
const { name, license, description, type, bin, exports, dependencies } = source;
export interface Archive {
	name: string;
	version: string;
	filename: string;
	integrity: string;
	files: { path: string; mode: number }[];
}

export function executableArchive(bytes: Buffer, path: string) {
	const tar = gunzipSync(bytes);
	for (let offset = 0; offset + 512 <= tar.length; ) {
		const header = tar.subarray(offset, offset + 512);
		const name = header.toString("utf8", 0, 100).split("\0")[0];
		if (name === `package/${path}`) {
			header.write("000755 \0", 100);
			header.fill(0x20, 148, 156);
			const sum = header.reduce((total, byte) => total + byte, 0);
			header.write(`${sum.toString(8).padStart(6, "0")} \0`, 148);
			const archive = gzipSync(tar, { level: 9 });
			archive[9] = 0xff;
			return archive;
		}
		const size = Number.parseInt(header.toString("ascii", 124, 136), 8);
		offset += (1 + Math.ceil(size / 512)) * 512;
	}
	throw new Error("Missing command in npm archive");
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
		for (const file of [...source.files, "LICENSE"]) {
			const staged = join(staging, file);
			copyFileSync(file, staged);
			chmodSync(staged, file === bin.theseus ? 0o755 : 0o644);
		}
		const guide = join(staging, "README.md");
		writeFileSync(guide, readme("package"));
		chmodSync(guide, 0o644);
		const manifest = join(staging, "package.json");
		writeFileSync(
			manifest,
			`${JSON.stringify({ name, version, license, description, type, bin, exports, dependencies }, null, 2)}\n`,
		);
		chmodSync(manifest, 0o644);
		const npmPack = (...args: string[]): Archive => {
			const metadata = execFileSync(
				process.execPath,
				[npm, "pack", "--offline", "--ignore-scripts", "--json", ...args],
				{ cwd: staging },
			);
			return JSON.parse(metadata.toString())[0];
		};
		const archive = npmPack("--pack-destination", resolve(destination));
		const cli = archive.files.find((file) => file.path === bin.theseus);
		if (cli?.mode === 0o755) return archive;
		const path = resolve(destination, archive.filename);
		writeFileSync(path, executableArchive(readFileSync(path), bin.theseus));
		return npmPack("--dry-run", path);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

if (import.meta.main)
	console.log(JSON.stringify([pack(process.argv[2] ?? ".build")], null, 2));
