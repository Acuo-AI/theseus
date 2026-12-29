import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import {
	checkHistory,
	replay,
	rollback,
	typecheck,
} from "./preview-history.mjs";

const npm = process.env.npm_execpath;
assert.ok(npm, "Run npm run verify with both expected SHA-512 values");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const { original, upgrade, bin, dependencies, devDependencies } =
	read("preview.json");
assert.deepEqual(bin, { theseus: ".build/cli.js" });
const name = "@acuo/theseus";
const installed = `node_modules/${name}`;
const [expected, expectedUpgrade, previous, second, third] =
	process.argv.slice(2);
assert.equal(
	original.integrity,
	expected,
	"Supply the original SHA-512 integrity from the builder",
);
assert.notEqual(original.version, upgrade.version);
assert.equal(
	upgrade.integrity,
	expectedUpgrade,
	"Supply the upgrade SHA-512 integrity from the builder",
);
assert.notEqual(original.integrity, upgrade.integrity);
function checkArchive(record) {
	assert.equal(record.name, name);
	assert.equal(record.filename, `acuo-theseus-${record.version}.tgz`);
	const digest = createHash("sha512")
		.update(readFileSync(record.filename))
		.digest("base64");
	assert.equal(
		`sha512-${digest}`,
		record.integrity,
		"Archive integrity mismatch",
	);
}
assert.match(upgrade.version, /-test-upgrade$/);
checkHistory(previous, original, second, third);
checkArchive(original);
checkArchive(upgrade);

const installs = [];
const examples = [];
const checks = new Set();
mkdirSync("verification", { recursive: true });
const output = mkdtempSync(resolve("verification", "run-"));

