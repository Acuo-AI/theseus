import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
	mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { interactive } from "./terminal-client.mjs";

function fixture() {
	const require = createRequire(process.argv[1]);
	const name = require.resolve("@napi-rs/keyring");
	const sample = "synthetic-key-788a";
	require.cache[name] = {
		exports: {
			Entry: class {
				constructor(service, user) {
					if (service !== "Acuo Theseus") throw Error();
					this.id = user;
				}
				setPassword(value) {
					if (process.env.TEST_VAULT === "locked" || value !== sample)
						throw Error();
					writeFileSync("vault-id", this.id);
				}
				getPassword() {
					return readFileSync("vault-id", "utf8") === this.id ? sample : null;
				}
				deletePassword() {
					unlinkSync("vault-id");
				}
			},
		},
	};
	globalThis.fetch = async (url, init) => {
		const target = new URL(url);
		if (target.hostname === "slow.example") {
			return new Promise((resolve, reject) => {
				const timer = setTimeout(
					() => resolve(Response.json({ data: [{ id: "delayed" }] })),
					1500,
				);
				init.signal.addEventListener(
					"abort",
					() => {
						clearTimeout(timer);
						reject(init.signal.reason);
					},
					{ once: true },
				);
			});
		}
		if (target.hostname === "empty.example") return Response.json({ data: [] });
		if (init.method !== "GET" || init.body || init.redirect !== "error")
			throw Error();
		if (target.hostname === "127.0.0.1" || target.hostname === "[::1]") {
			if (
				init.headers.authorization &&
				init.headers.authorization !== "Bearer " + sample
			)
				throw Error();
			const match = target.hostname === "127.0.0.1" && target.port === "11434";
			return Response.json({ data: match ? [{ id: "nearby-model" }] : [] });
		}
		if (
			!["api.openai.com", "api.anthropic.com", "openrouter.ai"].includes(
				target.hostname,
			)
		)
			throw Error();
		if (
			!target.pathname.endsWith("/v1/models") ||
			init.headers.authorization !== "Bearer " + sample
		)
			throw Error();
		if (
			target.hostname === "api.anthropic.com" &&
			init.headers["anthropic-version"] !== "2023-06-01"
		)
			throw Error();
		return Response.json({
			data: [{ id: "first-model" }, { id: "second/model" }],
		});
	};
}
const setup = [
	'import {createRequire} from "node:module"',
	'import {writeFileSync,readFileSync,unlinkSync} from "node:fs"',
	"(" + fixture.toString() + ")()",
].join(";");
const down = "\x1b[B";
const esc = "\x1b";
const idle = "Ctrl+D to exit.";
for (const provider of [
	"local",
	"openai",
	"anthropic",
	"openrouter",
	"cancel",
	"locked",
]) {
	const dir = mkdtempSync(join(tmpdir(), "Theseus picker "));
	const env = {
		...process.env,
		HOME: dir,
		USERPROFILE: dir,
		NO_COLOR: "1",
		TEST_VAULT: provider,
	};
	for (const name of [
		"OPENAI_API_KEY",
		"ANTHROPIC_API_KEY",
		"OPENROUTER_API_KEY",
	])
		delete env[name];
	if (provider === "openrouter") env.OPENROUTER_API_KEY = "synthetic-key-788a";
	const original = join(dir, ".theseus", "models.json");
	const extra = join(dir, ".theseus", "models-v2.json");
	const file = provider === "local" ? original : extra;
	const launch = () =>
		interactive({
			cwd: dir,
			env,
			timeout: 18000,
			fixture: setup,
			killSignal: "SIGKILL",
		});
	try {
		const client = launch();
		await client.see("Try Theseus without a model");
		await client.see("nearby-model", down + "\r");
		const local = provider === "local";
		if (local) {
			await client.see("> nearby-model", down.repeat(5));
			await client.see("will use nearby-model", "\r");
		} else {
			const index =
				provider === "anthropic" ? 1 : provider === "openrouter" ? 2 : 0;
			if (provider === "openrouter")
				await client.see("Type to filter", down.repeat(index) + "\r");
			else {
				await client.see("Paste API key", down.repeat(index) + "\r");
				await client.see("credential store", "\r");
				await client.see("********", "\x1b[200~synthetic-key-788a\x1b[201~");
				if (provider === "cancel") {
					await client.see("Paste API key", esc);
					assert.ok(!existsSync(file));
					assert.ok(!existsSync(original));
					assert.ok(!existsSync(join(dir, "vault-id")));
					assert.doesNotMatch(await client.leave(), /synthetic-key/);
					continue;
				}
				await client.see("Type to filter", "\r");
			}
			await client.see("> second/model", "sec");
			if (provider === "locked") {
				await client.see("Unlock your credential store", "\r");
				assert.ok(!existsSync(file));
				assert.ok(!existsSync(original));
				assert.doesNotMatch(await client.leave(), /synthetic-key/);
				continue;
			}
			await client.see("will use second/model", "\r");
		}
		await client.see(idle);
		assert.doesNotMatch(await client.leave(), /synthetic-key/);
		const raw = readFileSync(file, "utf8");
		assert.doesNotMatch(raw, /synthetic-key/);
		const {
			profiles: [saved],
		} = JSON.parse(raw);
		assert.equal(saved.provider, provider);
		if (provider === "openrouter")
			assert.equal(saved.keyEnv, "OPENROUTER_API_KEY");
		else if (!local) assert.ok(saved.keyId && !saved.keyEnv);
		const next = launch();
		await next.see(idle);
		if (provider === "openai") {
			await next.see(
				"The next request will use",
				"/model add second/model openai second/model --context 32768 --output 4096\r",
			);
			const updated = JSON.parse(readFileSync(file, "utf8")).profiles[0];
			assert.equal(updated.keyId, saved.keyId);
			assert.equal(updated.contextTokens, 32768);
			assert.equal(updated.outputTokens, 4096);
			await next.see(idle);
		}
		await next.see("Choose a model", "/model\r");
		await next.see("The next request will use", "\r");
		await next.see(idle);
		if (!local) {
			assert.ok(!existsSync(original));
			await next.see(
				"will use office",
				"/model add office local nearby-model --url http://127.0.0.1:11434/v1\r",
			);
			await next.see(idle);
			const before = readFileSync(original, "utf8");
			const previous = JSON.parse(before);
			assert.equal(previous.selected, "office");
			assert.deepEqual(previous.profiles, [
				{
					name: "office",
					model: "nearby-model",
					provider: "local",
					url: "http://127.0.0.1:11434/v1",
					contextTokens: 8192,
					outputTokens: 1024,
				},
			]);
			await next.see("will use second/model", "/model second/model\r");
			await next.see(idle);
			assert.equal(readFileSync(original, "utf8"), before);
			await next.see("will use office", "/model office\r");
			await next.see(idle);
			assert.deepEqual(
				JSON.parse(readFileSync(original, "utf8")).profiles,
				previous.profiles,
			);
			assert.doesNotMatch(readFileSync(extra, "utf8"), /synthetic-key/);
		}
		assert.doesNotMatch(await next.leave(), /synthetic-key/);
		if (!local) {
			const again = launch();
			await again.see(idle);
			await again.see("will use second/model", "/model second/model\r");
			await again.see(idle);
			assert.doesNotMatch(await again.leave(), /synthetic-key/);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
console.log(
	"Automatic discovery, cloud selection, hidden paste, credential recovery and restart passed.",
);

const project = mkdtempSync(join(tmpdir(), "model switch "));
const local = {
	name: "studio",
	model: "nearby-model",
	provider: "local",
	url: "http://127.0.0.1:11434/v1",
	keyEnv: "STUDIO_KEY",
	contextTokens: 32768,
	outputTokens: 4096,
};
const slow = {
	...local,
	name: "check",
	model: "delayed",
	url: "https://slow.example/v1",
};
const file = join(project, ".theseus", "models.json");
const env = {
	...process.env,
	HOME: project,
	USERPROFILE: project,
	NO_COLOR: "1",
	STUDIO_KEY: "synthetic-key-788a",
};
const options = {
	cwd: project,
	env,
	timeout: 20000,
	killSignal: "SIGKILL",
	fixture: setup,
};
try {
	mkdirSync(join(project, ".theseus"));
	writeFileSync(
		file,
		JSON.stringify({ selected: "studio", profiles: [local, slow] }),
	);
	const shell = interactive(options);
	await shell.see(idle);
	await shell.see("Choose a model", "/model\r");
	await shell.see("Checking the connection", down + "\r");
	await shell.see("Choose a model", esc);
	await shell.see("nearby-model  127.0.0.1:11434");
	assert.equal(JSON.parse(readFileSync(file, "utf8")).selected, "studio");
	await shell.see("will use studio", down.repeat(7) + "\r");
	await shell.see(idle);
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).profiles, [
		local,
		slow,
	]);
	await shell.see("Choose a model", "/model\r");
	await shell.see("API base URL", down.repeat(5) + "\r");
	await shell.see("List models", "https://empty.example/v1\r");
	await shell.see("Enter the model ID", "\r");
	await shell.see("server doesn't list models", "unlisted\r");
	await shell.see(idle);
	assert.equal(JSON.parse(readFileSync(file, "utf8")).selected, "studio");
	assert.doesNotMatch(await shell.leave(), /synthetic-key/);
} finally {
	rmSync(project, { recursive: true, force: true });
}
