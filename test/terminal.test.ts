import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { Editor, readKeys, wrap } from "../src/terminal-editor.ts";
import { branding, display, logo, frame } from "../src/terminal-view.ts";

test("the terminal fixture gives each step its own wait and reports a stalled prompt", async () => {
	const client = new URL("./terminal-client.mjs", import.meta.url);
	const { startTerminal } = await import(client.href);
	const script = `
		process.stdin.setEncoding("utf8")
		process.stdin.on("data", value => {
			if (value === "end") process.exit(0)
			process.stdout.write(value)
		})
		process.stdout.write("Ready.")
	`;
	const session = startTerminal(process.execPath, ["-e", script], {
		timeout: 5000,
	});
	try {
		await session.see("Ready.");
		for (const marker of ["Question", "Answer", "Ctrl+D to exit."]) {
			await delay(1800);
			assert.equal(await session.see(marker, marker), marker);
		}
		session.send("end");
		assert.equal(
			await session.finish(0),
			"Ready.QuestionAnswerCtrl+D to exit.",
		);
	} finally {
		await session.close();
	}
	const stalled = startTerminal(process.execPath, ["-e", script], {
		timeout: 200,
	});
	try {
		await assert.rejects(
			stalled.see("Receipt"),
			/Missing Receipt.*Step exceeded 200 ms\. Exit status .*signal/,
		);
	} finally {
		await stalled.close();
	}
});

test("editing moves by grapheme and line, including wide characters", () => {
	const editor = new Editor();
	editor.insert("ab🐯e\u0301\n猫!");
	editor.edit("Up", 9);
	editor.edit("Backspace", 9);
	assert.equal(editor.text, "a🐯e\u0301\n猫!");
	editor.edit("End", 9);
	editor.edit("Backspace", 9);
	editor.edit("Left", 9);
	editor.edit("Delete", 9);
	assert.equal(editor.text, "a\n猫!");
	editor.edit("Down", 9);
	editor.edit("Home", 9);
	editor.edit("Backspace", 9);
	assert.equal(editor.text, "a猫!");
	editor.edit("Newline", 9);
	assert.equal(editor.text, "a\n猫!");
	assert.deepEqual(
		wrap("ab猫a\n🙂", 3).map((row) => row.text),
		["ab", "猫a", "🙂"],
	);
});

test("bracketed paste stays text across chunks and never issues a command", () => {
	const stream = new PassThrough();
	const editor = new Editor();
	const submits: unknown[] = [];
	const stop = readKeys(stream, (key, text) => {
		if (text) editor.insert(text, key === "Paste");
		else if (key === "Enter") submits.push(editor.take());
		else editor.edit(key, 40);
	});
	const data = Buffer.from("\x1b[200~/new\r\nquit\x03猫\r\x1b[201~");
	for (const byte of data) stream.write(Buffer.from([byte]));
	assert.deepEqual(submits, []);
	stream.write("\r\x1b[200~/new\x1b[201~\r/new\r");
	stream.write("red\nkite\x1b[D\x7fz\r");
	stream.write("/sessions\r\n/new\r\n");
	assert.equal(submits.length, 4);
	stream.write("\r");
	stop();
	assert.deepEqual(submits, [
		{ text: "/new\nquit猫\n", pasted: true },
		{ text: "/new", pasted: true },
		{ text: "/new", pasted: false },
		{ text: "red\nkize", pasted: false },
		{ text: "/sessions\n/new\n", pasted: true },
	]);
});

test("leaving a menu preserves the next command even within one input event", () => {
	const stream = new PassThrough();
	const keys: string[] = [];
	const stop = readKeys(stream, (key, text) => keys.push(text ?? key));
	stream.write("\x1b/inspect\r");
	stream.write("\x1b");
	stream.write("/permissions\r");
	stream.write("\x1b\x1b[B");
	stream.write("\x1b\r");
	stream.write("\x1b\x04");
	stop();
	assert.deepEqual(keys, [
		"Escape",
		..."/inspect",
		"Enter",
		"Escape",
		..."/permissions",
		"Enter",
		"Escape",
		"Down",
		"Newline",
		"Escape",
		"Ctrl+D",
	]);
});

