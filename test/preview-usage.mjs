import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { terminal } from "./preview-terminal.mjs";

export async function usageCheck(options, capture, inspect) {
	const idle = "Ctrl+D to exit.";
	const title = "Check the shipment.";
	const summary = "Order 218 ships on May 12.";
	const key = "hidden-credential";
	const requests = [];
	const server = createServer(async (req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.method === "GET")
			return res.end(JSON.stringify({ data: [{ id: "shipment" }] }));
		assert.equal(req.headers.authorization, `Bearer ${key}`);
		const { messages } = JSON.parse(await text(req));
		const prompt = messages.at(-1).content;
		const compact = prompt.startsWith("Summarize facts");
		const follow = prompt === "Which day?";
		if (follow) assert.ok(messages.some((m) => m.content?.includes(summary)));
		else assert.ok(compact || prompt === title);
		const usage = {
			prompt_tokens: 10 + requests.length,
			completion_tokens: 4,
			cost: (requests.length + 1) / 100,
		};
		requests.push({ summary: compact, ...usage });
		const content = compact
			? summary
			: follow
				? "May 12."
				: `${"Earlier shipping details. ".repeat(12)}${summary} Shipping date confirmed.`;
		res.end(
			JSON.stringify({
				choices: [
					{
						index: 0,
						message: { role: "assistant", content },
						finish_reason: "stop",
					},
				],
				usage,
			}),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const directory = join(options.cwd, ".theseus");
		mkdirSync(directory, { recursive: true });
		const profile = {
			name: "parcel",
			model: "shipment",
			url: `http://127.0.0.1:${server.address().port}/v1`,
			contextTokens: 8192,
			outputTokens: 1024,
			provider: "openai",
			keyEnv: "PREVIEW_KEY",
		};
		writeFileSync(
			join(directory, "models.json"),
			JSON.stringify({ selected: profile.name, profiles: [profile] }),
		);
		options.env.PREVIEW_KEY = key;
		const totals = () => ({
			requests: requests.length,
			summaries: requests.filter((r) => r.summary).length,
			tokens: requests.reduce(
				(total, r) => total + r.prompt_tokens + r.completion_tokens,
				0,
			),
			cost: Number(requests.reduce((total, r) => total + r.cost, 0).toFixed(2)),
		});
		async function compare(see) {
			const before = totals();
			const output = await see("Esc to go back.", "/usage\r");
			assert.ok(output.includes(`${before.requests} model requests`));
			assert.ok(output.includes(`${before.summaries} summary request`));
			assert.ok(output.includes(`${before.tokens} tokens`));
			assert.ok(output.includes(`Cost ${before.cost}`));
			await see(idle, "\x1b");
			assert.deepEqual(totals(), before);
		}
		const start = ["--model", profile.name];
		const first = await terminal(options, start, "dark", async (see) => {
			await see(idle);
			await see("Shipping date confirmed.", `${title}\r`);
			await see(idle);
			const prior = inspect(options);
			assert.match(prior, /14 tokens/);
			assert.match(prior, /Cost 0\.01/);
			await see("Earlier messages summarized.", "/compact\r");
			await see(idle);
			assert.equal(inspect(options), prior);
			await compare(see);
		});
		capture("compact.ans", first);
		const resumed = await terminal(
			options,
			["resume", title, ...start],
			"dark",
			async (see) => {
				await see(idle);
				await compare(see);
				await see("May 12.", "Which day?\r");
				await see(idle);
				await compare(see);
			},
		);
		capture("usage-resumed.ans", resumed);
		const latest = inspect(options);
		assert.match(latest, /16 tokens/);
		assert.match(latest, /Cost 0\.03/);
		capture("usage-latest.txt", latest);
		assert.deepEqual(
			requests.map((item) => item.summary),
			[false, true, false],
		);
		return { observed: requests, ...totals() };
	} finally {
		server.closeAllConnections();
		server.close();
	}
}
