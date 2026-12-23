import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function readJSON(path: string) {
	return JSON.parse(readFileSync(path, "utf8"));
}

test("a clean consumer installs the licensed release by name", (t) => {
	const npm = process.env.npm_execpath;
	assert.ok(npm, "Run this test with npm test");
	const consumer = mkdtempSync(join(tmpdir(), "theseus consumer "));
	t.after(() => rmSync(consumer, { recursive: true, force: true }));

	const source = readJSON("package.json");
	assert.equal(source.private, true);
	assert.equal(source.name, "@acuo/theseus");
	assert.equal(source.license, "Apache-2.0");
	const lock = readJSON("package-lock.json");
	for (const field of ["name", "version", "license"]) {
		assert.equal(lock.packages[""][field], source[field]);
	}

	const packed = execFileSync(process.execPath, ["scripts/pack.ts", consumer], {
		encoding: "utf8",
	});
	const [release] = JSON.parse(packed);
	assert.equal(release.name, source.name);
	assert.equal(release.version, source.version);
	assert.deepEqual(
		release.files.map(({ path }: { path: string }) => path).sort(),
		[
			".build/index.d.ts",
			".build/index.js",
			"LICENSE",
			"README.md",
			"package.json",
		],
	);
	const archive = join(consumer, release.filename);
	const digest = createHash("sha512")
		.update(readFileSync(archive))
		.digest("base64");
	assert.equal(release.integrity, `sha512-${digest}`);
	writeFileSync(join(consumer, "package.json"), '{"private":true}');
	execFileSync(
		process.execPath,
		[
			npm,
			"install",
			"--offline",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			archive,
		],
		{ cwd: consumer },
	);

	const installed = join(consumer, "node_modules", source.name);
	const manifest = readJSON(join(installed, "package.json"));
	const entry = readJSON(join(consumer, "package-lock.json")).packages[
		`node_modules/${source.name}`
	];
	assert.equal(entry.integrity, release.integrity);
	for (const field of ["name", "version", "license"]) {
		assert.equal(manifest[field], source[field]);
	}
	assert.equal(entry.version, source.version);
	assert.equal(entry.license, source.license);
	assert.equal(manifest.scripts, undefined);
	assert.equal(manifest.devDependencies, undefined);
	assert.equal(manifest.private, undefined);
	assert.deepEqual(
		readFileSync(join(installed, "LICENSE")),
		readFileSync("LICENSE"),
	);
	assert.match(
		readFileSync("LICENSE", "utf8"),
		/Apache License\s+Version 2\.0, January 2004/,
	);

	copyFileSync("examples/collect.mjs", join(consumer, "collect.mjs"));
	const output = execFileSync(process.execPath, ["collect.mjs"], {
		cwd: consumer,
		encoding: "utf8",
	});
	assert.equal(output.trimEnd(), "red kite");
});
