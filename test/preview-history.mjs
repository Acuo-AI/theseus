import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [name, lock] = ["package.json", "package-lock.json"];
export const typecheck = [
	"node_modules/typescript/bin/tsc",
	"--ignoreConfig",
	"--noEmit",
	"--strict",
	"--types",
	"node",
	"--target",
	"ES2024",
	"--module",
	"NodeNext",
	"consumer.mts",
];
const original = {
	version: "0.1.0-preview.1",
	filename: "acuo-theseus-0.1.0-preview.1.tgz",
	integrity:
		"sha512-BW7cplMjc1IO7mq+IQSVcccxOv4W0VQFvzjaARo4oCDmPfHXXxALF1gI8niG9A7RsRV0zXd2ZfEG5+PV/4cZzQ==",
};
const baseline = {
	version: "0.1.0-preview.2",
	filename: "acuo-theseus-0.1.0-preview.2.tgz",
	integrity:
		"sha512-nZrUJbtQIyxHGC8VOGbmzhJXBqUrK32pSeGAI6Rv3pppQmMw3BdSUYJyyLonFOs/HFiDMjuCfWM+PXBx4y3+sA==",
};
const thirdPreview = {
	version: "0.1.0-preview.3",
	filename: "acuo-theseus-0.1.0-preview.3.tgz",
	integrity:
		"sha512-cdE59WHFjDPpgj0mOc0bGOjPLBpuicjEAUlHoRqSL9mea0UlPyTFWW2UfQWEHZlcAHJILdh24Qltku4v9UrvaQ==",
};
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
export function checkHistory(previous, current, second, third) {
	assert.notEqual(current.version, original.version);
	assert.notEqual(current.version, baseline.version);
	assert.notEqual(current.version, thirdPreview.version);
	assert.doesNotMatch(current.version, /test-upgrade/);
	assert.notEqual(
		current.integrity,
		"sha512-ALNZYMrUOC3PBEOLzK2jcftQnk2RIT+gREMkuvZBnDtMuJhUMhxv4J3u96tPNFSk3cb4rREfonCXdIsA2VSJNA==",
		"The first preview's disposable upgrade cannot be used as a second preview.",
	);
	if (!previous) return;
	for (const [directory, file, expected] of [
		[
			previous,
			name,
			"718a39f089f046f558d8e221a5578df5c03b396e073794ad263b62dc1033fc99",
		],
		[
			previous,
			lock,
			"ba0644dae4e997fdaf094dc04232da02f67d78ef6c24db3b544260660466ce14",
		],
		[
			second,
			name,
			"2f93dcadec62e5d98246b975b45b4e38950fceb043ba712b0cf73bacfa27fad7",
		],
		[
			second,
			lock,
			"0b9abcbe1c20f1bc7e047162d6fea401c060bfbce22bb4c614e3a31a031a16c5",
		],
		[
			third,
			name,
			"3e8b7b79e8b57b585b2eb17e772a6ae28df6ab614b84b9fbaed121c8689b7986",
		],
		[
			third,
			lock,
			"3fb0578232c1329bbfdeeecfb08b29f0f182b589cd11fe7b5d88a6048a11d4f8",
		],
	]) {
		if (!directory) continue;
		const bytes = readFileSync(join(directory, file));
		assert.equal(createHash("sha256").update(bytes).digest("hex"), expected);
	}
	for (const [path, record] of [
		[previous, original],
		[second, baseline],
		[third, thirdPreview],
		[process.cwd(), current],
	]) {
		if (!path) continue;
		assert.equal(record.filename, `acuo-theseus-${record.version}.tgz`);
		const digest = createHash("sha512")
			.update(readFileSync(join(path, record.filename)))
			.digest("base64");
		assert.equal(`sha512-${digest}`, record.integrity);
		const pin = read(join(path, lock)).packages["node_modules/@acuo/theseus"];
		assert.equal(pin.integrity, record.integrity);
		assert.equal(pin.version, record.version);
		assert.equal(pin.resolved, `file:${record.filename}`);
	}
}
export function replay(cwd, route, snapshot) {
	return JSON.parse(
		execFileSync(
			process.execPath,
			["engine-parity.mjs", route, ...(snapshot ? [snapshot] : [])],
			{ cwd, encoding: "utf8" },
		),
	);
}

