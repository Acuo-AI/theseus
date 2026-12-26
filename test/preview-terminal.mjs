import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { startTerminal } from "./terminal-client.mjs";

const palette = new Set([
	"0",
	"38;2;255;219;34",
	"38;2;255;255;255",
	"48;2;9;9;9",
	"48;2;255;219;34",
	"38;2;9;9;9",
]);
const original = {
	dark: "d7e23757846f2f9fdd0c4354e5f095950f986f688c8dbe78b163b25cfa029d80",
	plain: "940c8601698a5eeb126c5f0fb2ab5d926d1158b0cbc000f731a5294b9b9e31a5",
};

function mark(output, mode) {
	const color = mode === "dark";
	const codes = output
		.split("\x1b[")
		.slice(1)
		.flatMap((sequence) => {
			const code = /^([0-9;]*)m/.exec(sequence);
			return code ? [code[1]] : [];
		});
	for (const code of codes) assert.ok(palette.has(code));
	if (!color) assert.equal(codes.length, 0);
	else
		for (const code of ["38;2;255;219;34", "38;2;255;255;255", "48;2;9;9;9"])
			assert.ok(codes.includes(code));

	const lines = output
		.split("\x1b[2K")
		.slice(1, 6)
		.map((row, index) => {
			const content = row.split(`\x1b[${index + 2};1H`, 1)[0];
			if (!color) return content;
			assert.ok(content.endsWith("\x1b[0m"));
			return content.slice(0, -4);
		});
	if (mode === "narrow") {
		assert.equal(lines[0], "Theseus");
		assert.ok(!output.includes("_______ _"));
		return;
	}
	assert.equal(lines.length, 5);
	for (const line of lines)
		assert.ok(stripVTControlCharacters(line).length <= 52);
	const digest = createHash("sha256").update(lines.join("\n")).digest("hex");
	assert.equal(digest, color ? original.dark : original.plain);
}

export const keyboard =
	process.platform === "win32" ? "simulated Windows console" : "POSIX PTY";

export async function terminal(options, args, mode, visit) {
	const env = {
		...options.env,
		TERM: "xterm-256color",
		COLORTERM: "truecolor",
		COLORFGBG: mode === "light" ? "0;15" : "15;0",
	};
	if (mode === "plain" || mode === "narrow") env.NO_COLOR = "1";
	const width = mode === "narrow" ? 43 : 52;
	const consoleSetup = [
		"process.stdin.isTTY=true",
		"process.stdout.isTTY=true",
		"process.stdout.rows=24",
		`process.stdout.columns=${width}`,
		"process.stdin.setRawMode=raw=>process.stdin.isRaw=raw",
	].join(";");
	const [program, ...argv] =
		process.platform === "win32"
			? [
					process.execPath,
					"--import",
					`data:text/javascript,${encodeURIComponent(consoleSetup)}`,
					resolve("node_modules/@acuo/theseus/.build/cli.js"),
				]
			: [
					"python3",
					resolve("preview-terminal.py"),
					String(width),
					resolve("node_modules/.bin/theseus"),
				];
	const session = startTerminal(program, [...argv, ...args], {
		...options,
		env,
	});
	try {
		await visit(session.see);
		session.send("\x04");
		const output = await session.finish(0);
		assert.equal(session.errors, "");
		assert.ok(output.endsWith("\x1b[?2004l\x1b[?25h\x1b[?1049l"));
		assert.ok(!output.includes("\x1b]"));
		mark(output, mode);
		return output;
	} finally {
		await session.close();
	}
}
