import assert from "node:assert/strict";
import { test } from "node:test";
import { route, type CliCommand } from "../src/commands.ts";

function client() {
	const calls: string[][] = [];
	const stdout: string[] = [];
	const stderr: string[] = [];
	const output = {
		log: (line: string) => stdout.push(line),
		error: (line: string) => stderr.push(line),
	};
	const run: CliCommand = {
		name: "run",
		usage: "run [prompt]",
		summary: "Ask a question.",
		async run(args) {
			calls.push(args);
			return 7;
		},
	};
	const start = { ...run, name: "", usage: "[--host path]", summary: "Chat." };
	return {
		calls,
		stdout,
		stderr,
		invoke: (args: string[], commands = [run]) =>
			route(args, commands, "1.2.3", output),
		run,
		start,
	};
}

test("help describes just the registered commands without starting them", async () => {
	const { invoke, run, start, calls, stdout, stderr } = client();
	for (const args of [[], ["help"], ["-h"], ["--help"]]) {
		assert.equal(await invoke(args), 0);
		assert.match(stdout.at(-1) ?? "", /theseus run \[prompt\].*Ask a question/);
		assert.doesNotMatch(stdout.at(-1) ?? "", /Chat/);
	}
	assert.equal(await invoke(["--help"], [start, run]), 0);
	assert.match(stdout.at(-1) ?? "", /theseus \[--host path\].*Chat/);
	assert.equal(await invoke(["run", "--help"]), 0);
	assert.match(stdout.at(-1) ?? "", /theseus run \[prompt\]/);
	assert.deepEqual(calls, []);
	assert.deepEqual(stderr, []);
});

test("routing preserves prompt boundaries, whitespace and the handler status", async () => {
	const { invoke, run, start, calls, stdout, stderr } = client();
	const prompt = ["--host", "./my orders.mjs", "--", "  🦋\n--help\t ", ""];
	assert.equal(await invoke(["run", ...prompt]), 7);
	assert.equal(await invoke(["run", "--", "--help"]), 7);
	assert.equal(await invoke([], [run, start]), 7);
	assert.equal(await invoke(prompt, [run, start]), 7);
	assert.deepEqual(calls, [prompt, ["--", "--help"], [], prompt]);
	assert.deepEqual(stdout, []);
	assert.deepEqual(stderr, []);
});

test("unsupported syntax fails before dispatch without echoing arguments", async () => {
	const { invoke, run, start, calls, stdout, stderr } = client();
	for (const args of [
		["secret"],
		["--help", "secret"],
		["help", "secret"],
		["--secret"],
	]) {
		assert.equal(await invoke(args), 2);
		assert.match(stderr.at(-1) ?? "", /theseus --help/);
		assert.doesNotMatch(stderr.at(-1) ?? "", /secret/);
	}
	assert.equal(await invoke(["unknown"], [run, start]), 2);
	assert.equal(await invoke([""], [run, start]), 2);
	assert.deepEqual(calls, []);
	assert.deepEqual(stdout, []);
});