function compare(copy, native, source) {
	const borrowed = source === baseline;
	const snapshot = join(copy, `compacted-${source.version}.json`);
	for (const file of [
		"engine-parity.mjs",
		"selection-host.mjs",
		"terminal-client.mjs",
		"orders.mjs",
		"compaction.mjs",
		"notebook.mjs",
	])
		copyFileSync(file, join(copy, file));
	const { elapsedMs: reference, ...expected } = replay(
		copy,
		borrowed ? "reference" : "save-native",
		snapshot,
	);
	const { elapsedMs: current, ...actual } = native;
	const { elapsedMs: resumed, ...migrated } = replay(
		process.cwd(),
		borrowed ? "resume" : "resume-native",
		snapshot,
	);
	assert.deepEqual(actual, expected);
	assert.deepEqual(migrated, expected);
	if (!borrowed) {
		const { elapsedMs: _elapsed, ...restored } = replay(
			copy,
			"resume",
			join(copy, `compacted-${baseline.version}.json`),
		);
		assert.deepEqual(restored, expected);
		for (const script of ["stable-history.mjs", "preference-context.mjs"])
			execFileSync(process.execPath, [script, copy], { stdio: "inherit" });
		copyFileSync("delivery.mjs", join(copy, "delivery.mjs"));
		execFileSync(process.execPath, ["delivery.mjs", "--previous"], {
			cwd: copy,
			stdio: "inherit",
		});
	}
	const fixtures = [
		"answers.mjs",
		"assignments.mjs",
		"orders-host.mjs",
		"reads.mjs",
		"interrupt.mjs",
		"selection.mjs",
	];
	const entry = 'import { createEngine } from "@acuo/theseus/engine";';
	const legacy =
		'import { createDshEngine as createEngine } from "@acuo/theseus/dsh";';
	for (const file of fixtures) {
		const script = readFileSync(file, "utf8");
		assert.ok(script.includes(entry));
		writeFileSync(
			join(copy, file),
			borrowed ? script.replace(entry, legacy) : script,
		);
	}
	for (const file of [...fixtures, "notebook.mjs", "compaction.mjs"]) {
		const args = file === "notebook.mjs" ? [file, "--previous"] : [file];
		execFileSync(process.execPath, args, { cwd: copy, stdio: "inherit" });
	}
	const { traces, requests, writes, attempts } = actual;
	const elapsedMs = { reference, current, resumed };
	console.log(
		"Scripted engine comparison",
		source.version,
		traces.length,
		"observations matched,",
		attempts,
		"attempt,",
		writes,
		"write. Elapsed ms",
		elapsedMs,
	);
	return {
		observations: traces.length,
		requests,
		writes,
		attempts,
		elapsedMs,
		cache: "No provider cache in scripted models",
	};
}

