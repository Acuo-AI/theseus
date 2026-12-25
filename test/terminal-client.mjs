import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
const emulate = [
	"const request=globalThis.fetch",
	"globalThis.fetch=(url,init)=>{const u=new URL(url); if(['127.0.0.1','[::1]'].includes(u.hostname) && ['1234','8000','8080','11434'].includes(u.port) && u.pathname==='/v1/models')return Promise.resolve(Response.json({data:[]})); return request(url,init)}",
	"process.stdin.isTTY=true",
	"process.stdout.isTTY=true",
	"process.stdout.rows=24",
	"process.stdout.columns=Number(process.env.TEST_TERMINAL_COLUMNS || 80)",
	"process.stdin.setRawMode=raw=>process.stdin.isRaw=raw",
	"const write=process.stdout.write.bind(process.stdout)",
	"process.stdout.write=(data,...rest)=>{if(String(data).includes('\x1b[1;1H') && !process.stdin.isRaw)throw new Error('First screen appeared before keyboard input was ready.');return write(data,...rest)}",
].join(";");
export function interactive(options, ...args) {
	const worker = spawn(
		process.execPath,
		[
			"--import",
			`data:text/javascript,${encodeURIComponent(emulate + ";" + (options.fixture ?? ""))}`,
			resolve("node_modules/@acuo/theseus/.build/cli.js"),
			...args,
		],
		options,
	);
	let screen = "",
		errors = "",
		from = 0;
	worker.stdout.setEncoding("utf8").on("data", (value) => (screen += value));
	worker.stderr.on("data", (value) => (errors += value));
	const done = once(worker, "close");
	const send = (value) => worker.stdin.write(value);
	async function see(value, keys) {
		if (keys) send(keys);
		while (!screen.slice(from).includes(value)) {
			assert.ok(
				worker.exitCode === null && worker.signalCode === null,
				"Missing " +
					value +
					" in " +
					stripVTControlCharacters(screen.slice(from)) +
					" " +
					errors,
			);
			await delay(10);
		}
		from = screen.indexOf(value, from) + value.length;
	}
	async function leave(status = 0) {
		if (!status) send("\x04");
		const [code] = await done;
		assert.equal(code, status, errors);
		const cwd = options.cwd;
		const visible = cwd?.includes("private")
			? stripVTControlCharacters(screen)
					.replaceAll(/\\+/g, "/")
					.replaceAll(cwd.replaceAll("\\", "/"), "")
			: screen;
		assert.doesNotMatch(visible, /private/);
		assert.doesNotMatch(screen, /786501|Obsolete reply/);
		assert.ok(!screen.includes("\x1b[33m"));
		assert.ok(screen.endsWith("\x1b[?2004l\x1b[?25h\x1b[?1049l"));
		assert.equal(errors.length > 0, status !== 0, errors);
		return screen;
	}
	async function finish(status) {
		const [code] = await done;
		assert.equal(code, status, errors);
		return screen;
	}
	return { see, leave, send, done, finish };
}
