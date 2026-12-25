import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as next } from "node:timers/promises";
import { connections } from "../src/connections.ts";
import { availableModels, providers, type Provider } from "../src/provider.ts";
import {
	nearbyDevices,
	nearby,
	discoverModels,
	discoverySettings,
	type LocalModel,
} from "../src/model-discovery.ts";

const home = {
	name: "en0",
	prefix: "192.168.5.0",
	address: "192.168.5.7",
	netmask: "255.255.255.0",
	id: "office",
};

test("the saved network must still be attached and local", (t) => {
	const interfaces = [
		"192.168.5.7",
		"192.168.5.10",
		"192.0.2.1",
		"127.0.0.1",
	].map((address) => ({
		address,
		internal: false,
		netmask: home.netmask,
		family: "IPv4" as const,
		mac: "00:00:00:00:00:00",
		cidr: null,
	}));
	const [network, ...rest] = nearby({ en0: interfaces });
	assert.equal(network.prefix, home.prefix);
	assert.equal(rest.length, 0);
	const directory = mkdtempSync(join(tmpdir(), "picker "));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const config = discoverySettings(directory, () =>
		nearby({ en0: interfaces }),
	);
	config.choose(network);
	assert.deepEqual(config.selected(), network);
	assert.equal(discoverySettings(directory, () => []).selected(), undefined);
	config.choose();
	assert.equal(config.selected(), undefined);
});

test("only nearby devices on the chosen network become model sources", () => {
	const table = [
		"? (192.168.5.11) at 2:0:fa:a0:45:1 on en0 ifscope",
		"192.168.5.12   0x1   0x2   04:c1:23:12:45:65  *   en0",
		"   192.168.5.13   08-01-02-03-04-05    dynamic",
		"   192.168.5.13   08-01-02-03-04-05    dynamic",
		"   192.168.5.7    08-01-02-03-04-05    dynamic",
		"? (192.168.5.28) at 2:0:fa:a0:45:1 on en1 ifscope",
		"192.168.5.28   0x1   0x2   04:c1:23:12:45:65  *   en1",
		"? (192.168.6.11) at 2:0:fa:a0:45:1 on en1 ifscope",
		"   192.168.5.255  ff-ff-ff-ff-ff-ff    static",
		"192.168.5.18   0x1   0x0   00:00:00:00:00:00  *   en0",
		"? (192.168.5.14) at (incomplete) on en0",
		"192.0.2.11    04:c1:23:12:45:65",
	].join("\n");
	assert.deepEqual(nearbyDevices(home, table), [
		"192.168.5.11",
		"192.168.5.12",
		"192.168.5.13",
	]);
});

test("automatic discovery only requests catalogs, deduplicates and stops on exit", async (t) => {
	let found: LocalModel[] = [];
	const calls: string[] = [];
	const headers: RequestInit[] = [];
	let stopped = false;
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		calls.push(url);
		headers.push(init);
		if (url === "http://192.168.5.11:1234/v1/models")
			return Response.json({
				data: [{ id: "studio" }, { id: "studio" }, { id: "bad\u001bcommand" }],
			});
		if (url === "http://127.0.0.1:11434/v1/models")
			return Response.json({ data: [{ id: "local" }] });
		if (url === "http://192.168.5.12:8000/v1/models")
			return Response.json({ data: [{ id: "device" }] });
		return Response.json({ error: "offline" }, { status: 404 });
	});
	const stop = discoverModels(
		home,
		(v) => {
			found = v;
		},
		(_, signal, emit) => {
			signal.addEventListener("abort", () => {
				stopped = true;
			});
			emit("http://192.168.5.11:1234/v1");
			emit("http://192.168.5.11:1234/v1");
		},
		availableModels,
		async () => ["192.168.5.11", "192.168.5.12"],
	);
	t.after(stop);
	await next();
	assert.deepEqual(found.map((c) => c.model).sort(), [
		"device",
		"local",
		"studio",
	]);
	assert.equal(new Set(calls).size, calls.length);
	assert.ok(calls.every((url) => url.endsWith("/v1/models")));
	for (const h of headers) {
		assert.equal(h.method, "GET");
		assert.equal(h.body, undefined);
		assert.deepEqual(h.headers, {});
		assert.equal(h.redirect, "error");
	}
	stop();
	assert.equal(stopped, true);
	assert.ok(headers.every((h) => h.signal?.aborted));
});

test("ordinary launches and closed pickers don't continue model discovery", async () => {
	let calls = 0;
	const stop = discoverModels(
		undefined,
		() => {
			calls++;
		},
		() => assert.fail(),
		async () => ["late"],
		async () => assert.fail(),
	);
	stop();
	await next();
	assert.equal(calls, 0);
});

for (const provider of Object.keys(providers) as Provider[]) {
	test(
		provider + " uses its own key and catalog and restores the chosen model",
		async (t) => {
			const directory = mkdtempSync(join(tmpdir(), "profiles "));
			t.after(() => rmSync(directory, { recursive: true, force: true }));
			const preset = providers[provider];
			const env = { [preset.keyEnv]: "fixture-value-only" };
			const calls: { url: string; options: RequestInit }[] = [];
			const profiles = connections({ directory, env });
			const model = profiles.parse("add office " + provider + " chosen-id");
			assert.equal(model.keyEnv, preset.keyEnv);
			assert.equal(model.url, preset.url);
			t.mock.method(
				globalThis,
				"fetch",
				async (url: string, options: RequestInit) => {
					calls.push({ url, options });
					if (provider === "anthropic" && !url.includes("after_id="))
						return Response.json({
							data: [{ id: "first" }],
							last_id: "first",
							has_more: true,
						});
					return Response.json({ data: [{ id: "chosen-id" }] });
				},
			);
			await profiles.select(model, new AbortController().signal);
			assert.deepEqual(connections({ directory, env }).resolve(), model);
			assert.equal(calls.length, provider === "anthropic" ? 2 : 1);
			assert.equal(calls[0].url, preset.url + "/models");
			const headers = new Headers(calls[0].options.headers);
			assert.equal(headers.get("authorization"), "Bearer fixture-value-only");
			if (provider === "anthropic") {
				assert.equal(headers.get("anthropic-version"), "2023-06-01");
				assert.equal(calls[1].url, preset.url + "/models?after_id=first");
			}
			assert.doesNotMatch(
				readFileSync(
					join(
						directory,
						provider === "openai" ? "models.json" : "models-v2.json",
					),
					"utf8",
				),
				/fixture-value-only/,
			);
			assert.throws(
				() =>
					profiles.parse(
						"add other " + provider + " another --url https://example.org/v1",
					),
				{ code: "setup" },
			);
		},
	);
}