const manifests = ["package.json", "package-lock.json"].map((file) => [
	file,
	readFileSync(file),
]);
function checkPin(record) {
	const pin = `file:${record.filename}`;
	const manifest = read("package.json");
	const lock = read("package-lock.json");
	assert.deepEqual(manifest.dependencies, { [name]: pin });
	assert.deepEqual(lock.packages[""].dependencies, manifest.dependencies);
	assert.deepEqual(manifest.devDependencies, devDependencies);
	assert.deepEqual(lock.packages[""].devDependencies, devDependencies);
	for (const path of Object.keys(lock.packages))
		assert.doesNotMatch(path, /node_modules\/@deepseek-ai\//);
	const entry = lock.packages[installed];
	assert.equal(entry.resolved, pin);
	assert.equal(entry.version, record.version);
	assert.equal(entry.license, "Apache-2.0");
	assert.equal(entry.integrity, record.integrity);
	assert.deepEqual(entry.bin, bin);
	assert.deepEqual(entry.dependencies, dependencies);
	assert.ok(!entry.link && !entry.dev);
}

function runNpm(...args) {
	execFileSync(
		process.execPath,
		[npm, ...args, "--ignore-scripts", "--no-fund", "--no-audit"],
		{ stdio: "inherit" },
	);
}

function run(...args) {
	execFileSync(process.execPath, args, { stdio: "inherit" });
	checks.add(args[0]);
}

function example(file, expected) {
	const observed = execFileSync(process.execPath, [file], {
		encoding: "utf8",
	}).trim();
	assert.equal(observed, expected);
	console.log(observed);
	examples.push({ file, observed });
}

function checkCommand(record) {
	const windows = process.platform === "win32";
	const launcher = join("node_modules", ".bin", "theseus");
	const target = join(installed, bin.theseus);
	assert.ok(readFileSync(target, "utf8").startsWith("#!/usr/bin/env node\n"));
	if (windows) {
		for (const extension of ["", ".cmd", ".ps1"]) {
			const shim = readFileSync(launcher + extension, "utf8").replaceAll(
				"\\",
				"/",
			);
			assert.ok(shim.includes(`../${name}/${bin.theseus}`));
		}
	} else {
		assert.equal(realpathSync(launcher), realpathSync(target));
	}

	const profile = mkdtempSync(resolve("empty profile "));
	const options = {
		cwd: profile,
		encoding: "utf8",
		timeout: 15000,
		input: "untouched input",
		env: {
			PATH: process.env.PATH,
			SystemRoot: process.env.SystemRoot,
			ComSpec: process.env.ComSpec,
			PATHEXT: process.env.PATHEXT,
			USERPROFILE: profile,
			HOME: profile,
			APPDATA: profile,
			LOCALAPPDATA: profile,
			XDG_CONFIG_HOME: profile,
			XDG_STATE_HOME: profile,
		},
	};
	const local = join("..", launcher);
	const invoke = (...args) =>
		windows
			? spawnSync("cmd.exe", ["/d", "/c", `${local}.cmd`, ...args], options)
			: spawnSync(local, args, options);
	const help = invoke("--help");
	assert.ifError(help.error);
	assert.equal(help.status, 0, help.stderr);
	assert.equal(help.stderr, "");
	assert.ok(help.stdout.includes(`Theseus ${record.version}\n`));
	assert.match(help.stdout, /theseus --help/);
	assert.match(help.stdout, /theseus inspect --last/);
	assert.match(help.stdout, /theseus demo .*--recovery .*--model/);
	assert.match(help.stdout, /theseus resume notebook/);
	assert.ok(!help.stdout.includes("\x1b"));
	const doctor = invoke("doctor");
	assert.ifError(doctor.error);
	assert.equal(doctor.status, 0, doctor.stderr);
	assert.equal(doctor.stderr, "");
	assert.ok(doctor.stdout.includes(`Theseus ${record.version} is installed.`));
	assert.match(doctor.stdout, /demo offline/);
	const invalid = invoke("unknown-command", "private-argument");
	assert.ifError(invalid.error);
	assert.equal(invalid.status, 2);
	assert.equal(invalid.stdout, "");
	assert.match(invalid.stderr, /theseus --help/);
	assert.doesNotMatch(invalid.stderr, /private-argument/);
	assert.ok(!invalid.stderr.includes("\x1b"));
	const imports = spawnSync(
		process.execPath,
		[resolve("imports.mjs")],
		options,
	);
	assert.ifError(imports.error);
	assert.equal(imports.status, 0, imports.stderr);
	assert.equal(imports.stdout, "");
	assert.equal(imports.stderr, "");
	assert.deepEqual(readdirSync(profile), []);
	rmdirSync(profile);
	console.log(
		`theseus --help, invalid input and quiet imports passed for ${record.version}`,
	);
	return {
		help: { status: help.status, stdout: help.stdout },
		doctor: { status: doctor.status, stdout: doctor.stdout },
		invalid: { status: invalid.status, stderr: invalid.stderr },
		imports: imports.status,
	};
}

function install(record, step) {
	checkArchive(record);
	checkPin(record);
	const runtimeOnly = step === "pinned";
	runNpm(
		"ci",
		...(runtimeOnly ? ["--omit=dev", "--omit=optional"] : ["--include=dev"]),
		...(step === "original" ? [] : ["--offline"]),
	);
	checkPin(record);
	assert.ok(!existsSync("node_modules/@deepseek-ai"));
	const manifest = read(join(installed, "package.json"));
	assert.equal(manifest.name, name);
	assert.equal(manifest.version, record.version);
	assert.equal(Object.hasOwn(manifest.exports, "./dsh"), false);
	for (const file of ["dsh.js", "dsh.d.ts"])
		assert.equal(existsSync(join(installed, ".build", file)), false);
	assert.equal(manifest.license, "Apache-2.0");
	assert.deepEqual(manifest.bin, bin);
	assert.deepEqual(manifest.dependencies, dependencies);
	assert.equal(manifest.scripts, undefined);
	assert.equal(manifest.devDependencies, undefined);
	assert.equal(manifest.private, undefined);
	assert.match(
		readFileSync(join(installed, "LICENSE"), "utf8"),
		/Apache License\s+Version 2\.0, January 2004/,
	);
	assert.match(
		readFileSync(join(installed, "THIRD-PARTY-NOTICES.md"), "utf8"),
		/MIT License/,
	);
	for (const [dep, version] of Object.entries({
		...dependencies,
		...(runtimeOnly ? {} : devDependencies),
	})) {
		assert.equal(
			read(join("node_modules", dep, "package.json")).version,
			version,
		);
	}
	console.log(step, record.name, record.version, record.integrity);
	installs.push({ step, ...record, ...checkCommand(record) });
	example("collect.mjs", "red kite");
	if (step === "original") {
		run("answers.mjs");
		run("deliverables.mjs");
	}
	if (runtimeOnly) {
		assert.ok(!existsSync("node_modules/typescript"));
		assert.ok(!existsSync("node_modules/@modelcontextprotocol/server"));
		run("acp.mjs");
		run("interrupt.mjs");
		run("sessions.mjs");
		run("notebook.mjs");
		run("inspection.mjs");
		run("delivery.mjs");
		run("summary-usage.mjs");
		run("evidence.mjs");
		run("continued-evidence.mjs");
		run("reused-evidence.mjs");
		run("session-handoffs.mjs");
		run("workers.mjs");
		run("worker-access.mjs");
		run("worker-evidence.mjs");
		run("worker-receipts.mjs");
		run("worker-recovery.mjs");
		run("worker-restart.mjs");
		const project = mkdtempSync(resolve("other host "));
		try {
			writeFileSync(
				join(project, "package.json"),
				JSON.stringify({ private: true }),
			);
			cpSync(installed, join(project, installed), { recursive: true });
			for (const file of [
				"session-host.mjs",
				"steering-host.mjs",
				"recovery-host.mjs",
			])
				copyFileSync(file, join(project, file));
			run("steering.mjs", join(project, "steering-host.mjs"));
			run(
				"session-handoffs.mjs",
				"installed",
				join(project, "session-host.mjs"),
			);
		} finally {
			rmSync(project, { recursive: true, force: true });
		}
		example("dispatch.mjs", "12");
	}
}

const npmVersion = execFileSync(process.execPath, [npm, "--version"], {
	encoding: "utf8",
}).trim();
console.log(process.platform, process.arch, process.version, npmVersion);
install(original, "original");
run(...typecheck);
for (const script of ["calculator.mjs", "dispatch.mjs", "engine.mjs"])
	example(script, "12");
example("recovery.mjs", "Iris and Moss. 2 writes.");
run("assignments.mjs");
run("assignment-evidence.mjs");
run("foreground-evidence.mjs");
example("orders.mjs", "Order 218 ships on May 12.");
run("orders-host.mjs");
run("preview-orders.mjs", output);
run("pipeline.mjs");
run("permissions-client.mjs");
run("process-client.mjs");
for (const script of [
	"host.mjs",
	"engine-comparison.mjs",
	"placement.mjs",
	"restart.mjs",
])
	run(script);
run("terminal.mjs");
run("first-launch.mjs");
run("model-client.mjs");
run("model-setup.mjs");
run("compaction.mjs");
run("web-client.mjs");
run("reads.mjs");
run("selection.mjs");
run("mcp.mjs", resolve("mcp-server.mjs"));
run("mcp-client.mjs");

for (const [file, bytes] of manifests)
	assert.deepEqual(readFileSync(file), bytes);
install(original, "pinned");
const files = mkdtempSync(resolve("file workspace "));
try {
	run("file-client.mjs", files);
	try {
		runNpm("install", "--offline", "--save-exact", `./${upgrade.filename}`);
		install(upgrade, "updated");
		run("file-client.mjs", files, "updated");
	} finally {
		for (const [file, bytes] of manifests) writeFileSync(file, bytes);
	}
	install(original, "restored");
	run("file-client.mjs", files, "restored");
} finally {
	rmSync(files, { recursive: true, force: true });
}
for (const script of [
	"stable-history.mjs",
	"retained-evidence.mjs",
	"preference-context.mjs",
	"checklist.mjs",
	"checklist-order.mjs",
])
	run(script);

const native = replay(process.cwd(), "native");
checks.add("engine-parity.mjs");
const history = previous
	? rollback(previous, original, second, native, third)
	: null;
if (!history)
	console.log(
		"Pass the saved preview folders in order after the two digests to check rollback.",
	);
const orders = read(join(output, "orders.json"));
assert.equal(orders.integrity, expected);
assert.equal(orders.version, original.version);
assert.equal(orders.platform, process.platform);
const comparison = {
	platform: process.platform,
	arch: process.arch,
	node: process.version,
	npm: npmVersion,
	keyboard: orders.keyboard,
	providers: "Loopback fixtures only",
	installs,
	examples,
	checks: [...checks],
	history,
	orders: orders.orders,
	usage: orders.usage,
};
writeFileSync(
	join(output, "comparison.json"),
	JSON.stringify(comparison, null, 2),
);
if (history) {
	for (const { client, scenario, option, attempts, changes } of orders.orders)
		console.log(
			"Order",
			client,
			scenario,
			...(option ? [option] : []),
			attempts,
			"attempts,",
			changes,
			"changes",
		);
	const { requests, summaries, tokens, cost } = orders.usage;
	console.log("Loopback usage", { requests, summaries, tokens, cost });
	console.log("Restored", history.restored.version, history.restored.integrity);
}
console.log("Comparison saved in", relative(process.cwd(), output));
