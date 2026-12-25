import assert from "node:assert/strict";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { modelCheck, serverChecks } from "../src/check-connections.ts";
import type { ClientOptions } from "../src/client.ts";
import { checkSessions, installation } from "../src/doctor.ts";
import { brokenModel, moved, projects, startup } from "../src/first-launch.ts";
import { mcpSettings } from "../src/mcp-settings.ts";
import { connectServer } from "../src/mcp-tools.ts";
import { sessionFolder } from "../src/session-path.ts";
import { openSession } from "../src/sessions.ts";

function temporary(t: TestContext) {
	const path = realpathSync(mkdtempSync(join(tmpdir(), "launch test ")));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	return path;
}

test("only a bare unconfigured launch needs setup", (t) => {
	const cwd = temporary(t);
	const directory = join(cwd, "profile");
	const settings = projects({ directory, cwd });
	const broken = () => {
		throw new Error("private");
	};
	assert.deepEqual(
		startup({}, false, () => false, settings),
		{},
	);
	assert.equal(
		startup({}, false, () => true, settings),
		undefined,
	);
	assert.equal(startup({}, true, broken, settings), undefined);
	assert.deepEqual(startup({}, false, broken, settings), {
		problem: brokenModel,
	});
	for (const options of [{ host: "a" }, { model: "b" }, { project: "c" }])
		assert.equal(startup(options, false, broken, settings), undefined);
	assert.equal(existsSync(directory), false);
});

test("project choice belongs to the launch folder and survives a failed replacement", (t) => {
	const cwd = temporary(t);
	const directory = join(cwd, "profile");
	const settings = projects({ directory, cwd });
	const project = join(cwd, "another folder");
	const host = join(project, "trusted host.mjs");
	mkdirSync(project);
	writeFileSync(host, "throw new Error()");
	const pick = settings.select("another folder/trusted host.mjs");
	assert.deepEqual(pick, { host, project });
	assert.equal(settings.saved(), undefined);
	settings.save(pick.host);
	assert.throws(() => settings.select(project));
	assert.throws(() => settings.select("missing.mjs"));
	assert.deepEqual(projects({ directory, cwd }).saved(), pick);
	assert.equal(projects({ directory, cwd: project }).saved(), undefined);
	const options: ClientOptions = {};
	assert.equal(
		startup(options, false, () => false, settings),
		undefined,
	);
	assert.deepEqual(options, pick);
	const explicit = { model: "other" };
	startup(explicit, false, () => false, settings);
	assert.deepEqual(explicit, { model: "other" });
	renameSync(project, join(cwd, "moved folder"));
	assert.deepEqual(
		startup({}, false, () => true, settings),
		{ problem: moved },
	);
	settings.useModel();
	assert.equal(settings.saved(), undefined);
	renameSync(join(cwd, "moved folder"), project);
	settings.save(host);
	settings.useModel();
	assert.deepEqual(settings.saved(), pick);
});

