import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { text } from "node:stream/consumers";
import {
	client,
	ndJsonStream,
	PROTOCOL_VERSION,
} from "@agentclientprotocol/sdk";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent client ")));
const bin = resolve("node_modules/@acuo/theseus/.build/cli.js");
const home = join(root, "home");
const workspace = join(root, "project with spaces");
const secret = "synthetic-model-credential";
const requestLog = [];
const steps = [];
const ready = Promise.withResolvers();
const server = createServer(async (req, res) => {
	const body = JSON.parse(await text(req));
	requestLog.push({
		url: req.url,
		body,
		authorized: req.headers.authorization === "Bearer " + secret,
		anonymous: !req.headers.authorization,
	});
	const next = steps.shift();
	if (!next || next.error) return res.writeHead(401).end(secret);
	if (next.wait) {
		ready.resolve();
		return;
	}
	res.writeHead(200, { "content-type": "text/event-stream" });
	const call = next.name && {
		name: next.name,
		arguments: JSON.stringify(next.args),
	};
	const id = "item" + requestLog.length;
	if (req.url.endsWith("/responses")) {
		const output = call
			? [
					{
						type: "reasoning",
						id: "rs" + id,
						encrypted_content: "private-reasoning",
						summary: [],
					},
					{
						type: "function_call",
						id: "fc" + id,
						call_id: id,
						status: "completed",
						...call,
					},
				]
			: [
					{
						id: "msg" + id,
						type: "message",
						role: "assistant",
						status: "completed",
						content: [
							{ type: "output_text", text: next.text, annotations: [] },
						],
					},
				];
		const event = {
			type: "response.completed",
			response: {
				status: "completed",
				output,
				usage: next.omitUsage
					? undefined
					: {
							input_tokens: 17,
							output_tokens: 6,
							total_tokens: next.noTotal ? undefined : (next.total ?? 23),
							input_tokens_details: { cached_tokens: 4 },
						},
			},
		};
		return res.end(
			"event: response.completed\ndata: " + JSON.stringify(event) + "\n\n",
		);
	}
	const delta = call
		? { tool_calls: [{ id, index: 0, type: "function", function: call }] }
		: { content: next.text };
	const event = {
		choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }],
	};
	res.end("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n");
});

const path = "check.txt";
const read = { name: "read_file", args: { path } };
const edit = {
	name: "edit_file",
	args: {
		path,
		oldText: "draft",
		newText: "ready",
		version: createHash("sha256").update("draft").digest("hex"),
	},
};
const check = {
	name: "run_command",
	args: {
		executable: "node",
		args: [
			"-e",
			'if(require("node:fs").readFileSync("check.txt","utf8")!=="ready")process.exitCode=7',
		],
	},
};
const file = join(workspace, path);
const instruction = "  Check the file.\nKeep this line.  ";
const prompts = (sessionId, content) => ({
	sessionId,
	prompt: [{ type: "text", text: content }],
});

