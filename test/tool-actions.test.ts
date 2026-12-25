import assert from "node:assert/strict";
import { test } from "node:test";
import { toolActions } from "../src/tool-actions.ts";
import type { ToolChoice } from "../src/permissions.js";
import type { Preference } from "../src/tool-settings.js";

function keyboard() {
	const messages: string[] = [];
	const choices: string[][] = [];
	let choose: (index?: number) => void;
	const shell = {
		present(_: string, list: string[], next: typeof choose) {
			choices.push(list);
			choose = next;
		},
		show(message: string) {
			messages.push(message);
		},
	};
	return { shell, messages, choices, enter: (index?: number) => choose(index) };
}

test("tool selection changes visibility separately from consent", async () => {
	const { shell, choices, enter } = keyboard();
	const changes: Partial<Preference>[] = [];
	const tools: ToolChoice[] = [
		{
			title: "Read orders",
			visible: true,
			status: "allowed",
			policy: "allowed",
			change: (update) => changes.push(update),
		},
		{
			title: "Hold orders",
			visible: true,
			status: "ask",
			policy: "ask",
			change: (update) => changes.push(update),
		},
		{
			title: "Remove orders",
			visible: true,
			status: "denied",
			policy: "denied",
			change: (update) => changes.push(update),
		},
		{
			title: "Edit orders",
			visible: true,
			status: "revoked",
			policy: "allowed",
			change: (update) => changes.push(update),
		},
		{
			title: "Print orders",
			visible: false,
			status: "allowed",
			policy: "allowed",
			change: (update) => changes.push(update),
		},
		{ title: "Export orders", visible: true, status: "managed" },
	];
	const [discovery, permissions] = toolActions(() => tools);
	assert.deepEqual(
		[discovery.name, permissions.name],
		["/tools", "/permissions"],
	);
	const { signal } = new AbortController();
	await discovery.run(shell, "", signal);
	assert.deepEqual(choices.at(-1)?.slice(3, 5), [
		"Shown  Edit orders",
		"Hidden  Print orders",
	]);
	enter();
	assert.deepEqual(changes, []);
	await discovery.run(shell, "", signal);
	enter(0);
	await discovery.run(shell, "", signal);
	enter(4);
	assert.deepEqual(changes, [{ visible: false }, { visible: true }]);
	changes.length = 0;
	await permissions.run(shell, "", signal);
	assert.deepEqual(choices.at(-1), [
		"Can run now  Read orders",
		"Needs approval  Hold orders",
		"Denied by the host  Remove orders",
		"Access revoked  Edit orders",
		"Hidden  Print orders",
		"Decided by the host  Export orders",
	]);
	enter(0);
	assert.deepEqual(choices.at(-1), ["Revoke access", "Ask every time"]);
	enter();
	for (const row of [2, 5]) {
		await permissions.run(shell, "", signal);
		enter(row);
	}
	assert.deepEqual(changes, []);
	await permissions.run(shell, "", signal);
	enter(1);
	assert.deepEqual(choices.at(-1), ["Revoke access"]);
	enter(0);
	await permissions.run(shell, "", signal);
	enter(3);
	assert.deepEqual(choices.at(-1), [
		"Ask every time",
		"Use the host's permission",
	]);
	enter(1);
	assert.deepEqual(changes, [{ mode: "revoke" }, { mode: "default" }]);
});

test("cancellation discards late inventory and obsolete menus", async () => {
	const { shell, choices, messages, enter } = keyboard();
	const stop = new AbortController();
	const [tools] = toolActions(async () => [
		{
			title: "Hold orders",
			visible: true,
			status: "ask",
			change: () => assert.fail(),
		},
	]);
	await tools.run(shell, "", stop.signal);
	stop.abort();
	enter(0);
	await tools.run(shell, "", stop.signal);
	assert.equal(choices.length, 1);
	assert.deepEqual(messages, []);
});

test("requiring approval stays in effect if the host later grants access", async () => {
	const { shell, enter } = keyboard();
	const changes: Partial<Preference>[] = [];
	const [, permissions] = toolActions(() => [
		{
			title: "Edit orders",
			visible: true,
			status: "revoked",
			policy: "ask",
			change: (update) => changes.push(update),
		},
	]);
	await permissions.run(shell, "", new AbortController().signal);
	enter(0);
	enter(0);
	assert.deepEqual(changes, [{ mode: "ask" }]);
});

test("a failed inventory reports a private settings error without leaking details", async () => {
	const { shell, choices, messages } = keyboard();
	const [tools] = toolActions(() => {
		throw new Error("private host failure");
	});
	await tools.run(shell, "", new AbortController().signal);
	assert.deepEqual(choices, []);
	assert.deepEqual(messages, [
		"Couldn't list the tools. Check your host and saved permissions.",
	]);
});
