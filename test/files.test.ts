import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { attachmentContext, selectAttachment } from "../src/attachments.ts";
import { fileDiagnostic, fileTools, type FileOperation } from "../src/files.ts";
import {
	createHarness,
	type RunState,
	type ToolCall,
	type ToolResult,
} from "../src/index.ts";
import { runHost } from "../src/host.ts";
import { createToolAccess, type ApproveTool } from "../src/permissions.ts";
import { createToolSettings } from "../src/tool-settings.ts";
import {
	createRecoverableDispatcher,
	type RecoveryRecord,
	type ToolRequest,
} from "../src/tools.ts";

const checklist = "train time 08:45\r\nNext stop Zürich\r\n";
const name = "行程 list.txt";
const signal = new AbortController().signal;
const change = { path: name, oldText: "08:45", newText: "09:00" };

function fixture(t: TestContext) {
	const base = realpathSync.native(mkdtempSync(join(tmpdir(), "file tests ")));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const project = join(base, "trip");
	const directory = join(base, "settings");
	mkdirSync(project);
	const file = join(project, name);
	writeFileSync(file, checklist);
	const scope = { project, directory };
	const settings = createToolSettings(scope);
	const outside = join(base, "other.txt");
	writeFileSync(outside, "outside content");
	const prompts: string[] = [];
	let counter = 0;
	const request = (
		name: FileOperation,
		args: ToolCall["arguments"],
	): ToolRequest => ({
		runId: "trip",
		call: { id: String(++counter), name, arguments: args },
	});
	const approve: ApproveTool = (_request, _signal, prompt) => {
		prompts.push(prompt);
		return true;
	};
	const open = (
		decide = approve,
		grant = (operation: FileOperation, _path?: string) =>
			operation === "edit_file" || operation === "create_file"
				? ("ask" as const)
				: ("allowed" as const),
	) => {
		const tools = fileTools({ ...scope, access: grant });
		const access = createToolAccess({
			store: { load: () => undefined, commit: () => false },
			journal: { load: () => undefined, commit: () => false },
			tools: () => tools,
			settings,
			approve: decide,
		});
		const call = async (req: ToolRequest, stop = signal) => {
			const handler = access
				.handlers()
				.find((h) => h.tool.name === req.call.name);
			assert.ok(handler);
			const permission = await handler.authorize(req, stop);
			if (!(permission instanceof AbortSignal)) return permission;
			const result = await handler.execute(req, {
				signal: permission,
				progress() {},
			});
			if (result) assert.ok(await access.verifyResult(result));
			return result;
		};
		return { ...access, call, tools };
	};
	async function run(operation: FileOperation, args: ToolCall["arguments"]) {
		const result = await open().call(request(operation, args));
		assert.ok(result);
		return result.outcome;
	}
	return {
		base,
		scope,
		project,
		directory,
		file,
		outside,
		settings,
		prompts,
		request,
		open,
		run,
	};
}

test("one selected attachment keeps instructions and piped data separate and grants no neighboring access", async (t) => {
	const f = fixture(t);
	const selected = selectAttachment(f.scope, name);
	const other = selectAttachment(f.scope, f.outside);
	const context = attachmentContext([selected, other], "piped\ninput");
	assert.deepEqual(JSON.parse(String(context)), {
		attachments: [
			{ name, content: checklist },
			{ name: "other.txt", content: "outside content" },
		],
		stdin: "piped\ninput",
	});
	assert.equal(attachmentContext([], "piped"), "piped");
	assert.equal(attachmentContext([]), undefined);
	assert.equal(readFileSync(f.file, "utf8"), checklist);
	assert.deepEqual(readdirSync(f.project), [name]);
	assert.equal(
		await f.open().call(f.request("read_file", { path: f.outside })),
		false,
	);
	assert.deepEqual(f.prompts, []);
});

test("a changed selection, unsupported data or interrupted attachment cannot become a partial request", (t) => {
	const f = fixture(t);
	assert.throws(() => selectAttachment(f.scope, "missing"), /path|find/i);
	assert.throws(() => selectAttachment(f.scope, "."), /file/i);
	const selected = selectAttachment(f.scope, name);
	assert.throws(
		() => attachmentContext([selected], undefined, AbortSignal.abort()),
		{ name: "AbortError" },
	);
	writeFileSync(f.file, "changed text");
	assert.throws(() => attachmentContext([selected]), /changed/i);
	for (const bytes of [Buffer.from([0xff, 0x80]), Buffer.from([65, 0, 66])]) {
		writeFileSync(f.file, bytes);
		assert.throws(
			() => attachmentContext([selectAttachment(f.scope, name)]),
			/text/i,
		);
		assert.deepEqual(readFileSync(f.file), bytes);
	}
});