export function rollback(previous, current, second, native, third) {
	const npm = process.env.npm_execpath;
	assert.ok(npm);
	checkHistory(previous, current, second, third);
	const copy = mkdtempSync(join(tmpdir(), "independent consumer "));
	let installed;
	const cached = new Set();
	function install(path, record, development = false) {
		for (const file of [name, lock, record.filename])
			copyFileSync(join(path, file), join(copy, file));
		if (
			record !== current &&
			!cached.has(record) &&
			process.env.npm_config_offline !== "true"
		) {
			execFileSync(
				process.execPath,
				[
					npm,
					"ci",
					"--ignore-scripts",
					"--prefer-offline",
					"--omit=dev",
					"--no-audit",
					"--no-fund",
				],
				{ cwd: copy },
			);
			cached.add(record);
		}
		execFileSync(
			process.execPath,
			[
				npm,
				"ci",
				"--ignore-scripts",
				"--offline",
				development ? "--include=dev" : "--omit=dev",
				"--no-audit",
				"--no-fund",
			],
			{ cwd: copy },
		);
		for (const file of [name, lock])
			assert.deepEqual(
				readFileSync(join(path, file)),
				readFileSync(join(copy, file)),
			);
		const module = join(copy, "node_modules", "@acuo", "theseus");
		const manifest = read(join(module, name));
		assert.equal(manifest.version, record.version);
		const nativeEngine = record === current || record === thirdPreview;
		assert.equal(Boolean(manifest.exports["./engine"]), nativeEngine);
		assert.equal(Object.hasOwn(manifest.exports, "./dsh"), record !== current);
		if (nativeEngine) {
			assert.equal(
				manifest.dependencies["@deepseek-ai/dsh-agent-loop"],
				undefined,
			);
		} else {
			assert.equal(
				read(join(copy, "node_modules", "@deepseek-ai", "dsh-agent-loop", name))
					.version,
				"0.2.2-rc.5",
			);
		}
		installed = record;
		const text = execFileSync(process.execPath, ["collect.mjs"], {
			cwd: copy,
			encoding: "utf8",
		});
		assert.equal(text.trim(), "red kite");
	}

	function interrupt() {
		const cwd = mkdtempSync(join(copy, "notebook "));
		const calls = ["Iris", "Moss"].map((text, i) => ({
			id: i ? "B" : "A",
			name: "append",
			arguments: { text },
		}));
		const record = (key) => read(join(cwd, `${key}.json`));
		writeFileSync(
			join(cwd, "permission.json"),
			JSON.stringify({
				runId: "notes",
				calls,
				scenario: "saved",
			}),
		);
		function worker(stage, status) {
			const child = spawnSync(
				process.execPath,
				[
					join(copy, "restart.mjs"),
					"host",
					"saved",
					stage,
					installed === current ? "current" : "previous",
				],
				{ cwd, encoding: "utf8" },
			);
			assert.ifError(child.error);
			assert.equal(child.status, status, child.stderr);
		}
		worker("first", 23);
		const ledger = record("service");
		assert.deepEqual(ledger.lines, ["Iris", "Moss"]);
		assert.deepEqual(ledger.attempts, ["A", "B"]);
		assert.deepEqual(ledger.lookups, []);
		assert.deepEqual(record("receipts"), ledger.effects);
		assert.equal(record("state").status, "waiting");
		assert.equal(
			record("state").checkpoint.engine,
			installed === current ? "theseus" : "dsh",
		);
		const snapshot = () =>
			["state", "journal", "counts", "service", "receipts"].map(record);
		let before = snapshot();
		return {
			ledger,
			verify() {
				assert.deepEqual(snapshot(), before);
			},
			resume() {
				assert.deepEqual(snapshot(), before);
				worker("resume", 0);
				assert.equal(record("state").status, "answered");
				assert.equal(record("state").candidate, "I added Iris and Moss.");
				assert.deepEqual(record("state").results, ledger.effects);
				assert.deepEqual(record("service"), ledger);
				assert.deepEqual(record("receipts"), ledger.effects);
				before = snapshot();
			},
		};
	}

	function upgradeEngine(folder, source) {
		if (!folder) return;
		const nativeCheckpoint = source === thirdPreview;
		for (const file of [
			"session-host.mjs",
			"engine-upgrade.mjs",
			"consumer.mts",
			"engine.mjs",
			"dispatch.mjs",
			"calculator.mjs",
		])
			copyFileSync(file, join(copy, file));
		const area = mkdtempSync(join(copy, "sessions "));
		const backup = mkdtempSync(join(area, "backup "));
		const upgraded = join(area, "upgraded");
		const pending = join(area, "pending");
		const approved = join(area, "approved");
		function worker(cwd, stage, status = 0) {
			const child = spawnSync(
				process.execPath,
				[
					join(copy, "engine-upgrade.mjs"),
					stage,
					nativeCheckpoint ? "theseus" : "dsh",
				],
				{ cwd, encoding: "utf8" },
			);
			assert.ifError(child.error);
			assert.equal(child.status, status, child.stderr);
			assert.deepEqual(read(join(cwd, "lines.json")), ["Iris"]);
			const proof = read(join(cwd, "receipt.json"));
			assert.equal(proof.outcome.receipt.line, 1);
			return proof;
		}
		install(folder, source);
		const parity = compare(copy, native, source);
		const receipt = worker(backup, "save", 23);
		cpSync(backup, upgraded, { recursive: true });
		install(process.cwd(), current, true);
		execFileSync(process.execPath, typecheck, { cwd: copy, stdio: "inherit" });
		assert.equal(
			execFileSync(process.execPath, ["engine.mjs"], {
				cwd: copy,
				encoding: "utf8",
			}).trim(),
			"12",
		);
		assert.deepEqual(worker(upgraded, "resume"), receipt);
		cpSync(upgraded, pending, { recursive: true });
		assert.deepEqual(worker(upgraded, "finish"), receipt);
		let approvedReceipt;
		if (nativeCheckpoint) {
			cpSync(join(backup, "approval"), join(approved, "approval"), {
				recursive: true,
			});
			approvedReceipt = worker(approved, "approve");
		}
		install(folder, source);
		assert.deepEqual(
			worker(pending, nativeCheckpoint ? "finish" : "incompatible"),
			receipt,
		);
		assert.deepEqual(worker(backup, "rollback"), receipt);
		if (nativeCheckpoint) {
			assert.deepEqual(worker(approved, "reopen"), approvedReceipt);
			console.log(
				"The approved write kept its original receipt after rollback.",
			);
		}
		const lines = read(join(upgraded, "lines.json"));
		const repeats = lines.length - new Set(lines).size;
		console.log(
			"Engine upgrade and rollback",
			source.version,
			lines.length,
			"write,",
			repeats,
			"repeats",
		);
		return { restored: source, writes: lines.length, repeats, parity };
	}

	try {
		for (const file of ["collect.mjs", "restart.mjs", "recovery-host.mjs"])
			copyFileSync(file, join(copy, file));
		install(previous, original);
		const upgraded = interrupt();
		const pending = interrupt();
		install(process.cwd(), current);
		upgraded.resume();
		pending.verify();
		const newWork = interrupt();
		install(process.cwd(), current);
		upgraded.verify();
		pending.verify();
		newWork.resume();
		install(previous, original);
		upgraded.verify();
		pending.resume();
		newWork.verify();
		const notebooks = [upgraded, pending, newWork];
		const attempts = notebooks.reduce(
			(n, item) => n + item.ledger.attempts.length,
			0,
		);
		const writes = notebooks.reduce(
			(n, item) => n + item.ledger.lines.length,
			0,
		);
		const repeats = notebooks.reduce(
			(n, item) =>
				n + item.ledger.attempts.length - new Set(item.ledger.attempts).size,
			0,
		);
		console.log(
			"Rollback",
			original.version,
			current.version,
			original.version,
			notebooks.length,
			"notebooks,",
			attempts,
			"attempts,",
			writes,
			"lines,",
			repeats,
			"repeats",
		);
		return {
			restored: original,
			engine: upgradeEngine(second, baseline),
			third: upgradeEngine(third, thirdPreview),
			notebooks: notebooks.length,
			attempts,
			writes,
			repeats,
		};
	} finally {
		rmSync(copy, { recursive: true, force: true });
	}
}