test("installation checks the actual command and each startup module", (t) => {
	const root = temporary(t);
	const manifest = join(root, "package.json");
	const command = join(root, ".build", "cli.js");
	assert.throws(() => installation(command, root), /missing/);
	const valid = {
		name: "@acuo/theseus",
		bin: { theseus: ".build/cli.js" },
		version: "0.1.0-preview.1",
	};
	mkdirSync(dirname(command));
	writeFileSync(manifest, JSON.stringify({ ...valid, name: "unrelated" }));
	assert.throws(() => installation(command, root), /doesn't match/);
	writeFileSync(manifest, JSON.stringify(valid));
	for (const module of [
		"cli",
		"index",
		"terminal",
		"run",
		"notebook-command",
		"inspection-command",
	]) {
		assert.throws(() => installation(command, root), /missing/);
		writeFileSync(join(root, ".build", `${module}.js`), "");
	}
	assert.equal(installation(command, root), valid.version);
	assert.throws(() => installation(manifest, root), /doesn't match/);
});

test("a missing npm cache cannot hide a mismatched project pin", (t) => {
	const project = temporary(t);
	const modules = join(project, "node_modules");
	const root = join(modules, "@acuo", "theseus");
	const build = join(root, ".build");
	const command = join(build, "cli.js");
	mkdirSync(build, { recursive: true });
	for (const module of [
		"cli",
		"index",
		"terminal",
		"run",
		"notebook-command",
		"inspection-command",
	])
		writeFileSync(join(build, module + ".js"), "");
	const name = "@acuo/theseus";
	const version = "1.0.0";
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({
			name,
			bin: { theseus: ".build/cli.js" },
			version,
		}),
	);
	const pin = (value: string) =>
		JSON.stringify({
			packages: { [`node_modules/${name}`]: { version: value } },
		});
	const lock = join(project, "package-lock.json");
	const hidden = join(modules, ".package-lock.json");
	writeFileSync(lock, pin("2.0.0"));
	assert.throws(() => installation(command, root), /doesn't match/);
	assert.equal(existsSync(hidden), false);
	assert.equal(readFileSync(lock, "utf8"), pin("2.0.0"));
	writeFileSync(hidden, pin(version));
	assert.throws(() => installation(command, root), /doesn't match/);
	writeFileSync(lock, pin(version));
	assert.equal(installation(command, root), version);
	writeFileSync(hidden, pin("3.0.0"));
	assert.throws(() => installation(command, root), /doesn't match/);
});

test("checking storage doesn't create, migrate or repair a session", (t) => {
	const project = temporary(t);
	const directory = join(project, "profile", "sessions");
	const scope = { project, directory };
	const path = sessionFolder(scope);
	checkSessions(path);
	assert.deepEqual(readdirSync(project), []);
	writeFileSync(dirname(directory), "blocked");
	assert.throws(() => checkSessions(path));
	renameSync(dirname(directory), join(project, "blocked"));
	const session = openSession(scope);
	session.close();
	const file = join(path, "sessions.sqlite");
	const original = readFileSync(file);
	checkSessions(path);
	assert.deepEqual(readFileSync(file), original);
	writeFileSync(file, "broken");
	assert.throws(() => checkSessions(path));
	assert.equal(readFileSync(file, "utf8"), "broken");
});

test("diagnostics reject an unusable existing session table without changing it", (t) => {
	const folder = temporary(t);
	const path = join(folder, "sessions.sqlite");
	const db = new DatabaseSync(path);
	db.exec("CREATE TABLE turns(uuid TEXT)");
	db.close();
	const before = readFileSync(path);
	assert.throws(() => checkSessions(folder));
	assert.deepEqual(readFileSync(path), before);
});

test("doctor only requests a model list and never leaks provider errors or credentials", async (t) => {
	const directory = temporary(t);
	const calls: string[] = [];
	let status = 200;
	const server = createServer((request, reply) => {
		calls.push(`${request.method} ${request.url}`);
		reply.writeHead(status, { "content-type": "application/json" });
		reply.end(
			JSON.stringify({
				data: [{ id: "sample" }],
				error: { message: "private provider response" },
			}),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address === "object");
	assert.match((await modelCheck(undefined, directory)).message, /offline/);
	const file = join(directory, "models.json");
	const model = {
		name: "local",
		provider: "local",
		model: "sample",
		url: `http://127.0.0.1:${address.port}/v1`,
		keyEnv: "MODEL_TEST_KEY",
		contextTokens: 8192,
		outputTokens: 1024,
	};
	const content = JSON.stringify({ selected: model.name, profiles: [model] });
	writeFileSync(file, content);
	const result = await modelCheck(undefined, directory, {});
	assert.equal(result.failed, true);
	assert.match(result.message, /key environment variable MODEL_TEST_KEY/);
	assert.deepEqual(calls, []);
	const check = () =>
		modelCheck(undefined, directory, { MODEL_TEST_KEY: "private" });
	assert.match((await check()).message, /local.*available/);
	status = 401;
	const denied = await check();
	assert.match(denied.message, /key environment variable MODEL_TEST_KEY/);
	assert.doesNotMatch(denied.message, /private|provider response/);
	assert.deepEqual(calls, ["GET /v1/models", "GET /v1/models"]);
	await new Promise<void>((resolve) => server.close(() => resolve()));
	assert.match((await check()).message, /reach/);
	assert.equal(readFileSync(file, "utf8"), content);
});

test("doctor lists only chosen servers and does not run a resource operation", async (t) => {
	const directory = temporary(t);
	const scope = { directory, project: directory };
	const log = join(directory, "studio.log");
	const command = [
		process.execPath,
		fileURLToPath(new URL("./mcp-cli-server.mjs", import.meta.url)),
		"success",
		log,
	];
	assert.deepEqual(await serverChecks(scope), []);
	assert.deepEqual(readdirSync(directory), []);
	const { server, tools } = await connectServer(
		scope,
		"studio",
		{ command },
		new AbortController().signal,
	);
	const settings = mcpSettings(scope);
	writeFileSync(log, "");
	assert.deepEqual(await serverChecks(scope), []);
	assert.equal(readFileSync(log, "utf8"), "");
	const selected = settings.select(server, tools[1], true);
	const before = readFileSync(join(directory, "mcp.sqlite"));
	const [checked] = await serverChecks(scope);
	assert.match(checked.message, /studio.*lists the selected tools/);
	const records = readFileSync(log, "utf8");
	assert.match(records, /tools\/list/);
	assert.doesNotMatch(records, /tools\/call/);
	assert.deepEqual(readFileSync(join(directory, "mcp.sqlite")), before);
	assert.deepEqual(settings.list(), [selected]);
	settings.update(
		{ ...selected, endpoint: { command: [join(directory, "missing")] } },
		selected.revision,
	);
	const [problem] = await serverChecks(scope);
	assert.equal(problem.failed, true);
	assert.match(problem.message, /studio.*unavailable.*\/mcp/);
	assert.ok(!problem.message.includes(directory));
});

test("diagnostics leave an incomplete tool database untouched", async (t) => {
	const directory = temporary(t);
	const file = join(directory, "mcp.sqlite");
	writeFileSync(file, "", { mode: 0o600 });
	const [finding] = await serverChecks({ directory, project: directory });
	assert.equal(finding.failed, true);
	assert.equal(readFileSync(file).length, 0);
});
