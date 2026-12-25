import assert from "node:assert/strict";
import { once } from "node:events";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	connections,
	modelAction,
	type ModelOptions,
} from "../src/connections.ts";
import { openAIUrl } from "../src/provider.ts";

const signal = new AbortController().signal;

async function fixture(t: TestContext) {
	const directory = mkdtempSync(join(tmpdir(), "theseus models "));
	const file = join(directory, "models.json");
	const seen: { path?: string; auth?: string }[] = [];
	const server = createServer((req, res) => {
		seen.push({ path: req.url, auth: req.headers.authorization });
		if (req.url === "/unsupported/models") res.writeHead(405).end();
		else if (req.url === "/ambiguous/models")
			res.end('{"data":[{"id":"other","id":"local/id"}]}');
		else if (req.url === "/redirect/models")
			res.writeHead(307, { location: "/other/models" }).end();
		else if (req.url === "/reject/models")
			res.writeHead(401).end("private response");
		else if (req.url === "/wait/models") return;
		else
			res.end(
				JSON.stringify({ data: [{ id: "local/id" }, { id: "hosted-id" }] }),
			);
	});
	t.after(() => {
		server.closeAllConnections();
		server.close();
		rmSync(directory, { recursive: true, force: true });
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const url = `http://127.0.0.1:${addr.port}`;
	const env = {
		HOST_TOKEN: "synthetic-value",
		OPENAI_API_KEY: "never-use-for-overrides",
	};
	const read = () => connections({ directory, env });
	const addLocal =
		"add local local local/id --url " +
		url +
		"/v1/ --context 4096 --output 512";
	const addHosted = `add hosted openai hosted-id --url ${url}/hosted --key-env HOST_TOKEN`;
	return { file, url, seen, read, addLocal, addHosted };
}

test("a saved profile resolves after restart and carries settings without credentials", async (t) => {
	const { file, url, seen, read, addLocal, addHosted } = await fixture(t);
	assert.deepEqual(read().list(), []);
	assert.throws(() => read().resolve(), { code: "missing" });
	await read().select(addLocal, signal);
	const first = read().resolve();
	assert.deepEqual(first, {
		name: "local",
		provider: "local",
		url: `${url}/v1`,
		model: "local/id",
		contextTokens: 4096,
		outputTokens: 512,
	});
	await read().select(addHosted, signal);
	assert.equal(read().resolve().name, "hosted");
	assert.deepEqual(read().resolve("local"), first);
	assert.equal(read().resolve().name, "hosted");
	assert.deepEqual(
		read()
			.list()
			.map((c) => c.name),
		["local", "hosted"],
	);
	assert.deepEqual(seen, [
		{ path: "/v1/models", auth: undefined },
		{ path: "/hosted/models", auth: "Bearer synthetic-value" },
	]);
	assert.doesNotMatch(
		readFileSync(file, "utf8"),
		/synthetic-value|never-use-for-overrides/,
	);
	if (process.platform !== "win32")
		assert.equal(statSync(file).mode & 0o077, 0);
});

test("invalid or rejected setup preserves the previous selection and never follows redirects", async (t) => {
	const { file, seen, read, addLocal, addHosted, url } = await fixture(t);
	await read().select(addLocal, signal);
	const before = readFileSync(file);
	for (const [argument, code] of [
		["missing", "missing"],
		[addHosted.replace("HOST_TOKEN", "UNSET"), "credentials"],
		[addHosted.replace(" --key-env HOST_TOKEN", ""), "setup"],
		[addHosted.replace(url, `${url}?token=value`), "setup"],
		[addHosted.replace("127.0.0.1", "user:pass@127.0.0.1"), "setup"],
		[addLocal.replace("--context 4096", "--context 32"), "setup"],
		[`${addLocal} --output 1`, "usage"],
		[`${addLocal} --key synthetic-value`, "usage"],
		[addLocal.replace("local/id", "missing"), "model"],
		[addLocal.replace("/v1/", "/ambiguous"), "invalid"],
		[addHosted.replace("/hosted ", "/reject "), "credentials"],
		[addHosted.replace("/hosted ", "/redirect "), "unreachable"],
	]) {
		await assert.rejects(read().select(argument, signal), { code });
		assert.deepEqual(readFileSync(file), before);
	}
	assert.equal(seen.length, 5);
	assert.ok(!JSON.stringify(seen).includes("never-use-for-overrides"));
	const stop = new AbortController();
	const pending = read().select(addLocal.replace("/v1/", "/wait"), stop.signal);
	stop.abort();
	await assert.rejects(pending, { name: "AbortError" });
	assert.deepEqual(readFileSync(file), before);
	writeFileSync(file, "invalid");
	assert.throws(() => read().resolve(), { code: "storage" });
	await assert.rejects(read().select(addLocal, signal), { code: "storage" });
	assert.equal(readFileSync(file, "utf8"), "invalid");
});

test("a chat-only endpoint is selectable and becomes the default after its first valid reply", async (t) => {
	const { read, addLocal, addHosted } = await fixture(t);
	await read().select(addHosted, signal);
	const chosen = await read().select(
		addLocal.replace("/v1/", "/unsupported"),
		signal,
	);
	assert.equal(chosen.connection.name, "local");
	assert.equal(read().resolve().name, "hosted");
	chosen.confirm?.();
	assert.equal(read().resolve().name, "local");
	await read().select("hosted", signal);
	chosen.confirm?.();
	assert.equal(read().resolve().name, "hosted");
});

test("the picker changes only the next selection, respects custom hosts and keeps errors safe", async (t) => {
	const { read, addLocal, addHosted, seen } = await fixture(t);
	const notices: string[] = [];
	let selected: number | undefined;
	let labels: string[] = [];
	const options: ModelOptions = {};
	const shell = {
		options,
		show: (line: string) => notices.push(line),
		present: (
			_title: string,
			choices: string[],
			choose: (index: number | undefined, signal: AbortSignal) => Promise<void>,
		) => {
			labels = choices;
			return choose(selected, signal);
		},
	};
	const command = modelAction(read());
	await command.run(shell, "", signal);
	assert.match(notices.pop() ?? "", /\/model add/);
	await command.run(shell, addLocal, signal);
	const pending = options.selection;
	await command.run(shell, addHosted, signal);
	assert.equal(options.model, "hosted");
	assert.equal(pending?.connection.name, "local");
	await command.run(shell, "", signal);
	assert.equal(labels.length, 2);
	assert.equal(options.model, "hosted");
	selected = 0;
	await command.run(shell, "", signal);
	assert.equal(options.model, "local");
	await command.run(shell, "invalid", signal);
	assert.equal(options.model, "local");
	assert.match(notices.at(-1) ?? "", /saved model/);
	assert.doesNotMatch(
		JSON.stringify([notices, labels]),
		/HOST_TOKEN|synthetic-value/,
	);
	const requests = seen.length;
	const host = modelAction(read(), async () => ["custom", "alternate"]);
	options.host = "orders.mjs";
	await host.run(shell, "", signal);
	assert.deepEqual(labels, ["custom", "alternate"]);
	assert.equal(options.model, "custom");
	assert.equal(options.selection, undefined);
	await host.run(shell, "unknown", signal);
	assert.equal(options.model, "custom");
	await host.run(shell, "alternate", signal);
	assert.equal(options.model, "alternate");
	assert.equal(read().resolve().name, "local");
	assert.equal(seen.length, requests);
});

test("the hosted default uses the official endpoint and an environment reference", async (t) => {
	const { read } = await fixture(t);
	assert.equal(openAIUrl, "https://api.openai.com/v1");
	const profile = read().parse("add primary openai account-model");
	assert.equal(profile.url, openAIUrl);
	assert.equal(profile.keyEnv, "OPENAI_API_KEY");
});

test("saved credentials cannot appear in later settings or endpoint checks", async (t) => {
	const { file, seen, read, addLocal, addHosted } = await fixture(t);
	await read().select(addHosted, signal);
	const before = readFileSync(file);
	for (const settings of [
		addLocal.replace("add local ", "add synthetic-value "),
		addLocal.replace("local/id", "synthetic-value"),
		addLocal.replace("/v1/", "/synthetic-value/"),
		addLocal.replace("/v1/", "/synthetic%2Dvalue/"),
		addLocal.replace("local/id", "synthetic-\u200bvalue"),
	]) {
		await assert.rejects(read().select(settings, signal), {
			code: "sensitive",
		});
		assert.deepEqual(readFileSync(file), before);
	}
	assert.equal(seen.length, 1);
	const original = JSON.parse(before.toString());
	original.profiles[0].model = "synthetic-value";
	writeFileSync(file, JSON.stringify(original));
	assert.throws(() => read().list(), { code: "storage" });
});

test("retry restores a pending save and protects a newer selection across restarts", async (t) => {
	const { read, addHosted, addLocal } = await fixture(t);
	const fresh = addLocal
		.replace("add local ", "add fresh ")
		.replace("/v1/", "/unsupported");
	await read().select(addHosted, signal);
	const first = await read().select(fresh, signal);
	assert.equal(read().resolve().name, "hosted");
	read().restore(first.connection, first.deferred, {}).confirm?.();
	assert.equal(read().resolve().name, "fresh");
	const choice = await read().select(fresh.replace("fresh", "second"), signal);
	await read().select(addHosted, signal);
	read().restore(choice.connection, choice.deferred, {}).confirm?.();
	assert.equal(read().resolve().name, "hosted");
	assert.equal(read().resolve("second").url, first.connection.url);
	const other = await read().select(fresh.replace("fresh", "third"), signal);
	const updated = await read().select(
		addLocal.replace("add local ", "add third "),
		signal,
	);
	read().restore(other.connection, other.deferred, {}).confirm?.();
	assert.deepEqual(read().resolve("third"), updated.connection);
	const fourth = await read().select(fresh.replace("fresh", "fourth"), signal);
	const fifth = await read().select(fresh.replace("fresh", "fifth"), signal);
	read()
		.restore(fourth.connection, fourth.deferred, {
			selection: fifth,
			model: "fifth",
		})
		.confirm?.();
	assert.equal(read().resolve("fourth").name, "fourth");
	assert.equal(read().resolve().name, "third");
	fifth.confirm?.();
	assert.equal(read().resolve().name, "fifth");
});

test("retry accepts budget corrections only for the original provider, model, URL and credential", async (t) => {
	const { read, addLocal, addHosted } = await fixture(t);
	const original = await read().select(addLocal, signal);
	const edited = await read().select(
		addLocal.replace(
			"--context 4096 --output 512",
			"--context 8192 --output 768",
		),
		signal,
	);
	assert.deepEqual(
		read().restore(original.connection, undefined, {}).connection,
		edited.connection,
	);
	for (const argument of [
		addHosted.replace("add hosted ", "add local "),
		addLocal.replace("/v1/", "/other/"),
		addLocal.replace("local/id", "hosted-id"),
		`${addLocal} --key-env HOST_TOKEN`,
	]) {
		const next = await read().select(argument, signal);
		assert.deepEqual(
			read().restore(original.connection, undefined, {
				model: "local",
				selection: next,
			}).connection,
			original.connection,
		);
	}
});