async function exercise(unattended, run, decision = "reject_once") {
	const child = spawn(
		process.execPath,
		[bin, "acp", ...(unattended ? ["--unattended"] : [])],
		{
			cwd: root,
			env: {
				PATH: dirname(process.execPath),
				SystemRoot: process.env.SystemRoot,
				ComSpec: process.env.ComSpec,
				PATHEXT: process.env.PATHEXT,
				HOME: home,
				USERPROFILE: home,
				TMPDIR: root,
				TMP: root,
				TEMP: root,
				TEST_MODEL_KEY: secret,
			},
			timeout: 30000,
		},
	);
	const exited = once(child, "exit");
	const stderr = text(child.stderr);
	const updates = [];
	const permissions = [];
	const remote = client()
		.onNotification("session/update", ({ params }) => {
			updates.push(params.update);
		})
		.onRequest("session/request_permission", ({ params }) => {
			permissions.push(params);
			if (decision === "cancelled")
				return { outcome: { outcome: "cancelled" } };
			return {
				outcome: {
					outcome: "selected",
					optionId: params.options.find((v) => v.kind === decision).optionId,
				},
			};
		})
		.connect(
			ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)),
		);
	try {
		const agent = remote.agent;
		const initial = await agent.request("initialize", {
			protocolVersion: PROTOCOL_VERSION,
			clientCapabilities: {},
		});
		assert.equal(initial.agentInfo.name, "theseus");
		assert.equal(initial.protocolVersion, PROTOCOL_VERSION);
		await assert.rejects(
			agent.request("session/new", { cwd: ".", mcpServers: [] }),
			/absolute/,
		);
		const session = await agent.request("session/new", {
			cwd: workspace,
			mcpServers: [],
		});
		const id = session.sessionId;
		assert.equal(session.configOptions[0].category, "model");
		const select = (value) =>
			agent.request("session/set_config_option", {
				sessionId: id,
				configId: "model",
				value,
			});
		const prompt = (content) =>
			agent.request("session/prompt", prompts(id, content));
		const before = requestLog.length;
		await assert.rejects(prompt("No default."), /model/i);
		assert.equal(requestLog.length, before);
		await run({ agent, id, prompt, select, updates, permissions });
		assert.equal(steps.length, 0);
		if (unattended) assert.deepEqual(permissions, []);
		await agent.request("session/close", { sessionId: id });
		await assert.rejects(prompt("closed"));
	} finally {
		child.stdin.end();
		const [code, signal] = await exited;
		const errors = await stderr;
		assert.doesNotMatch(
			JSON.stringify([updates, permissions, errors]),
			/synthetic-model-credential|private-reasoning/,
		);
		assert.equal(signal, null, errors);
		assert.equal(code, 0, errors);
	}
}