test("only a known dark truecolor terminal gets the color mark", () => {
	const dark = {
		COLORTERM: "truecolor",
		COLORFGBG: "15;0",
		TERM: "xterm-256color",
	};
	assert.equal(branding(dark), true);
	for (const env of [
		{},
		{ ...dark, NO_COLOR: "" },
		{ ...dark, COLORFGBG: "0;15" },
		{ ...dark, COLORFGBG: "" },
		{ ...dark, TERM: "dumb" },
		{ ...dark, COLORTERM: "" },
	])
		assert.equal(branding(env), false);
	const plain = logo(52, false);
	assert.equal(plain.length, 5);
	assert.equal(Math.max(...plain.map((line) => line.length)), 52);
	assert.deepEqual(logo(51, true), ["Theseus"]);
	assert.deepEqual(logo(52, true).map(stripVTControlCharacters), plain);
	assert.match(logo(52, true).join("\n"), /\[38;2;255;219;34m/);
});

test("the whole dark screen stays black when resizing and closing a menu", () => {
	for (const color of [true, false]) {
		const output = Object.assign(new PassThrough(), { columns: 136, rows: 36 });
		const screen = display(output as unknown as NodeJS.WriteStream, color);
		const read = () => output.read().toString();
		const view = { transcript: [], footer: "", scroll: 0 };
		const start = read();
		assert.ok(start.includes(color ? "\x1b[48;2;9;9;9m\x1b[2J" : "\x1b[2J"));
		screen.draw({
			...view,
			menu: { title: "Choose", choices: Array(18).fill("Model"), index: 0 },
		});
		read();
		screen.draw(view);
		const shorter = read();
		assert.ok(shorter.includes(color ? "\x1b[48;2;9;9;9m\x1b[2K" : "\x1b[2K"));
		if (color)
			assert.equal(
				shorter.split("\x1b[48;2;9;9;9m\x1b[2K").length - 1,
				19 - frame(view, 136, 36, true).rows.length,
			);
		output.rows = 45;
		screen.draw(view, true);
		const resized = read();
		assert.ok(resized.includes(color ? "\x1b[48;2;9;9;9m\x1b[2J" : "\x1b[2J"));
		if (!color) assert.doesNotMatch(start + shorter + resized, /\[48;2/);
		screen.close();
		assert.equal(
			read(),
			(color ? "\x1b[0m" : "") + "\x1b[?2004l\x1b[?25h\x1b[?1049l",
		);
	}
});

test("resizing keeps the focused item and editor cursor visible without color", () => {
	const editor = new Editor();
	editor.insert("one two three\n🦋");
	const view = {
		editor,
		transcript: ["old\n".repeat(20)],
		footer: "",
		scroll: 0,
	};
	const plain = frame(view, 12, 5, false);
	assert.ok(plain.rows.length <= 5);
	assert.ok(plain.rows.at(-1)?.includes("🦋"));
	assert.equal(plain.column, 4);
	assert.ok(!plain.rows.join("").includes("\x1b"));
	const menu = frame(
		{
			...view,
			menu: {
				title: "Choose",
				choices: Array.from({ length: 20 }, (_, i) => `Item ${i}`),
				index: 19,
			},
		},
		12,
		5,
		false,
	);
	assert.ok(menu.rows.some((line) => line.startsWith("> Item 19")));
});

test("extensions use one registration for help, arguments, shortcuts and Stop", async () => {
	const { Terminal } = await import("../src/terminal.ts");
	const output = Object.assign(new PassThrough(), { rows: 8, columns: 34 });
	let rendered = "";
	output.on(
		"data",
		(data) => (rendered += stripVTControlCharacters(data.toString())),
	);
	const shell = new Terminal(
		{},
		output as unknown as NodeJS.WriteStream,
		() => {},
	);
	const calls: string[] = [];
	shell.actions.push({
		name: "/choose",
		key: "Ctrl+T",
		help: "Choose an option.",
		async run(shell, argument, signal) {
			calls.push(argument);
			if (argument) return shell.show("Selected.");
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve(), { once: true }),
			);
			calls.push("stopped");
		},
	});
	shell.key("F1");
	for (let i = 0; i < shell.actions.length + 8; i++) shell.key("Pagedown");
	assert.ok(rendered.includes("/compact  Summarize"));
	assert.ok(rendered.includes("/choose  Ctrl+T"));
	assert.ok(rendered.includes("Ctrl+D"));
	shell.key("Escape");
	shell.key("Type", "/choose blue");
	await shell.key("Enter");
	const request = shell.key("Ctrl+T");
	shell.key("Ctrl+C");
	await request;
	assert.deepEqual(calls, ["blue", "", "stopped"]);
	shell.close();
});

