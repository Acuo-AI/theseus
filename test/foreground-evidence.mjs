import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openConversation } from "./node_modules/@acuo/theseus/.build/client.js";
import { foreground } from "./node_modules/@acuo/theseus/.build/terminal-work.js";
import { createToolSettings } from "./node_modules/@acuo/theseus/.build/tool-settings.js";

const connection = {
	provider: "local",
	model: "scripted",
	url: "http://fixture.invalid/v1",
	name: "fixture",
	contextTokens: 16384,
	outputTokens: 512,
};

function stream(reply) {
	const call = typeof reply !== "string";
	const delta = call
		? {
				tool_calls: [
					{
						index: 0,
						id: reply.id,
						type: "function",
						function: {
							name: reply.name,
							arguments: JSON.stringify(reply.arguments),
						},
					},
				],
			}
		: { content: reply };
	const choices = [
		{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" },
	];
	return new Response(
		`data: ${JSON.stringify({ choices })}\n\ndata: [DONE]\n\n`,
		{
			headers: { "content-type": "text/event-stream" },
		},
	);
}

function conversation(project, id) {
	const options = { project, selection: { connection } };
	const session = openConversation(options, id && { id });
	const settings = createToolSettings({ project });
	const access = (mode) =>
		settings.change("read_file", settings.read("read_file"), { mode });
	async function ask(input, steps, approve) {
		const controller = new AbortController();
		const progress = [];
		const prompts = [];
		const work = foreground({
			session,
			options,
			signal: controller.signal,
			replacePrompt: false,
			finished() {},
			current() {},
			answered() {},
			restore() {},
			progress(text) {
				progress.push(text);
			},
			approve(label) {
				prompts.push(label);
				return approve?.(work);
			},
		});
		let requests = 0;
		let failure;
		const previous = globalThis.fetch;
		globalThis.fetch = async (url, request) => {
			try {
				assert.equal(url, `${connection.url}/chat/completions`);
				const { messages } = JSON.parse(request.body);
				const facts = messages
					.filter((m) => m.role === "tool")
					.map((m) => JSON.parse(m.content));
				const next = steps[requests++];
				assert.ok(next, "The client repeated a model request");
				return stream(next(facts, messages));
			} catch (error) {
				failure = error;
				controller.abort();
				throw error;
			}
		};
		try {
			const { completed } = await work.run(input);
			assert.ifError(failure);
			assert.equal(requests, steps.length);
			assert.equal(prompts.length, approve ? 1 : 0);
			if (completed.kind === "candidate") {
				assert.deepEqual(progress, [completed.text]);
				assert.equal(session.history().at(-1).content, completed.text);
			}
			return completed;
		} catch (error) {
			throw failure ?? error;
		} finally {
			globalThis.fetch = previous;
		}
	}
	return { session, ask, access };
}

const first = () => ({
	name: "read_file",
	id: "first",
	arguments: { path: "route.txt", select: { kind: "range", from: 1 } },
});
const train = (facts) => facts.find((value) => value.coverage?.from === 1);
const nextRow = (facts) => ({
	name: "read_file",
	id: "third",
	arguments: { ...train(facts).source, select: { kind: "range", from: 3 } },
});
const bookings = (facts) => ({
	name: "read_file",
	id: "bookings",
	arguments: {
		path: "bookings.txt",
		select: { kind: "count", contains: train(facts).content.trim() },
	},
});
const unknown = (facts, messages) => {
	assert.equal(train(facts), undefined);
	assert.doesNotMatch(JSON.stringify(messages), /Express|Coastal/);
	return "Unknown.";
};
const inspect = () => ({
	name: "inspect_path",
	id: "check",
	arguments: { path: "bookings.txt" },
});
const total = (facts) =>
	String(facts.find((item) => item.source?.path === "bookings.txt").count);
const route = (facts) => train(facts).content.trim();
const third = (facts) =>
	facts.find((value) => value.coverage?.from === 3).content;

async function prepare(project) {
	const client = conversation(project);
	try {
		client.access("default");
		const result = await client.ask("Check the first train.", [
			first,
			(facts) => {
				assert.equal(route(facts), "Express");
				assert.doesNotMatch(JSON.stringify(facts), /Coastal/);
				return "Ready.";
			},
		]);
		assert.equal(result.text, "Ready.");
		return client;
	} catch (error) {
		client.session.close();
		throw error;
	}
}

async function check(mode, restart = false) {
	const project = mkdtempSync(join(tmpdir(), "stations "));
	const path = join(project, "route.txt");
	writeFileSync(path, "Express\nLocal\nCoastal");
	writeFileSync(join(project, "bookings.txt"), "Express\nLocal\nLocal\n");
	const { ask, access, session } = restart
		? conversation(
				project,
				execFileSync(process.execPath, [process.argv[1], homedir(), project], {
					encoding: "utf8",
				}).trim(),
			)
		: await prepare(project);
	try {
		if (mode === "active") {
			assert.equal(
				(await ask("Which train is first?", [route])).text,
				"Express",
			);
			assert.equal(
				(await ask("Which train is on line three?", [nextRow, third])).text,
				"Coastal",
			);
			assert.equal(
				(await ask("How many bookings for the first train?", [bookings, total]))
					.text,
				"1",
			);
		} else if (mode === "approve") {
			assert.equal(
				(
					await ask(
						"Check the list and count bookings.",
						[inspect, bookings, total],
						() => true,
					)
				).text,
				"1",
			);
		} else if (mode === "correct") {
			const result = await ask(
				"Check the booking list.",
				[inspect, nextRow, third],
				(work) => {
					assert.equal(work.correct("Give me the third train instead."), true);
					return true;
				},
			);
			assert.equal(result.text, "Coastal");
		} else if (mode === "during") {
			const result = await ask("Check the booking list.", [inspect], () => {
				access("revoke");
				return true;
			});
			assert.equal(result.kind, "pending");
			assert.equal(result.report.status, "stale");
			assert.equal((await ask(undefined, [unknown])).text, "Unknown.");
		} else {
			if (mode === "delete") unlinkSync(path);
			else if (mode === "edit") writeFileSync(path, "Local");
			else access(mode);
			assert.equal(
				(await ask("Which train is first?", [unknown])).text,
				"Unknown.",
			);
			if (mode === "revoke") {
				writeFileSync(path, "Local");
				access("ask");
				assert.equal(
					(await ask("Check again.", [first, route], () => true)).text,
					"Local",
				);
				assert.equal(
					(await ask("Repeat that lookup.", [unknown])).text,
					"Unknown.",
				);
				access("default");
				assert.equal(
					(
						await ask("Read the current route.", [
							(facts) => {
								assert.equal(train(facts), undefined);
								return first();
							},
							route,
						])
					).text,
					"Local",
				);
				assert.equal(
					(await ask("Count its bookings.", [bookings, total])).text,
					"2",
				);
			}
		}
	} finally {
		session.close();
	}
}

const [home, project] = process.argv.slice(2);
if (!home) {
	const root = mkdtempSync(join(tmpdir(), "foreground "));
	const profile = join(root, "home");
	const temp = join(root, "work");
	try {
		mkdirSync(profile);
		mkdirSync(temp);
		execFileSync(process.execPath, [process.argv[1], profile], {
			env: {
				HOME: profile,
				USERPROFILE: profile,
				TMPDIR: temp,
				TEMP: temp,
				TMP: temp,
			},
			stdio: "inherit",
		});
	} finally {
		rmSync(root, {
			recursive: true,
			force: true,
			maxRetries: 3,
			retryDelay: 100,
		});
	}
} else {
	assert.equal(realpathSync(homedir()), realpathSync(home));
	if (project) {
		const { session } = await prepare(project);
		session.close();
		console.log(session.id);
	} else {
		for (const mode of [
			"active",
			"approve",
			"edit",
			"delete",
			"revoke",
			"ask",
			"correct",
			"during",
		])
			for (const restart of [false, true]) await check(mode, restart);
		console.log("Interactive file follow-ups passed.");
	}
}
