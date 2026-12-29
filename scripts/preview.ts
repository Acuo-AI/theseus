import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { pack, type Archive } from "./pack.ts";
import { readme } from "./readme.ts";

function read(file: string) {
	return JSON.parse(readFileSync(file, "utf8"));
}

function describe({ name, version, filename, integrity }: Archive) {
	return { name, version, filename, integrity };
}

function successor(version: string) {
	return version.replace(
		/\d+$/,
		(suffix) => `${Number(suffix) + 1}-test-upgrade`,
	);
}

export function preparePreview(directory: string) {
	const npm = process.env.npm_execpath;
	assert.ok(npm, "Run mise run preview");
	const source = read("package.json");
	const lock = read("package-lock.json");
	const original = pack(directory);
	const devDependencies = {
		"@modelcontextprotocol/client":
			source.dependencies["@modelcontextprotocol/client"],
		"@modelcontextprotocol/server":
			source.devDependencies["@modelcontextprotocol/server"],
		"@types/node": source.devDependencies["@types/node"],
		typescript: source.devDependencies.typescript,
	};
	const save = (file: string, value: unknown) =>
		writeFileSync(join(directory, file), `${JSON.stringify(value, null, 2)}\n`);
	save("package.json", {
		name: "theseus-preview-consumer",
		private: true,
		scripts: { verify: "node verify.mjs" },
		devDependencies,
	});
	save("package-lock.json", {
		lockfileVersion: lock.lockfileVersion,
		packages: { ...lock.packages, "": { devDependencies } },
	});
	execFileSync(
		process.execPath,
		[
			npm,
			"install",
			"--offline",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			"--package-lock-only",
			"--save-exact",
			`./${original.filename}`,
		],
		{ cwd: directory },
	);
	const pinned = read(join(directory, "package-lock.json"));
	assert.equal(
		pinned.packages[`node_modules/${original.name}`].integrity,
		original.integrity,
	);
	const upgrade = pack(directory, successor(original.version));
	assert.notEqual(upgrade.version, original.version);
	assert.deepEqual(read(join(directory, "package-lock.json")), pinned);
	save("preview.json", {
		original: describe(original),
		upgrade: describe(upgrade),
		bin: source.bin,
		dependencies: source.dependencies,
		devDependencies,
	});
	writeFileSync(join(directory, "README.md"), readme("preview"));
	mkdirSync(join(directory, "docs"), { recursive: true });
	for (const file of [
		"LICENSE",
		"THIRD-PARTY-NOTICES.md",
		"docs/models.md",
		"docs/inspection.md",
		"docs/first-launch.svg",
	])
		copyFileSync(file, join(directory, file));
	for (const file of [
		"examples/calculator.mjs",
		"examples/collect.mjs",
		"examples/dispatch.mjs",
		"examples/engine.mjs",
		"examples/orders.mjs",
		"examples/recovery.mjs",
		"test/answers.mjs",
		"test/deliverables.mjs",
		"test/assignments.mjs",
		"test/assignment-evidence.mjs",
		"test/checklist.mjs",
		"test/checklist-order.mjs",
		"test/compaction.mjs",
		"test/continued-evidence.mjs",
		"test/reused-evidence.mjs",
		"test/consumer.mts",
		"test/delivery.mjs",
		"test/engine-comparison.mjs",
		"test/engine-parity.mjs",
		"test/engine-upgrade.mjs",
		"test/evidence.mjs",
		"test/file-client.mjs",
		"test/foreground-evidence.mjs",
		"test/web-client.mjs",
		"test/host.mjs",
		"test/first-launch.mjs",
		"test/imports.mjs",
		"test/inspection-host.mjs",
		"test/inspection.mjs",
		"test/interrupt.mjs",
		"test/mcp-cli-host.mjs",
		"test/mcp-cli-server.mjs",
		"test/mcp-client.mjs",
		"test/mcp-server.mjs",
		"test/mcp.mjs",
		"test/model-client.mjs",
		"test/acp.mjs",
		"test/model-setup.mjs",
		"test/notebook.mjs",
		"test/orders-host.mjs",
		"test/preference-context.mjs",
		"test/preview-history.mjs",
		"test/preview-orders-app.mjs",
		"test/preview-orders-host.mjs",
		"test/preview-orders.mjs",
		"test/preview-terminal.mjs",
		"test/preview-terminal.py",
		"test/preview-usage.mjs",
		"test/permissions-client.mjs",
		"test/permissions-host.mjs",
		"test/pipeline-host.mjs",
		"test/pipeline.mjs",
		"test/placement.mjs",
		"test/process-client.mjs",
		"test/process-fixture.cjs",
		"test/process-host.mjs",
		"test/reads.mjs",
		"test/recovery-host.mjs",
		"test/restart.mjs",
		"test/retained-evidence.mjs",
		"test/selection-host.mjs",
		"test/selection.mjs",
		"test/session-handoffs.mjs",
		"test/session-host.mjs",
		"test/sessions.mjs",
		"test/stable-history.mjs",
		"test/steering-host.mjs",
		"test/steering.mjs",
		"test/summary-usage.mjs",
		"test/terminal-client.mjs",
		"test/terminal-host.mjs",
		"test/terminal.mjs",
		"test/terminal.py",
		"test/tool-host.mjs",
		"test/verify.mjs",
		"test/worker.mjs",
		"test/worker-access.mjs",
		"test/worker-evidence.mjs",
		"test/worker-receipts.mjs",
		"test/worker-recovery.mjs",
		"test/worker-restart.mjs",
		"test/workers.mjs",
	])
		copyFileSync(file, join(directory, basename(file)));
	return { original, upgrade };
}

if (import.meta.main) {
	const directory = mkdtempSync(".build/preview-");
	const { original, upgrade } = preparePreview(directory);
	console.log(
		JSON.stringify(
			{ directory, original: describe(original), upgrade: describe(upgrade) },
			null,
			2,
		),
	);
	if (process.env.GITHUB_OUTPUT)
		appendFileSync(
			process.env.GITHUB_OUTPUT,
			`directory=${directory}\nintegrity=${original.integrity}\nupgrade=${upgrade.integrity}\n`,
		);
}