test("listing and reading stay inside the granted project and preserve names and bytes", async (t) => {
	const f = fixture(t);
	const nested = join(f.project, "next stop");
	mkdirSync(nested);
	writeFileSync(join(nested, "next.txt"), "first\nsecond\n");
	assert.deepEqual(await f.run("list_directory", { path: "." }), {
		kind: "value",
		value: [
			{ name: "next stop", type: "directory" },
			{ name, type: "file" },
		],
	});
	assert.deepEqual(await f.run("inspect_path", { path: name }), {
		kind: "value",
		value: { path: name, type: "file", bytes: Buffer.byteLength(checklist) },
	});
	const value = await f.run("read_file", { path: "next stop/next.txt" });
	assert.ok(value.kind === "value");
	assert.deepEqual(value.value, {
		content: "first\nsecond\n",
		version: createHash("sha256").update("first\nsecond\n").digest("hex"),
	});
	assert.deepEqual(f.prompts, []);
	for (const path of ["../other.txt", f.outside]) {
		assert.equal(await f.open().call(f.request("read_file", { path })), false);
	}
	assert.equal(
		await f.open().call(f.request("list_directory", { path: ".." })),
		false,
	);
});

test("host access binds the resolved target independently of the selected project", async (t) => {
	const f = fixture(t);
	const managed = fileTools(f.scope);
	assert.ok(managed.every((tool) => tool.access() === "ask"));
	const tools = fileTools({
		...f.scope,
		access: (_operation, path) => (path === f.file ? "allowed" : "denied"),
	});
	const read = tools.find((tool) => tool.handler.tool.name === "read_file");
	assert.ok(read);
	assert.equal(read.access(f.request("read_file", { path: name })), "allowed");
	writeFileSync(join(f.project, "other.txt"), "not selected");
	assert.equal(
		read.access(f.request("read_file", { path: "other.txt" })),
		"denied",
	);
	assert.equal(
		read.access(f.request("read_file", { path: f.outside })),
		"denied",
	);
});

test("authorized create and edit write once, independently verify exact bytes, and keep receipts on restart", async (t) => {
	const f = fixture(t);
	const draft = join(f.project, "draft.txt");
	const create = f.request("create_file", {
		path: "draft.txt",
		content: "new\n",
	});
	const edit = f.request("edit_file", change);
	for (const [req, file, expected] of [
		[create, draft, "new\n"],
		[edit, f.file, checklist.replace("08:45", "09:00")],
	] as const) {
		const result = await f.open().call(req);
		assert.ok(result && result.outcome.kind === "effect");
		assert.equal(result.outcome.receipt.path, req.call.arguments.path);
		assert.equal(
			result.outcome.receipt.sha256,
			createHash("sha256").update(readFileSync(file)).digest("hex"),
		);
		assert.deepEqual(readFileSync(file), Buffer.from(expected));
		const next = f.open();
		assert.deepEqual(await next.read(req, signal), result);
		const forged: ToolResult = structuredClone(result);
		forged.outcome = { kind: "effect", receipt: { path: "other" } };
		assert.equal(await next.verifyResult(forged), false);
		assert.equal(
			await next.verifyResult({ ...result, runId: "elsewhere" }),
			false,
		);
		assert.equal(
			await next.read(
				{ ...req, call: { ...req.call, arguments: { path: "other" } } },
				signal,
			),
			undefined,
		);
		writeFileSync(file, "user change");
		assert.ok(await next.verifyResult(result));
		assert.deepEqual(await next.call(req), result);
		assert.equal(readFileSync(file, "utf8"), "user change");
	}
	assert.match(f.prompts.join("\n"), /draft\.txt/);
	assert.match(f.prompts.join("\n"), /行程 list\.txt/);
	assert.deepEqual(readdirSync(f.project).sort(), ["draft.txt", name].sort());
	if (process.platform !== "win32")
		assert.equal(
			statSync(join(f.directory, "files.sqlite")).mode & 0o777,
			0o600,
		);
});

