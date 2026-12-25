import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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

const [name, lock] = ["package.json", "package-lock.json"];
const original = {
	version: "0.1.0-preview.1",
	filename: "acuo-theseus-0.1.0-preview.1.tgz",
	integrity:
		"sha512-BW7cplMjc1IO7mq+IQSVcccxOv4W0VQFvzjaARo4oCDmPfHXXxALF1gI8niG9A7RsRV0zXd2ZfEG5+PV/4cZzQ==",
};
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
export function checkHistory(previous, current) {
	assert.notEqual(current.version, original.version);
	assert.doesNotMatch(current.version, /test-upgrade/);
	assert.notEqual(
		current.integrity,
		"sha512-ALNZYMrUOC3PBEOLzK2jcftQnk2RIT+gREMkuvZBnDtMuJhUMhxv4J3u96tPNFSk3cb4rREfonCXdIsA2VSJNA==",
		"The first preview's disposable upgrade cannot be used as a second preview.",
	);
	if (!previous) return;
	for (const [file, expected] of [
		[name, "718a39f089f046f558d8e221a5578df5c03b396e073794ad263b62dc1033fc99"],
		[lock, "ba0644dae4e997fdaf094dc04232da02f67d78ef6c24db3b544260660466ce14"],
	]) {
		const bytes = readFileSync(join(previous, file));
		assert.equal(createHash("sha256").update(bytes).digest("hex"), expected);
	}
	for (const [path, record] of [
		[previous, original],
		[process.cwd(), current],
	]) {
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
export function rollback(previous, current) {
	const npm = process.env.npm_execpath;
	assert.ok(npm);
	checkHistory(previous, current);
	const copy = mkdtempSync(join(tmpdir(), "independent consumer "));
	function install(path, record) {
		for (const file of [name, lock, record.filename])
			copyFileSync(join(path, file), join(copy, file));
		execFileSync(
			process.execPath,
			[
				npm,
				"ci",
				"--ignore-scripts",
				"--offline",
				"--omit=dev",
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
		assert.equal(read(join(module, name)).version, record.version);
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
				[join(copy, "restart.mjs"), "host", "saved", stage],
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
		newWork.verify();
		install(previous, original);
		upgraded.verify();
		pending.resume();
		newWork.resume();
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
			notebooks: notebooks.length,
			attempts,
			writes,
			repeats,
		};
	} finally {
		rmSync(copy, { recursive: true, force: true });
	}
}