test("the selected approval and target stay visible on every page and resize", () => {
	const menu = {
		title: [
			"Hold this order?",
			...Array.from({ length: 20 }, (_, i) => `Detail ${i}`),
		].join("\n"),
		details: ["order 218"],
		choices: ["Decline", "Allow once"],
		index: 1,
	};
	for (const [columns, height] of [
		[30, 7],
		[18, 5],
		[12, 4],
		[80, 10],
	]) {
		for (const color of [true, false]) {
			let scroll = -3;
			const seen = new Set<string>();
			for (;;) {
				const view = frame(
					{
						menu,
						footer: "Enter to select. Esc to leave undecided. Ctrl+C to stop.",
						transcript: [],
						scroll,
					},
					columns,
					height,
					color,
				);
				const rows = view.rows.map(stripVTControlCharacters);
				assert.ok(rows.length <= height);
				assert.equal(rows.filter((row) => row.startsWith("> ")).length, 1);
				assert.ok(rows.includes("> Allow once"));
				assert.ok(rows.includes("order 218"));
				if (columns >= 18) assert.ok(rows.includes("Hold this order?"));
				for (const line of rows) seen.add(line);
				if (view.scroll < scroll) break;
				scroll = view.scroll + view.page;
			}
			for (let i = 0; i < 20; i++) assert.ok(seen.has(`Detail ${i}`));
		}
	}
});

test("page keys move picker focus and Enter opens the visible selection", async () => {
	const { Terminal } = await import("../src/terminal.ts");
	const output = Object.assign(new PassThrough(), { columns: 30, rows: 7 });
	let rendered = "";
	output.on(
		"data",
		(data) => (rendered += stripVTControlCharacters(data.toString())),
	);
	const shell = new Terminal(
		{},
		output as unknown as NodeJS.WriteStream,
		() => {},
	);
	let chosen: number | undefined;
	shell.present(
		"Choose",
		Array.from({ length: 30 }, (_, i) => `Item ${i}`),
		(index) => {
			chosen = index;
		},
	);
	shell.key("Pagedown");
	shell.key("Pagedown");
	output.columns = 14;
	output.rows = 5;
	rendered = "";
	shell.draw(true);
	assert.ok(rendered.includes("> Item 6"));
	shell.key("Enter");
	assert.equal(chosen, 6);
	shell.close();
});

test("paging follows the visible transcript even when the draft fills the screen", () => {
	const transcript = Array.from({ length: 12 }, (_, i) => "line " + i);
	for (const [columns, height] of [
		[30, 7],
		[18, 5],
		[12, 3],
		[10, 2],
		[10, 1],
	]) {
		for (const text of [
			"abc\ndef\nghi",
			"abc\ndef\nghi\njkl\nmno",
			"猫".repeat(43),
		]) {
			for (const color of [true, false]) {
				const editor = new Editor();
				editor.insert(text);
				const draw = (scroll: number) =>
					frame(
						{
							editor,
							transcript,
							footer: "/help for keys. Ctrl+D to exit.",
							scroll,
						},
						columns,
						height,
						color,
					);
				let current = draw(0);
				for (const direction of [1, -1]) {
					const seen = new Set<string>();
					for (;;) {
						const rows = current.rows.map(stripVTControlCharacters);
						if (height > 1 || current.scroll === 0) {
							assert.ok(current.row !== undefined && current.row < height);
						}
						for (const line of rows) seen.add(line);
						assert.ok(rows.length <= height);
						const next = draw(
							Math.max(0, current.scroll + direction * current.page),
						);
						if (next.scroll === current.scroll) break;
						current = next;
					}
					for (const line of transcript) assert.ok(seen.has(line));
					assert.equal(editor.text, text);
					assert.equal(editor.caret, text.length);
				}
			}
		}
	}
});