test("decline, revocation and Stop leave the original bytes and no staging file", async (t) => {
	const f = fixture(t);
	for (const decision of ["decline", "revoke", "stop"]) {
		const ctrl = new AbortController();
		const req = f.request("edit_file", change);
		const host = f.open(() => {
			if (decision === "revoke")
				f.settings.change("edit_file", f.settings.read("edit_file"), {
					mode: "revoke",
				});
			if (decision === "stop") ctrl.abort();
			return decision !== "decline";
		});
		const result = await host.call(req, ctrl.signal);
		assert.ok(!result || result.outcome.kind === "denied");
		f.settings.change("edit_file", f.settings.read("edit_file"), {
			mode: "default",
		});
		assert.equal(readFileSync(f.file, "utf8"), checklist);
		assert.deepEqual(readdirSync(f.project), [name]);
	}
});

test("an intervening save, a new target, or an ambiguous edit cannot silently overwrite text", async (t) => {
	const f = fixture(t);
	const other = "same 08:45\r\nchanged by another editor\r\n";
	for (const operation of ["edit_file", "create_file"] as const) {
		const path = operation === "edit_file" ? name : "added.txt";
		const result = await f
			.open(() => {
				writeFileSync(join(f.project, path), other);
				return true;
			})
			.call(
				f.request(
					operation,
					operation === "edit_file" ? change : { path, content: "lost" },
				),
			);
		assert.ok(result && result.outcome.kind === "failed");
		assert.match(fileDiagnostic(result) ?? "", /changed|exists/i);
		assert.equal(readFileSync(join(f.project, path), "utf8"), other);
	}
	for (const oldText of ["08:45", "missing"]) {
		writeFileSync(f.file, checklist + checklist);
		const result = await f.run("edit_file", { ...change, oldText });
		assert.equal(result.kind, "failed");
		assert.equal(readFileSync(f.file, "utf8"), checklist + checklist);
	}
	const stale = await f.run("edit_file", {
		...change,
		version: "0".repeat(64),
	});
	assert.equal(stale.kind, "failed");
	assert.equal(readFileSync(f.file, "utf8"), checklist + checklist);
});

test("a permitted symlink cannot be retargeted between approval and use", async (t) => {
	const f = fixture(t);
	const link = join(f.project, "alias");
	try {
		symlinkSync(f.file, link, "file");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EPERM")
			return t.skip("File symlinks unavailable");
		throw error;
	}
	const selected = selectAttachment(f.scope, link);
	const host = f.open(() => {
		unlinkSync(link);
		symlinkSync(f.outside, link, "file");
		return true;
	});
	const result = await host.call(
		f.request("edit_file", { ...change, path: "alias" }),
	);
	assert.ok(result && result.outcome.kind === "failed");
	assert.equal(readFileSync(f.outside, "utf8"), "outside content");
	assert.equal(readFileSync(f.file, "utf8"), checklist);
	assert.throws(() => attachmentContext([selected]), /changed/i);
	for (const operation of ["read_file", "inspect_path"] as const)
		assert.equal(
			await f.open().call(f.request(operation, { path: "alias" })),
			false,
		);
	assert.deepEqual(await f.run("list_directory", { path: "." }), {
		kind: "value",
		value: [{ name, type: "file" }],
	});
});

test("hard links and substituted parent directories cannot extend authority", async (t) => {
	const f = fixture(t);
	linkSync(f.outside, join(f.project, "linked"));
	assert.equal(
		await f.open().call(f.request("read_file", { path: "linked" })),
		false,
	);
	const folder = join(f.project, "dest");
	mkdirSync(folder);
	const moved = join(f.project, "moved");
	const result = await f
		.open(() => {
			renameSync(folder, moved);
			mkdirSync(folder);
			return true;
		})
		.call(f.request("create_file", { path: "dest/item", content: "new" }));
	assert.ok(result && result.outcome.kind === "failed");
	assert.ok(!existsSync(join(folder, "item")));
	assert.ok(!existsSync(join(moved, "item")));
});

test("text edits keep the original encoding and line endings", async (t) => {
	const f = fixture(t);
	for (const encoding of ["utf8", "utf16le", "utf16be"] as const) {
		for (const newline of ["\r\n", "\n"]) {
			const encode = (text: string) => {
				const bytes = Buffer.from(
					`\ufeff${text.replaceAll("\n", newline)}`,
					encoding === "utf8" ? "utf8" : "utf16le",
				);
				return encoding === "utf16be" ? bytes.swap16() : bytes;
			};
			writeFileSync(f.file, encode("first\nsecond\nthird\n"));
			const result = await f.run("edit_file", {
				path: name,
				oldText: "first\nsecond",
				newText: "one\ntwo",
			});
			assert.equal(result.kind, "effect");
			assert.deepEqual(readFileSync(f.file), encode("one\ntwo\nthird\n"));
		}
	}
});

