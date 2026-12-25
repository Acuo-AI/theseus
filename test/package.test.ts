import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	appendFileSync,
	copyFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync, gunzipSync } from "node:zlib";
import { executableArchive } from "../scripts/pack.ts";
import { preparePreview } from "../scripts/preview.ts";

function readJSON(path: string) {
	return JSON.parse(readFileSync(path, "utf8"));
}

test("a clean consumer installs the licensed release by name", (t) => {
	const consumer = mkdtempSync(join(tmpdir(), "theseus consumer "));
	t.after(() => rmSync(consumer, { recursive: true, force: true }));

	const source = readJSON("package.json");
	assert.equal(source.private, true);
	assert.equal(source.name, "@acuo/theseus");
	assert.equal(source.license, "Apache-2.0");
	assert.deepEqual(source.bin, { theseus: ".build/cli.js" });
	const lock = readJSON("package-lock.json");
	assert.deepEqual(lock.packages[""].bin, source.bin);
	assert.equal(lock.version, source.version);
	for (const field of ["name", "version", "license"]) {
		assert.equal(lock.packages[""][field], source[field]);
	}

	const { original, upgrade } = preparePreview(consumer);
	assert.equal(original.name, source.name);
	assert.equal(original.version, source.version);
	assert.notEqual(original.version, upgrade.version);
	assert.notEqual(original.integrity, upgrade.integrity);
	assert.match(upgrade.version, /-test-upgrade$/);
	const files = [
		".build/approval.js",
		".build/assignment-host.d.ts",
		".build/assignment-host.js",
		".build/assignments.d.ts",
		".build/assignments.js",
		".build/attachments.js",
		".build/budget.js",
		".build/check-connections.js",
		".build/cli.js",
		".build/client.js",
		".build/command-client.js",
		".build/commands.js",
		".build/compaction.js",
		".build/connections.js",
		".build/doctor.js",
		".build/dsh.d.ts",
		".build/dsh.js",
		".build/file-claims.js",
		".build/file-edits.js",
		".build/file-paths.js",
		".build/file-records.js",
		".build/files.js",
		".build/first-launch.js",
		".build/host.d.ts",
		".build/host.js",
		".build/index.d.ts",
		".build/index.js",
		".build/inspection-command.js",
		".build/inspection-record.js",
		".build/inspection-store.js",
		".build/inspection-view.js",
		".build/inspection.js",
		".build/mcp-actions.js",
		".build/mcp-settings.d.ts",
		".build/mcp-settings.js",
		".build/mcp-tools.d.ts",
		".build/mcp-tools.js",
		".build/mcp-transport.js",
		".build/mcp.d.ts",
		".build/mcp.js",
		".build/model-credentials.js",
		".build/model-discovery.js",
		".build/model-picker.js",
		".build/notebook-command.js",
		".build/notebook-service.js",
		".build/notebook.js",
		".build/output.js",
		".build/permissions.d.ts",
		".build/permissions.js",
		".build/process-child.d.ts",
		".build/process-child.js",
		".build/process-command.d.ts",
		".build/process-command.js",
		".build/process-environment.js",
		".build/process-records.d.ts",
		".build/process-records.js",
		".build/processes.d.ts",
		".build/processes.js",
		".build/project-check.js",
		".build/provider.js",
		".build/queue.d.ts",
		".build/queue.js",
		".build/recovery.d.ts",
		".build/recovery.js",
		".build/run.js",
		".build/selection.d.ts",
		".build/selection.js",
		".build/session-path.js",
		".build/sessions.d.ts",
		".build/sessions.js",
		".build/steering.js",
		".build/terminal-editor.js",
		".build/terminal-view.js",
		".build/terminal-work.js",
		".build/terminal.js",
		".build/tool-actions.js",
		".build/tool-settings.d.ts",
		".build/tool-settings.js",
		".build/tools.d.ts",
		".build/tools.js",
		".build/validation.d.ts",
		".build/validation.js",
		".build/web-content.js",
		".build/web-records.js",
		".build/web-sources.js",
		".build/web.js",
		"LICENSE",
		"README.md",
		"THIRD-PARTY-NOTICES.md",
		"docs/first-launch.svg",
		"docs/inspection.md",
		"docs/models.md",
		"package.json",
	];
	for (const artifact of [original, upgrade]) {
		assert.deepEqual(artifact.files.map((file) => file.path).sort(), files);
		const executable = artifact.files.find(
			(file) => file.path === source.bin.theseus,
		);
		assert.ok(executable);
		assert.equal(executable.mode, 0o755);
	}

	const bytes = readFileSync(join(consumer, original.filename));
	const tar = gunzipSync(bytes);
	const offset = tar.indexOf(`package/${source.bin.theseus}\0`);
	assert.ok(offset >= 0);
	tar.write("000644 \0", offset + 100);
	assert.deepEqual(executableArchive(gzipSync(tar), source.bin.theseus), bytes);

	const verify = () =>
		execFileSync(
			process.execPath,
			["verify.mjs", original.integrity, upgrade.integrity],
			{
				cwd: consumer,
				encoding: "utf8",
				env: { ...process.env, npm_config_offline: "true" },
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
	for (const artifact of [original, upgrade]) {
		const archive = join(consumer, artifact.filename);
		const bytes = readFileSync(archive);
		appendFileSync(archive, "mismatch");
		assert.throws(verify, /Archive integrity mismatch/);
		writeFileSync(archive, bytes);
	}
	const originalPackage = readFileSync(join(consumer, "package.json"));
	const originalLock = readFileSync(join(consumer, "package-lock.json"));
	console.log(verify());
	assert.deepEqual(
		readFileSync(join(consumer, "package.json")),
		originalPackage,
	);
	assert.deepEqual(
		readFileSync(join(consumer, "package-lock.json")),
		originalLock,
	);
	const installed = join(consumer, "node_modules", source.name);
	const manifest = readJSON(join(installed, "package.json"));
	assert.deepEqual(manifest.bin, source.bin);
	assert.deepEqual(manifest.exports, source.exports);
	assert.deepEqual(manifest.dependencies, source.dependencies);
	for (const file of files.filter((f) => f !== "package.json")) {
		assert.deepEqual(readFileSync(join(installed, file)), readFileSync(file));
	}
	const incomplete = join(consumer, "incomplete installation.mjs");
	copyFileSync(join(installed, manifest.bin.theseus), incomplete);
	const failure = spawnSync(process.execPath, [incomplete, "--help"], {
		encoding: "utf8",
	});
	assert.ifError(failure.error);
	assert.equal(failure.status, 1);
	assert.equal(failure.stdout, "");
	assert.match(failure.stderr, /Check the local installation/);
	assert.doesNotMatch(failure.stderr, /incomplete installation|ERR_MODULE/);
});
