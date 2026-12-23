import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("a separate Node process can use the packed entry point", (t) => {
	const npm = process.env.npm_execpath;
	assert.ok(npm, "Run this test with npm test");
	const consumer = mkdtempSync(join(tmpdir(), "theseus consumer "));
	t.after(() => rmSync(consumer, { recursive: true, force: true }));

	const packed = execFileSync(
		process.execPath,
		[npm, "pack", "--ignore-scripts", "--json", "--pack-destination", consumer],
		{ encoding: "utf8" },
	);
	const [{ filename }] = JSON.parse(packed);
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
			join(consumer, filename),
		],
		{ cwd: consumer },
	);

	copyFileSync("examples/collect.mjs", join(consumer, "collect.mjs"));
	const output = execFileSync(process.execPath, ["collect.mjs"], {
		cwd: consumer,
		encoding: "utf8",
	});
	assert.equal(output.trimEnd(), "red kite");
});