test("only known file errors reach diagnostics", async (t) => {
	const f = fixture(t);
	for (const path of ["unknown", name]) {
		if (path === name) writeFileSync(f.file, Buffer.from([128, 129]));
		const result = await f.open().call(f.request("read_file", { path }));
		assert.ok(result && result.outcome.kind === "failed");
		const message = fileDiagnostic(result);
		assert.ok(message);
		assert.ok(!message.includes(f.project));
		assert.equal(
			fileDiagnostic({
				...result,
				outcome: { kind: "failed", reason: "private" },
			}),
			undefined,
		);
	}
});

test("a Stop, a withdrawn grant or a competing save just before publication leaves the new bytes untouched", async (t) => {
	const f = fixture(t);
	for (const mode of ["stop", "revoked", "save", "replace staged"]) {
		const ctrl = new AbortController();
		const host = f.open();
		const handler = host.handlers().find((h) => h.tool.name === "edit_file");
		assert.ok(handler);
		const req = f.request("edit_file", change);
		const grant = await handler.authorize(req, ctrl.signal);
		assert.ok(grant instanceof AbortSignal);
		const done = handler.execute(req, { signal: grant, progress() {} });
		const stage = readdirSync(f.project).find((path) =>
			path.startsWith(".theseus-"),
		);
		assert.ok(stage);
		if (mode === "stop") ctrl.abort();
		if (mode === "revoked")
			f.settings.change("edit_file", f.settings.read("edit_file"), {
				mode: "revoke",
			});
		if (mode === "save") writeFileSync(f.file, "another editor");
		if (mode === "replace staged")
			writeFileSync(join(f.project, stage), "unapproved");
		const result = await done;
		assert.ok(result && result.outcome.kind !== "effect");
		assert.equal(
			readFileSync(f.file, "utf8"),
			mode === "save" ? "another editor" : checklist,
		);
		assert.deepEqual(readdirSync(f.project), [name]);
		f.settings.change("edit_file", f.settings.read("edit_file"), {
			mode: "default",
		});
		writeFileSync(f.file, checklist);
	}
});

test("a lost reply resumes from the durable edit receipt once, even after another save", async (t) => {
	const f = fixture(t);
	const req = f.request("edit_file", change);
	let saved: RunState | undefined;
	let batch: RecoveryRecord | undefined;
	const store = {
		load: () => structuredClone(saved),
		commit(next: RunState, previous: number) {
			if ((saved?.revision ?? 0) !== previous) return false;
			saved = structuredClone(next);
			return true;
		},
	};
	const journal = {
		load: () => structuredClone(batch),
		commit(next: RecoveryRecord, previous: number) {
			if ((batch?.revision ?? 0) !== previous) return false;
			batch = structuredClone(next);
			return true;
		},
	};
	let attempts = 0;
	function host() {
		const access = f.open();
		const edit = access.tools.find(
			(tool) => tool.handler.tool.name === "edit_file",
		);
		assert.ok(edit);
		const original = edit.handler.execute;
		edit.handler.execute = async (request, context) => {
			attempts++;
			await original(request, context);
			return;
		};
		return {
			store,
			journal,
			harness: createHarness({
				store,
				verifyResult: access.verifyResult,
				async *model({ results }) {
					if (!results.length) yield { kind: "calls", calls: [req.call] };
					else
						yield {
							kind: "candidate",
							text:
								results[0].outcome.kind === "effect"
									? "Time changed."
									: "Unconfirmed.",
						};
				},
			}),
			dispatcher: createRecoverableDispatcher({ ...access, store, journal }),
		};
	}
	const first = await runHost(host(), {
		kind: "start",
		runId: req.runId,
		input: "Update the time.",
	});
	assert.equal(first.kind, "pending");
	assert.equal(first.report?.status, "missing");
	assert.equal(
		readFileSync(f.file, "utf8"),
		checklist.replace("08:45", "09:00"),
	);
	assert.ok(saved);
	writeFileSync(f.file, "new user text");
	const suspended = await runHost(host(), {
		kind: "suspend",
		runId: req.runId,
		revision: saved.revision,
	});
	assert.equal(suspended.kind, "suspended");
	const next = await runHost(host(), {
		kind: "resume",
		runId: req.runId,
		revision: suspended.revision,
	});
	assert.equal(next.kind, "candidate");
	assert.equal(next.text, "Time changed.");
	assert.equal(attempts, 1);
	assert.equal(f.prompts.length, 1);
	assert.equal(readFileSync(f.file, "utf8"), "new user text");
});