try {
	mkdirSync(workspace);
	mkdirSync(join(home, ".theseus"), { recursive: true });
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const url = "http://127.0.0.1:" + server.address().port + "/v1";
	const settings = { url, contextTokens: 32768, outputTokens: 2048 };
	const profiles = [
		{ ...settings, provider: "local", name: "local", model: "local-text" },
		{
			...settings,
			provider: "openai",
			name: "hosted",
			model: "hosted-text",
			keyEnv: "TEST_MODEL_KEY",
			api: "responses",
			reasoningEffort: "medium",
			store: false,
		},
	];
	writeFileSync(
		join(home, ".theseus", "models.json"),
		JSON.stringify({ selected: "local", profiles }),
	);
	for (const hosted of [false, true]) {
		await exercise(true, async ({ prompt, select, updates }) => {
			writeFileSync(file, "draft");
			requestLog.length = 0;
			await assert.rejects(select("unknown"), /model/i);
			await assert.rejects(prompt("No fallback"), /model/i);
			assert.equal(requestLog.length, 0);
			const model = hosted ? "hosted-text" : "local-text";
			const { configOptions } = await select(model);
			assert.equal(configOptions[0].currentValue, model);
			steps.push({ ...read, total: 25 }, { ...edit, noTotal: true }, check, {
				text: "Verified.",
			});
			const reply = await prompt(instruction);
			assert.equal(reply.stopReason, "end_turn");
			assert.equal(readFileSync(file, "utf8"), "ready");
			assert.equal(requestLog.length, 4);
			for (const { body, authorized, anonymous, url } of requestLog) {
				assert.equal(body.model, model);
				assert.equal(authorized, hosted);
				assert.equal(anonymous, !hosted);
				assert.equal(url, hosted ? "/v1/responses" : "/v1/chat/completions");
				assert.equal(body.store, hosted ? false : undefined);
				assert.equal(body.reasoning?.effort, hosted ? "medium" : undefined);
				assert.ok(body.tools.length > 0);
				assert.ok(JSON.stringify(body).includes(JSON.stringify(instruction)));
			}
			const finished = updates.filter(
				(u) => u.sessionUpdate === "tool_call_update",
			);
			assert.deepEqual(
				finished.map((u) => u.status),
				["completed", "completed", "completed"],
			);
			assert.equal(finished.at(-1).rawOutput.exitCode, 0);
			assert.deepEqual(
				updates
					.filter((u) => u.sessionUpdate === "tool_call")
					.map((u) => u.toolCallId),
				finished.map((u) => u.toolCallId),
			);
			assert.deepEqual(
				updates
					.filter((u) => u.sessionUpdate === "agent_message_chunk")
					.map((u) => u.content.text),
				["Verified."],
			);
			assert.deepEqual(
				reply.usage,
				hosted
					? {
							inputTokens: 68,
							outputTokens: 24,
							totalTokens: 94,
							cachedReadTokens: 16,
						}
					: undefined,
			);
			const usage = updates.filter((u) => u.sessionUpdate === "usage_update");
			assert.deepEqual(
				usage.map((u) => [u.used, u.size]),
				hosted ? [[23, 32768]] : [],
			);
			steps.push({ text: "Still ready." });
			assert.equal(
				(await prompt("What was the result?")).stopReason,
				"end_turn",
			);
			assert.ok(JSON.stringify(requestLog.at(-1).body).includes("Verified."));
			steps.push({
				name: "create_file",
				args: { path: "extra.txt", content: "new" },
			});
			await assert.rejects(prompt("Create another file."), /approval/i);
			assert.throws(() => readFileSync(join(workspace, "extra.txt")), {
				code: "ENOENT",
			});
		});
	}
	await exercise(true, async ({ prompt, select, updates }) => {
		writeFileSync(file, "draft");
		await select("local-text");
		steps.push(read, check, edit, check, { text: "Checked again." });
		await assert.rejects(prompt("Fix the failed check."), /code 7/);
		assert.equal(readFileSync(file, "utf8"), "ready");
		assert.deepEqual(
			updates
				.filter((u) => u.rawOutput)
				.map((u) => [u.status, u.rawOutput.exitCode]),
			[
				["failed", 7],
				["completed", 0],
			],
		);
	});
	await exercise(
		false,
		async ({ agent, id, prompt, select, updates, permissions }) => {
			await select("local-text");
			steps.push({ wait: true });
			const running = prompt("Wait here");
			await ready.promise;
			await assert.rejects(select("hosted-text"), /current reply/);
			await agent.notify("session/cancel", { sessionId: id });
			const stopped = await running;
			assert.equal(stopped.stopReason, "cancelled");
			assert.equal(stopped.usage, undefined);
			assert.deepEqual(
				updates.filter((u) => u.sessionUpdate === "agent_message_chunk"),
				[],
			);
			for (const model of ["local-text", "hosted-text"]) {
				await select(model);
				steps.push({ error: true });
				await assert.rejects(
					prompt("Check the connection."),
					(e) =>
						!/synthetic-model-credential/.test(JSON.stringify(e)) &&
						/key|credential/i.test(e.message),
				);
			}
			assert.deepEqual(permissions, []);
		},
	);
	await exercise(false, async ({ prompt, permissions, select }) => {
		await select("local-text");
		steps.push(read, { text: "No access." });
		assert.equal((await prompt("Read the file.")).stopReason, "refusal");
		assert.equal(permissions.length, 1);
	});
	await exercise(
		false,
		async ({ prompt, permissions, select }) => {
			await select("hosted-text");
			steps.push({ ...read, omitUsage: true }, { text: "Ready." });
			const result = await prompt("Read it now.");
			assert.equal(result.stopReason, "end_turn");
			assert.equal(result.usage, undefined);
			assert.equal(permissions.length, 1);
		},
		"allow_once",
	);
	await exercise(
		false,
		async ({ prompt, permissions, select }) => {
			await select("hosted-text");
			steps.push({ ...read, total: 25 });
			const cancelled = await prompt("Check it once.");
			assert.equal(cancelled.stopReason, "cancelled");
			assert.deepEqual(cancelled.usage, {
				inputTokens: 17,
				outputTokens: 6,
				totalTokens: 25,
				cachedReadTokens: 4,
			});
			assert.equal(permissions.length, 1);
		},
		"cancelled",
	);
} finally {
	server.closeAllConnections();
	server.close();
	rmSync(root, { force: true, recursive: true });
}