test("a newer edit to a previously read file requires a fresh read, even if the old words still match", async (t) => {
	const f = fixture(t);
	const read = await f.run("read_file", { path: name });
	assert.equal(read.kind, "value");
	const changed = checklist.replace("Next stop", "Departing");
	writeFileSync(f.file, changed);
	const stale = await f.run("edit_file", change);
	assert.equal(stale.kind, "failed");
	assert.equal(readFileSync(f.file, "utf8"), changed);
	assert.equal((await f.run("read_file", { path: name })).kind, "value");
	assert.equal((await f.run("edit_file", change)).kind, "effect");
	assert.equal(readFileSync(f.file, "utf8"), changed.replace("08:45", "09:00"));
});

test("a project alias cannot turn a path through a linked directory into an edit of the wrong file", async (t) => {
	if (process.platform === "win32")
		return t.skip(
			"Windows normalizes parent components before following junctions",
		);
	const f = fixture(t);
	const inner = join(f.base, "inner");
	mkdirSync(inner);
	symlinkSync(inner, join(f.project, "route"), "dir");
	writeFileSync(join(f.base, name), "different target");
	const result = await f
		.open()
		.call(f.request("edit_file", { ...change, path: `route/../${name}` }));
	assert.equal(result, false);
	assert.equal(readFileSync(f.file, "utf8"), checklist);
	assert.equal(readFileSync(join(f.base, name), "utf8"), "different target");
	assert.equal(
		selectAttachment(f.scope, `route/../${name}`).read(),
		"different target",
	);
});

test("a private store and links outside the grant stay out of an otherwise readable directory", async (t) => {
	const f = fixture(t);
	const directory = join(f.project, "private");
	mkdirSync(directory);
	writeFileSync(join(directory, "data"), "private data");
	const route = join(f.project, "outside");
	symlinkSync(f.base, route, process.platform === "win32" ? "junction" : "dir");
	if (process.platform !== "win32")
		symlinkSync(join(f.project, "missing"), join(f.project, "unavailable"));
	const tools = fileTools({
		project: f.project,
		directory,
		access: () => "allowed",
	});
	const list = tools.find(
		(tool) => tool.handler.tool.name === "list_directory",
	);
	const read = tools.find((tool) => tool.handler.tool.name === "read_file");
	assert.ok(list && read);
	assert.equal(
		read.access(f.request("read_file", { path: "private/data" })),
		"denied",
	);
	assert.equal(
		read.access(f.request("read_file", { path: "outside/other.txt" })),
		"denied",
	);
	const result = await list.handler.execute(
		f.request("list_directory", { path: "." }),
		{ signal, permitted: () => true, progress() {} },
	);
	assert.deepEqual(result?.outcome, {
		kind: "value",
		value: [{ name, type: "file" }],
	});
});

test("a grant can allow one script to write without opening access to another path", async (t) => {
	const f = fixture(t);
	const created = join(f.project, "created.txt");
	const tools = fileTools({
		...f.scope,
		access: (operation, target) => {
			if (operation !== "create_file" || !target) return "ask";
			return target === created ? "allowed" : "denied";
		},
	});
	const access = createToolAccess({
		store: { load: () => undefined, commit: () => false },
		journal: { load: () => undefined, commit: () => false },
		tools: () => tools,
		settings: f.settings,
		approve: () => assert.fail("An exact grant requires no further approval"),
	});
	const create = access
		.handlers()
		.find((handler) => handler.tool.name === "create_file");
	assert.ok(create);
	const approved = f.request("create_file", {
		path: "created.txt",
		content: "written",
	});
	const denied = f.request("create_file", {
		path: "other.txt",
		content: "never",
	});
	assert.equal(await create.authorize(denied, signal), false);
	assert.ok(await create.authorize(approved, signal));
	const result = await create.execute(approved, { signal, progress() {} });
	assert.ok(result && result.outcome.kind === "effect");
	assert.equal(readFileSync(created, "utf8"), "written");
	assert.ok(!existsSync(join(f.project, "other.txt")));
});
