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
import { fileReview } from "../src/file-claims.ts";
import {
	fileActivity,
	fileDiagnostic,
	fileTools,
	type FileOperation,
} from "../src/files.ts";
import { resultFor } from "../src/output.ts";
import { validateBatch } from "../src/validation.ts";
import {
	createHarness,
	type Adapters,
	type RunState,
	type ToolCall,
	type ToolResult,
} from "../src/index.ts";
import { createEngine } from "../src/engine.ts";
import { openSession } from "../src/sessions.ts";
import { runHost } from "../src/host.ts";
import { createFileReader, selectTools } from "../src/selection.ts";
import {
	copyContext,
	currentReads,
	fileEvidenceModel,
	historyReads,
	rememberRead,
	retainHistory,
} from "../src/file-evidence.ts";
import { Inspection } from "../src/inspection.ts";
import { record } from "../src/inspection-record.ts";
import { describeRun } from "../src/inspection-view.ts";
import { createToolAccess, type ApproveTool } from "../src/permissions.ts";
import { createToolSettings } from "../src/tool-settings.ts";
import {
	createRecoverableDispatcher,
	createDispatcher,
	type RecoveryRecord,
	type ToolRequest,
} from "../src/tools.ts";

const checklist = "train time 08:45\r\nNext stop Zürich\r\n";
const name = "行程 list.txt";
const signal = new AbortController().signal;
const change = { path: name, oldText: "08:45", newText: "09:00" };

function fixture(t: TestContext) {
	const base = realpathSync.native(mkdtempSync(join(tmpdir(), "file tests ")));
	t.after(() =>
		rmSync(base, {
			recursive: true,
			force: true,
			maxRetries: 3,
			retryDelay: 100,
		}),
	);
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
		grant = (
			operation: FileOperation,
			_path?: string,
		): "allowed" | "ask" | "denied" =>
			operation === "edit_file" || operation === "create_file"
				? ("ask" as const)
				: ("allowed" as const),
	) => {
		const tools = fileTools({ ...scope, access: grant, settings });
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
				current: async () => true,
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

test("a file change claim needs an effect on the right path from the right operation", async (t) => {
	const f = fixture(t);
	const review = fileReview(f.project);
	const access = f.open();
	const read = await access.call(f.request("read_file", { path: name }));
	const edit = await access.call(f.request("edit_file", change));
	const create = await access.call(
		f.request("create_file", { path: "update.txt", content: "ready" }),
	);
	assert.ok(read && edit && create);
	for (const sentence of [
		"Done. I created update.txt.",
		"I created update.txt for you.",
		'I\'ve created a file named "update.txt".',
		"Your file has been created.",
		"Created **update.txt**.",
		"update.txt was created.",
		"I saved the document as update.txt.",
	]) {
		assert.equal(review.supported(sentence, []), false, sentence);
		assert.equal(review.supported(sentence, [read]), false, sentence);
		assert.equal(review.supported(sentence, [edit]), false, sentence);
		assert.ok(review.supported(sentence, [create]), sentence);
	}
	for (const sentence of [
		'I updated "行程 list.txt".',
		"I successfully edited ./行程 list.txt.",
		"Changed 08:45 to 09:00 in 行程 list.txt.",
		"I replaced 08:45 with 09:00 in 行程 list.txt.",
		"All set, I updated 行程 list.txt.",
		"Per your request, I’ve edited `行程 list.txt`.",
		"The time in 行程 list.txt has been changed from 08:45 to 09:00.",
		"I updated 行程 list.txt from 08:45 to 09:00.",
		"I changed the departure in 行程 list.txt to 09:00.",
		"I updated 行程 list.txt to match.",
		"I replaced the time in 行程 list.txt with 09:00.",
		"08:45 was replaced with 09:00 in 行程 list.txt.",
		"I’ve replaced `08:45` with `09:00` in `行程 list.txt`.",
		"I changed `08:45` to `09:00` in the file.",
		'Changed "08:45" to "09:00" in "行程 list.txt".',
		`I updated "${f.file}".`,
		"The file has been modified.",
	]) {
		assert.equal(review.supported(sentence, [read, create]), false, sentence);
		assert.ok(review.supported(sentence, [edit]), sentence);
	}
	for (const sentence of [
		"I updated update.txt.",
		"I created update.txt and another.txt.",
		"I created update.txt and edited another.txt.",
		"I created update.txt and replaced the time in another.txt.",
		"I created subfolder/update.txt.",
		"I created another.txt to reference update.txt.",
		"I created 行程 list.txt.",
		"I replaced 08:45 with 10:00 in 行程 list.txt.",
		"08:45 was replaced with 10:00 in 行程 list.txt.",
		"I changed `08:45` to `10:00` in the file.",
		"I updated 行程 list.txt from 07:45 to 09:00.",
		"The time in 行程 list.txt has been changed from 08:45 to 10:00.",
		"I changed the departure in 行程 list.txt to 10:00.",
		"I replaced the time in 行程 list.txt with 10:00.",
	])
		assert.equal(review.supported(sentence, [create, edit]), false, sentence);
	const answer = 'I created update.txt and edited "行程 list.txt".';
	assert.ok(review.supported(answer, [edit, create]));
	assert.ok(
		review.supported(
			"I created update.txt and replaced 08:45 with 09:00 in 行程 list.txt.",
			[edit, create],
		),
	);
	const result = resultFor(
		{
			expected: [],
			results: [edit],
			unconfirmed: !review.supported(answer, [edit]),
		},
		answer,
	);
	assert.equal(result.effects, 1);
	assert.equal(result.outcome, "unresolved");
});

test("complete filenames stay distinct from labels, directories and shorter names", async (t) => {
	const f = fixture(t);
	const review = fileReview(f.project, fileActivity(f.scope));
	const access = f.open();
	const paths = [
		"file.txt",
		"document.txt",
		".txt",
		"file-copy.txt",
		name,
		"document/plan.txt",
		"plan.txt",
		"Weekend in June.txt",
		"The Weekend in June.txt",
		"Trip 2026 in June.txt",
		"June.txt",
		"Notes from April to June.txt",
		"Rain and sun.txt",
		"sun.txt",
		"Meeting at dawn.txt",
		"dawn.txt",
	];
	mkdirSync(join(f.project, "document"));
	const edits: ToolResult[] = [];
	for (const path of paths) {
		writeFileSync(join(f.project, path), checklist);
		selectAttachment(f.scope, path).remember("trip");
		const result = await access.call(
			f.request("edit_file", { ...change, path }),
		);
		assert.ok(result && result.outcome.kind === "effect");
		edits.push(result);
	}
	for (const [index, path] of paths.entries()) {
		for (const answer of [
			`I edited ${path}.`,
			`I wrote ${path}.`,
			`I saved ${path}.`,
			`I edited the file named "${path}".`,
			`I updated the attached ${path}.`,
			`I updated the attached ${path}: 08:45 → 09:00.`,
			`I changed the time in the attached ${path} from 08:45 to 09:00.`,
			`I updated ${path}: 08:45 → 09:00.`,
			`- **${path}**: I changed 08:45 to 09:00.`,
			`I updated the document: ./${path}.`,
			`I changed ${path} to show 09:00.`,
		]) {
			assert.equal(review.supported(answer, []), false, answer);
			assert.ok(review.supported(answer, [edits[index]]), answer);
			assert.equal(
				review.supported(
					answer,
					edits.filter((_, i) => i !== index),
				),
				false,
				answer,
			);
		}
	}
});

test("a reported replacement belongs to its full target in the same sentence", async (t) => {
	const f = fixture(t);
	const review = fileReview(f.project);
	const access = f.open();
	const save = async (path: string, oldText: string, newText: string) => {
		writeFileSync(join(f.project, path), oldText);
		const result = await access.call(
			f.request("edit_file", { path, oldText, newText }),
		);
		assert.ok(result && result.outcome.kind === "effect");
		return result;
	};
	const weekend = await save("Weekend in June.txt", "08:45", "09:20");
	const june = await save("June.txt", "08:45", "10:00");
	const total = await save("total.txt", "12", "34");
	const colors = await save("colors.txt", "dark blue", "bright red");
	for (const answer of [
		"I updated Weekend in June.txt, changing 08:45 to 09:20.",
		"I edited Weekend in June.txt and changed the time from 08:45 to 09:20.",
		"I changed the time in Weekend in June.txt from 08:45 to 09:20.",
		"I replaced 08:45 with 09:20 in Weekend in June.txt.",
		"The time in Weekend in June.txt was changed from 08:45 to 09:20.",
		"I edited Weekend in June.txt, setting the departure to 09:20.",
		"I updated Weekend in June.txt, and it now shows 09:20.",
		"I updated Weekend in June.txt, the new time is 09:20.",
		"I updated Weekend in June.txt, 08:45 -> 09:20.",
		"I updated Weekend in June.txt, which reads 09:20.",
		"I updated Weekend in June.txt, now showing 09:20.",
		"I updated Weekend in June.txt, replacing `08:45` with `09:20`.",
	]) {
		assert.ok(review.supported(answer, [weekend]), answer);
		assert.equal(review.supported(answer, [june]), false, answer);
		assert.equal(
			review.supported(answer.replace("09:20", "10:00"), [weekend, june]),
			false,
			answer,
		);
	}
	for (const answer of [
		"I updated total.txt, changing 12 to 34.",
		"I updated total.txt, setting the count to 34.",
		"I updated total.txt and replaced 12 with 34.",
		"I updated total.txt, moving the count from 12 to 34.",
	]) {
		assert.ok(review.supported(answer, [total]), answer);
		assert.equal(
			review.supported(answer.replace("34", "3"), [total]),
			false,
			answer,
		);
	}
	const report =
		'I updated colors.txt, replacing "dark blue" with "bright red".';
	assert.ok(review.supported(report, [colors]));
	assert.equal(
		review.supported(report.replace("dark blue", "sky blue"), [colors]),
		false,
	);
	assert.equal(
		review.supported(report.replace("bright red", "light red"), [colors]),
		false,
	);
	const notes = await save("Notes from April to June.txt", "08:45", "09:20");
	const readme = await save("README", "08:45", "09:20");
	assert.ok(
		review.supported(
			'I replaced "08:45" with "09:20" in Notes from April to June.txt.',
			[notes],
		),
	);
	assert.ok(
		review.supported("I edited README and Weekend in June.txt.", [
			readme,
			weekend,
		]),
	);
	assert.equal(
		review.supported("I edited README and Weekend in June.txt.", [weekend]),
		false,
	);
	assert.equal(
		review.supported(
			"I edited June.txt and Weekend in June.txt to show 09:20.",
			[weekend, june],
		),
		false,
	);
	assert.ok(
		review.supported(
			"I edited Notes from April to June.txt and Weekend in June.txt to show 09:20.",
			[weekend, notes],
		),
	);
	const both =
		"I updated Weekend in June.txt, changing 08:45 to 09:20, and edited June.txt, changing 08:45 to 10:00.";
	assert.ok(review.supported(both, [weekend, june]));
	assert.equal(
		review.supported(both.replace("09:20", "10:00"), [weekend, june]),
		false,
	);
	assert.equal(
		review.supported(both.replace("10:00", "09:20"), [weekend, june]),
		false,
	);
	assert.equal(
		review.supported(
			"I updated Weekend in June.txt, changing 07:00 to 09:20.",
			[weekend],
		),
		false,
	);
	assert.ok(
		review.supported(
			"I updated Weekend in June.txt. The train in June.txt leaves at 10:00.",
			[weekend],
		),
	);
});

test("file labels and reports of completed changes keep the precise target", async (t) => {
	const f = fixture(t);
	const review = fileReview(f.project);
	const path = "checklist.txt";
	writeFileSync(join(f.project, path), checklist);
	const access = f.open();
	const edit = await access.call(f.request("edit_file", { ...change, path }));
	const other = await access.call(f.request("edit_file", change));
	assert.ok(edit && other);
	for (const reply of [
		"The file has been saved as checklist.txt.",
		"The document was saved to checklist.txt.",
		"The changes are saved in checklist.txt.",
		"The changes have just been saved in checklist.txt.",
		"checklist.txt has now been updated.",
		"Your edits were saved in checklist.txt.",
		"The requested edits have been made in checklist.txt.",
		"Saved as checklist.txt.",
		"File saved as checklist.txt.",
		"checklist.txt updated.",
		"Changes saved to checklist.txt.",
		"Changes made to checklist.txt.",
		"The changes to checklist.txt are complete.",
		"I've saved the updated checklist.txt file.",
		"I've made the changes you requested to checklist.txt.",
		"I have made the requested changes to checklist.txt.",
		"We've applied the edits to checklist.txt.",
		"The requested updates to checklist.txt were completed.",
		"Changes have been made to checklist.txt.",
		"I edited the checklist.txt file.",
		"The checklist.txt file was updated.",
		"The file checklist.txt was updated.",
		"Your checklist.txt document has been changed.",
		"I edited the `checklist.txt` file.",
		"I updated the checklist.txt.",
	]) {
		assert.equal(review.supported(reply, []), false, reply);
		assert.ok(review.supported(reply, [edit]), reply);
		assert.equal(review.supported(reply, [other]), false, reply);
		assert.equal(
			review.supported(reply.replace("checklist.txt", "other.txt"), [edit]),
			false,
			reply,
		);
	}
	for (const reply of [
		"I saved checklist.txt with the new time of 09:00.",
		"The file was saved as checklist.txt with the new time of 09:00.",
		"I updated checklist.txt. I changed the time from 08:45 to 09:00.",
		"I updated checklist.txt. It now reads 09:00.",
		"I updated checklist.txt: 08:45 → 09:00.",
		"I changed checklist.txt: 08:45 -> 09:00.",
		"I changed checklist.txt:08:45→09:00.",
		"I updated checklist.txt. The departure time is now 09:00.",
		"I've set the time in checklist.txt to 09:00.",
		"The time in the file checklist.txt was changed from 08:45 to 09:00.",
		"I changed the time in the checklist.txt file from 08:45 to 09:00.",
		"I revised checklist.txt and changed the departure to 09:00.",
		"I updated checklist.txt. The time has been changed from 08:45 to 09:00.",
		"I updated the checklist.txt file. I replaced 08:45 with 09:00.",
		"I made the requested changes to checklist.txt. The new time is 09:00.",
		"I updated checklist.txt. The file now shows 09:00.",
	]) {
		assert.ok(review.supported(reply, [edit]), reply);
		assert.equal(
			review.supported(reply.replace("09:00", "10:00"), [edit]),
			false,
			reply,
		);
	}
	const create = await access.call(
		f.request("create_file", { path: "morning.txt", content: "Train 09:00" }),
	);
	assert.ok(create);
	assert.ok(
		review.supported("I saved morning.txt with the time of 09:00.", [create]),
	);
	assert.equal(
		review.supported("I saved morning.txt with the time of 10:00.", [create]),
		false,
	);
});

test("an attachment claim needs a write to the selected target, including after resume", async (t) => {
	const f = fixture(t);
	const path = "checklist.txt";
	writeFileSync(join(f.project, path), checklist);
	selectAttachment(f.scope, path).remember("trip");
	const other = await f.open().call(f.request("edit_file", change));
	const selected = await f
		.open()
		.call(f.request("edit_file", { ...change, path }));
	assert.ok(selected && other);
	const review = fileReview(f.project, fileActivity(f.scope));
	for (const answer of [
		"I updated the attached file.",
		"I edited my attachment.",
		"I edited the attached checklist.",
		"I updated the uploaded file.",
		"I updated the attached document with the time of 09:00.",
		"The attached document was edited.",
		"The attached file now has been edited.",
		"The attached checklist.txt has just been updated.",
		"The time in the attached file has now been changed from 08:45 to 09:00.",
		"I updated the file you attached.",
		"I updated the attached checklist.txt.",
		"I updated the attached checklist.txt file.",
		"I changed the time in the attached file from 08:45 to 09:00.",
		"I changed the time in the attached checklist.txt from 08:45 to 09:00.",
		"I saved the attached file with the new time of 09:00.",
		"I updated the attached file: 08:45 → 09:00.",
		"I edited the attached file. It now reads 09:00.",
	]) {
		assert.equal(review.supported(answer, []), false, answer);
		assert.equal(review.supported(answer, [other]), false, answer);
		assert.ok(review.supported(answer, [selected]), answer);
		if (answer.includes("09:00"))
			assert.equal(
				review.supported(answer.replace("09:00", "10:00"), [selected, other]),
				false,
				answer,
			);
	}
	assert.equal(
		review.supported("I edited the attached 行程 list.txt.", [selected, other]),
		false,
	);
	assert.ok(
		review.supported("The attached file says the train leaves at 08:45.", []),
	);
	assert.ok(
		review.supported("I can edit the attached file when you're ready.", []),
	);
	assert.ok(
		review.supported(
			"The attached file was created with an 08:45 departure.",
			[],
		),
	);
	const next = await f.open().call({
		...f.request("edit_file", { path, oldText: "09:00", newText: "10:00" }),
		runId: "next",
	});
	assert.ok(next);
	assert.equal(review.supported("I edited the attached file.", [next]), false);
});

test("file labels keep the reported action with the named target and final replacement", async (t) => {
	const f = fixture(t);
	const path = "checklist.txt";
	writeFileSync(join(f.project, path), checklist);
	selectAttachment(f.scope, path).remember("trip");
	const review = fileReview(f.project, fileActivity(f.scope));
	const host = f.open();
	const other = await host.call(f.request("edit_file", change));
	const edit = await host.call(f.request("edit_file", { ...change, path }));
	const later = await host.call(
		f.request("edit_file", { path, oldText: "09:00", newText: "10:00" }),
	);
	assert.ok(other && edit && later);
	for (const answer of [
		"checklist.txt: I changed 08:45 to 09:00.",
		"checklist.txt: Changed 08:45 to 09:00.",
		"checklist.txt: Updated: 08:45 → 09:00.",
		"File: checklist.txt: I changed 08:45 to 09:00.",
		"The checklist.txt file: I replaced 08:45 with 09:00.",
		"The attached file: I changed the time from 08:45 to 09:00.",
		"In checklist.txt, the time was changed from 08:45 to 09:00.",
		"checklist.txt: The departure time was changed from 08:45 to 09:00.",
		"checklist.txt: I updated the departure to 09:00.",
		"checklist.txt: I edited the file. It now reads 09:00.",
		"`checklist.txt`: I replaced `08:45` with `09:00`.",
		"- **checklist.txt**: I changed 08:45 to 09:00.",
		"* **checklist.txt:** Replaced 08:45 with 09:00.",
		"1. `checklist.txt`: I changed 08:45 to 09:00.",
		"- [x] `checklist.txt`: Updated the time to 09:00.",
		"In checklist.txt, I changed 08:45 to 09:00.",
		"For checklist.txt: I changed 08:45 to 09:00.",
		"checklist.txt - I changed 08:45 to 09:00.",
		"**checklist.txt**:\n- I changed 08:45 to 09:00.",
		"### checklist.txt\nChanged 08:45 to 09:00.",
		"File: checklist.txt\nI changed 08:45 to 09:00.",
		"I changed 08:45 to 09:00 (checklist.txt).",
		"I changed 08:45 to 09:00: checklist.txt.",
	]) {
		assert.equal(review.supported(answer, []), false, answer);
		assert.equal(review.supported(answer, [other]), false, answer);
		assert.ok(review.supported(answer, [edit]), answer);
		assert.equal(review.supported(answer, [edit, later, other]), false, answer);
		assert.ok(
			review.supported(answer.replace("09:00", "10:00"), [edit, later, other]),
			answer,
		);
	}
	for (const answer of [
		"checklist.txt: Updated.",
		"checklist.txt: I edited it.",
		"**checklist.txt**: I saved the changes.",
	]) {
		assert.equal(review.supported(answer, [other]), false, answer);
		assert.ok(review.supported(answer, [edit]), answer);
	}
	const list =
		"- checklist.txt: I changed 08:45 to 10:00.\n- 行程 list.txt: I changed 08:45 to 09:00.";
	assert.ok(review.supported(list, [edit, later, other]));
	assert.equal(
		review.supported(list.replace("10:00", "09:00"), [edit, later, other]),
		false,
	);
	assert.equal(
		review.supported(
			"I edited checklist.txt.\n行程 list.txt: I changed 08:45 to 09:00.",
			[edit],
		),
		false,
	);
	for (const answer of [
		"checklist.txt: The train leaves at 08:45.",
		"checklist.txt: Change 08:45 to 09:00.",
		"checklist.txt: I can change the departure to 09:00.",
		"checklist.txt: Was the departure changed to 09:00?",
		"checklist.txt: I haven't changed the time.",
		"### checklist.txt\nThe train leaves at 08:45.",
		"`checklist.txt`: 08:45 → 09:00 would work.",
		"Example:\n> checklist.txt: I changed 08:45 to 09:00.",
		"https://example.org/checklist.txt: I changed 08:45 to 09:00.",
	])
		assert.ok(review.supported(answer, []), answer);
});

test("a final file report follows each passage through successive verified edits", async (t) => {
	const f = fixture(t);
	selectAttachment(f.scope, name).remember("trip");
	const review = fileReview(f.project, fileActivity(f.scope));
	const host = f.open();
	const results: ToolResult[] = [];
	for (const [oldText, newText] of [
		["08:45", "09:20"],
		["Zürich", "Lisbon"],
		["09:20", "10:00"],
	]) {
		const result = await host.call(
			f.request("edit_file", { path: name, oldText, newText }),
		);
		assert.ok(result && result.outcome.kind === "effect");
		results.push(result);
	}
	for (const answer of [
		"I updated the attached file. It now reads 10:00.",
		"I changed the time in the attached file from 08:45 to 10:00.",
		"I changed the time in the attached file from 09:20 to 10:00.",
		"I edited 行程 list.txt: 08:45 → 10:00.",
		"I updated the attached file to show 10:00.",
	]) {
		assert.ok(review.supported(answer, results), answer);
		for (const other of ["09:20", "11:15"])
			assert.equal(
				review.supported(answer.replace("10:00", other), results),
				false,
				answer,
			);
	}
	assert.ok(
		review.supported(
			"I changed `Zürich` to `Lisbon` in 行程 list.txt.",
			results,
		),
	);
	assert.equal(
		readFileSync(f.file, "utf8"),
		checklist.replace("08:45", "10:00").replace("Zürich", "Lisbon"),
	);
	assert.equal(results[0].call.arguments.newText, "09:20");
});

test("a later edit to a different passage with the same time keeps both results", async (t) => {
	const f = fixture(t);
	writeFileSync(f.file, "Train 08:45\r\nBus 09:20\r\n");
	const host = f.open();
	const results: ToolResult[] = [];
	for (const [oldText, newText] of [
		["08:45", "09:20"],
		["Bus 09:20", "Bus 10:00"],
		["Train", "Next train"],
		["09:20\n", "10:30\n"],
	]) {
		const result = await host.call(
			f.request("edit_file", { path: name, oldText, newText }),
		);
		assert.ok(result && result.outcome.kind === "effect");
		results.push(result);
	}
	const review = fileReview(f.project, fileActivity(f.scope));
	const report = "I changed 08:45 to 09:20 in 行程 list.txt.";
	assert.ok(review.supported(report, results.slice(0, 2)));
	assert.equal(
		review.supported(report.replace("09:20", "10:00"), results.slice(0, 2)),
		false,
	);
	assert.ok(review.supported(report.replace("09:20", "10:30"), results));
	assert.equal(review.supported(report, results), false);
	assert.ok(
		review.supported("I changed 09:20 to 10:00 in 行程 list.txt.", results),
	);
	assert.equal(
		readFileSync(f.file, "utf8"),
		"Next train 10:30\r\nBus 10:00\r\n",
	);
});

test("claims about multiple attachments require distinct edits to every stated target", async (t) => {
	const f = fixture(t);
	const names = [
		"checklist.txt",
		"時刻 checklist.txt",
		"Return trip.txt",
		"another.txt",
	];
	const results: ToolResult[] = [];
	const review = fileReview(f.project, fileActivity(f.scope));
	for (const [index, path] of names.entries()) {
		writeFileSync(join(f.project, path), checklist);
		if (index < 2) selectAttachment(f.scope, path).remember("trip");
		const result = await f
			.open()
			.call(f.request("edit_file", { ...change, path }));
		assert.ok(result && result.outcome.kind === "effect");
		results.push(result);
	}
	const [first, second, third, other] = results;
	for (const answer of [
		"I updated both attached files.",
		"I updated both attached files: checklist.txt and 時刻 checklist.txt.",
		"I updated both attached files: checklist.txt & 時刻 checklist.txt.",
		"I changed 08:45 to 09:00 in both attached files: checklist.txt and 時刻 checklist.txt.",
		"Both attached files: I changed 08:45 to 09:00.",
		"Updated:\n- checklist.txt\n- 時刻 checklist.txt",
		"I edited both attachments: `checklist.txt`, `時刻 checklist.txt`.",
		"I updated the attached files (checklist.txt and 時刻 checklist.txt).",
		"I updated both attached files:\n- checklist.txt\n- 時刻 checklist.txt",
		"I updated both attached files:\nchecklist.txt\n時刻 checklist.txt",
		"I updated the following files: checklist.txt and 時刻 checklist.txt.",
		"Updated files:\n1. checklist.txt\n2. 時刻 checklist.txt",
		"Both attached files were updated: checklist.txt and 時刻 checklist.txt.",
		"I updated both attached files:\n- **checklist.txt**: 08:45 → 09:00\n- **時刻 checklist.txt**: 08:45 → 09:00",
		"I updated the attached files.",
		"The attached files have both been updated.",
		"Both attached files have been updated.",
		"I updated both attachments.",
		"I updated both attached checklists.",
		"I changed the times in both checklist.txt and 時刻 checklist.txt from 08:45 to 09:00.",
		"I edited the attached files checklist.txt and 時刻 checklist.txt.",
		"I edited the files you attached.",
		"I updated all attached documents.",
		"I changed the time in both attached files from 08:45 to 09:00.",
		"I updated the attached files. They now read 09:00.",
		"I updated both checklist.txt and 時刻 checklist.txt.",
		"I edited both `checklist.txt` and `時刻 checklist.txt`.",
		"I updated checklist.txt and 時刻 checklist.txt.",
	]) {
		for (const missing of [
			[],
			[first],
			[second],
			[first, first],
			[first, other],
			[second, other],
		])
			assert.equal(review.supported(answer, missing), false, answer);
		assert.ok(review.supported(answer, [first, second]), answer);
		if (answer.includes("09:00"))
			assert.equal(
				review.supported(answer.replace("09:00", "10:00"), [first, second]),
				false,
				answer,
			);
	}
	for (const answer of [
		"I updated both attached files: checklist.txt and another.txt.",
		"I updated both attached files:\n- checklist.txt\n- another.txt",
		"I updated both attached files:\nchecklist.txt\nanother.txt",
		"I updated both attached files (another.txt and 時刻 checklist.txt).",
	])
		assert.equal(
			review.supported(answer, [first, second, other]),
			false,
			answer,
		);
	selectAttachment(f.scope, names[2]).remember("trip");
	const all = "I updated all the attached files.";
	assert.equal(review.supported(all, [first, second, other]), false);
	assert.ok(review.supported(all, [first, second, third, other]));
	for (const claim of [
		"I updated all three attached files.",
		"I updated the 3 attachments.",
	]) {
		assert.equal(review.supported(claim, []), false);
		assert.equal(review.supported(claim, [first, second, other]), false);
		assert.ok(review.supported(claim, [first, second, third, other]));
	}
	assert.equal(
		review.supported("I updated both attached files.", [first, second, third]),
		false,
	);
	assert.equal(
		review.supported("I updated all four attached files.", [
			first,
			second,
			third,
		]),
		false,
	);
	assert.ok(
		review.supported("I edited both checklist.txt and 時刻 checklist.txt.", [
			first,
			second,
			other,
		]),
	);
	assert.ok(
		review.supported("The two attached files show a departure of 08:45.", []),
	);
});

test("the stated replacement must agree with the verified edit", async (t) => {
	const f = fixture(t);
	const review = fileReview(f.project);
	const access = f.open();
	const edit = await access.call(f.request("edit_file", change));
	assert.ok(edit && edit.outcome.kind === "effect");
	for (const reply of [
		"I updated 行程 list.txt to show 09:00.",
		"I changed 行程 list.txt to reflect the new 09:00 departure.",
		'I updated "行程 list.txt" to display the time as "09:00".',
		"行程 list.txt has been edited to say `09:00` instead of `08:45`.",
		"The time in 行程 list.txt was changed from 08:45 to now show 09:00.",
		"I replaced 08:45 with the new time of 09:00 in 行程 list.txt.",
		"I edited 行程 list.txt so it now reads 09:00.",
		"I updated 行程 list.txt so it lists a 09:00 departure.",
		"I changed 行程 list.txt from the old 08:45 departure to a 09:00 departure.",
	]) {
		assert.equal(review.supported(reply, []), false, reply);
		assert.ok(review.supported(reply, [edit]), reply);
		assert.equal(
			review.supported(reply.replace("09:00", "10:00"), [edit]),
			false,
			reply,
		);
	}
	const revised = await access.call(
		f.request("edit_file", { path: name, oldText: "09:00", newText: "19:00" }),
	);
	assert.ok(revised && revised.outcome.kind === "effect");
	assert.equal(
		review.supported("I updated 行程 list.txt to show 9:00.", [revised]),
		false,
	);
	const path = "reminders";
	writeFileSync(join(f.project, path), "Book the ticket");
	const read = await access.call(f.request("read_file", { path }));
	assert.ok(read);
	const renamed = await access.call(
		f.request("edit_file", {
			path,
			oldText: "Book the ticket",
			newText: "Check in",
		}),
	);
	assert.ok(renamed && renamed.outcome.kind === "effect");
	assert.equal(
		review.supported('I changed reminders to display "Check in".', [
			read,
			edit,
		]),
		false,
	);
	assert.ok(
		review.supported('I changed reminders to display "Check in".', [renamed]),
	);
	assert.equal(
		review.supported('I changed reminders to display "Depart now".', [renamed]),
		false,
	);
});

test("a claim about an extensionless file needs a matching receipt", async (t) => {
	const f = fixture(t);
	const review = fileReview(f.project);
	const host = f.open();
	const create = await host.call(
		f.request("create_file", { path: "README", content: "Ready" }),
	);
	const edit = await host.call(
		f.request("edit_file", { path: "README", oldText: "Ready", newText: "Go" }),
	);
	assert.ok(create && edit);
	for (const sentence of [
		"I created `README`.",
		'I created "README".',
		"Created README.",
		"I created a README.",
		"I created the `README` file.",
		"The README was created.",
		"`README` has been created.",
	]) {
		assert.equal(review.supported(sentence, [edit]), false, sentence);
		assert.ok(review.supported(sentence, [create]), sentence);
	}
	for (const sentence of [
		"I changed README to 09:20.",
		"I changed `README` to 09:20.",
		"I replaced README with 09:20.",
		"The README has been changed to 09:20.",
		"I changed Makefile to 09:20.",
	])
		assert.equal(review.supported(sentence, []), false, sentence);
	const result = "I updated README: `Ready` → `Go`.";
	assert.equal(review.supported(result, []), false);
	assert.ok(review.supported(result, [edit]));
	assert.equal(review.supported(result.replace("Go", "Wait"), [edit]), false);
	assert.ok(review.supported("I changed README to show `Go`.", [edit]));
	assert.equal(
		review.supported("I changed README to read Wait.", [edit]),
		false,
	);
	assert.equal(
		review.supported("I changed README to show `Wait`.", [edit]),
		false,
	);
	const replacement = "I replaced `Ready` with `Go` in `README`.";
	assert.equal(review.supported(replacement, [create]), false);
	assert.ok(review.supported(replacement, [edit]));
	assert.equal(
		review.supported("I replaced `Ready` with `Wait` in `README`.", [edit]),
		false,
	);
	assert.equal(review.supported("I created `LICENSE`.", [create]), false);
	assert.equal(review.supported("I created `notes`.", []), false);
	assert.equal(
		review.supported("README was just created with a schedule.", []),
		false,
	);
	assert.equal(
		["I repl", "aced 08:45", " with 09:00 in README."]
			.map(review.progress)
			.join(""),
		"",
	);
});

test("status symbols and Markdown preserve the target, operation and final time", async (t) => {
	const f = fixture(t);
	const path = "checklist.txt";
	writeFileSync(join(f.project, path), checklist);
	const host = f.open();
	const review = fileReview(f.project, fileActivity(f.scope));
	const other = await host.call(f.request("edit_file", change));
	const edit = await host.call(f.request("edit_file", { ...change, path }));
	const later = await host.call(
		f.request("edit_file", { path, oldText: "09:00", newText: "10:00" }),
	);
	assert.ok(other && edit && later);
	for (const marker of [
		"✅ ",
		"✓ ",
		"✔️ ",
		"☑️ ",
		"✏️ ",
		"📝 ",
		"👩🏽‍💻 ",
		"→ ",
		"◼ ",
		"- ✅ ",
		"1. ✓ ",
		"[x] ",
		"- [x] ✔️ ",
		"✅",
		"✅ **",
		"*",
		"_",
	]) {
		const end = marker.endsWith("**")
			? "**"
			: marker === "*" || marker === "_"
				? marker
				: "";
		for (const action of [
			"I updated checklist.txt.",
			"Updated checklist.txt: 08:45 → 09:00.",
			"checklist.txt: I changed 08:45 to 09:00.",
		]) {
			const answer = `${marker}${action}${end}`;
			assert.equal(review.supported(answer, []), false, answer);
			assert.equal(review.supported(answer, [other]), false, answer);
			assert.ok(review.supported(answer, [edit]), answer);
			if (action.includes("09:00")) {
				assert.equal(
					review.supported(answer, [edit, later, other]),
					false,
					answer,
				);
				assert.ok(
					review.supported(answer.replace("09:00", "10:00"), [
						edit,
						later,
						other,
					]),
					answer,
				);
			}
		}
	}
	for (const answer of [
		"checklist.txt: ✅ I changed 08:45 to 09:00.",
		"Done, ✓ Updated checklist.txt: 08:45 → 09:00.",
		"✅ The time in checklist.txt has been set to 09:00.",
		"I set the time in checklist.txt to 09:00.",
		"The time in checklist.txt is now set to 09:00.",
		"The time was set to 09:00 in checklist.txt.",
		"The lists in checklist.txt were changed from 08:45 to 09:00.",
		"The time has been written as 09:00 in checklist.txt.",
	]) {
		assert.equal(review.supported(answer, []), false, answer);
		assert.ok(review.supported(answer, [edit]), answer);
		assert.equal(
			review.supported(answer.replace("09:00", "10:00"), [edit]),
			false,
			answer,
		);
	}
	for (const answer of [
		"checklist.txt: ✅ Updated.",
		"The reports in checklist.txt have been updated.",
	]) {
		assert.equal(review.supported(answer, []), false, answer);
		assert.ok(review.supported(answer, [edit]), answer);
	}
	assert.equal(review.supported("✅ I created checklist.txt.", [edit]), false);
	assert.equal(
		review.supported("✓ Updated checklist.txt. ✅ I updated missing.txt.", [
			edit,
		]),
		false,
	);
});

test("instructions, questions, quotations, read-only observations and ordinary replies stay intact", () => {
	const review = fileReview();
	for (const sentence of [
		"To edit update.txt, replace the first line and save.",
		"Create update.txt and write the word ready.",
		"I can update update.txt once you approve.",
		"I haven't created update.txt.",
		"Did I say I created update.txt?",
		"Was update.txt created?",
		"update.txt contains the departure time.",
		"The attached file says your train is set to leave at 08:45.",
		"The train time is written as 08:45 in checklist.txt.",
		"The time in the attached file is set to 08:45.",
		"The times are written in checklist.txt.",
		"checklist.txt: Your train is set to depart at 08:45.",
		"According to checklist.txt, the departure is set for 08:45.",
		"The attached file states the departure was changed to 08:45.",
		"✅ The attached file says your train leaves at 08:45.",
		"✓ The train time is written as 08:45 in checklist.txt.",
		"✅ Did you update checklist.txt?",
		"✓ I can update checklist.txt once you approve.",
		"update.txt was created in 2020.",
		"The file was created with a 08:45 departure.",
		"checklist.txt was created with an 08:45 departure.",
		"The file was originally created with an 08:45 departure.",
		"The schedule was updated to K4.",
		"The schedule was updated to `B17`.",
		"The schedule was updated from K4 to K5.",
		"The schedule at https://example.org/timetable.txt was updated to K4.",
		"The timetable was updated to K4. See https://example.org/timetable.txt.",
		"I wrote a summary of update.txt.",
		"I created a summary of update.txt.",
		"I generated a report about Weekend in June.txt.",
		"The guide says, “Done. I created update.txt.”",
		'"I created update.txt."',
		"> I created update.txt.",
		"~~~\nI created update.txt.\n~~~",
		"I changed my mind.",
		"I made a list of the changes in checklist.txt.",
		"I made a recommendation about checklist.txt.",
		"I have completed my review of checklist.txt.",
		"The file was saved with the original train time in 2020.",
		"Have you saved the file as checklist.txt?",
		"The changes to checklist.txt are suggestions.",
		"Changes to checklist.txt have not been made.",
		"The file hasn't been saved.",
		"Set the time in checklist.txt to 09:20.",
		"If checklist.txt is saved, ask when the train leaves.",
		"How was checklist.txt updated?",
		"The guide says “I have made the requested changes to checklist.txt.”",
		'I wrote "Hello there".',
		"I wrote HTML code.",
		"I wrote HTML.",
		"I generated SQL examples.",
		"I changed AM to PM.",
		"I changed K4 to K5.",
		"I changed `red` to `blue` in my answer.",
		"I changed the departure to 09:20.",
		"The schedule was updated to show 09:20.",
		"The guide says “I changed README to 09:20.”",
		"I replaced `red` with `blue` in this answer.",
		'I replaced "red" with "blue" in this answer.',
		"I created a new plan for us.",
		"The train leaves at 09:20.",
	])
		assert.ok(review.supported(sentence, []), sentence);
	assert.equal(
		review.progress("Waiting for the train."),
		"Waiting for the train.",
	);
	const chunks = ["Do", "ne. I c", "reated update", ".txt."];
	assert.equal(chunks.map(review.progress).join(""), "");
	review.reset();
	assert.equal(
		review.progress("Reading the checklist."),
		"Reading the checklist.",
	);
});

test("a project alias shares settings, attachments and receipts with its resolved folder", async (t) => {
	const f = fixture(t);
	const alias = join(f.base, "selected trip");
	const subfolder = join(f.project, "tickets");
	mkdirSync(subfolder);
	const windows = process.platform === "win32";
	symlinkSync(
		windows ? f.project : subfolder,
		alias,
		windows ? "junction" : "dir",
	);
	const project = windows ? alias : `${alias}/..`;
	const scope = { ...f.scope, project };
	f.settings.change("read_file", f.settings.read("read_file"), { mode: "ask" });
	assert.deepEqual(
		createToolSettings(scope).read("read_file"),
		f.settings.read("read_file"),
	);
	const selected = selectAttachment(scope, name);
	assert.equal(selected.read(), checklist);
	const edit = await f.open().call(f.request("edit_file", change));
	assert.ok(edit && edit.outcome.kind === "effect");
	assert.ok(fileReview(project).supported(`I updated "${f.file}".`, [edit]));
	const current = selectAttachment(scope, name);
	const next = join(f.base, "next trip");
	const nextTickets = join(next, "tickets");
	mkdirSync(nextTickets, { recursive: true });
	writeFileSync(join(next, name), checklist);
	unlinkSync(alias);
	symlinkSync(
		windows ? next : nextTickets,
		alias,
		windows ? "junction" : "dir",
	);
	assert.throws(() => current.read(), /changed/i);
});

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

test("the whole proposal is bound before an unrelated first decision", async (t) => {
	const f = fixture(t);
	const request = f.request("edit_file", change);
	const calls = [{ id: "first", name: "lookup", arguments: {} }, request.call];
	fileActivity(f.scope).propose(request.runId, calls);
	const bus = "Train canceled\r\nBus 08:45\r\n";
	writeFileSync(f.file, bus);
	fileActivity(f.scope).propose(request.runId, calls);
	const result = await f.open().call(request);
	assert.ok(result && result.outcome.kind === "failed");
	assert.match(result.outcome.reason, /changed/i);
	assert.equal(readFileSync(f.file, "utf8"), bus);
});

test("a batch read cannot replace the evidence used to propose its edit", async (t) => {
	for (const source of ["attachment", "read", "write"]) {
		for (const conflict of [true, false]) {
			const f = fixture(t);
			if (source === "attachment")
				selectAttachment(f.scope, name).remember("trip");
			if (source === "read")
				assert.equal((await f.run("read_file", { path: name })).kind, "value");
			if (source === "write")
				assert.equal(
					(
						await f.run("edit_file", {
							path: name,
							oldText: "train time",
							newText: "departure",
						})
					).kind,
					"effect",
				);
			const bus = "Train canceled\r\nBus 08:45\r\n";
			if (conflict) writeFileSync(f.file, bus);
			const read = f.request("read_file", { path: name });
			const edit = f.request("edit_file", change);
			const batch = [read.call, edit.call];
			fileActivity(f.scope).propose(read.runId, batch);
			const observed = await f.open().call(read);
			assert.ok(observed && observed.outcome.kind === "value");
			fileActivity(f.scope).propose(read.runId, [edit.call]);
			assert.equal(await f.open(() => undefined).call(edit), undefined);
			const next = await f.open().call(structuredClone(edit));
			assert.ok(next);
			assert.equal(next.outcome.kind, conflict ? "failed" : "effect");
			if (conflict) {
				assert.equal(readFileSync(f.file, "utf8"), bus);
				const retry = f.request("edit_file", change);
				fileActivity(f.scope).propose(read.runId, [retry.call]);
				const fresh = await f.open().call(retry);
				assert.ok(fresh && fresh.outcome.kind === "effect");
				assert.equal(
					readFileSync(f.file, "utf8"),
					bus.replace("08:45", "09:00"),
				);
			}
		}
	}
});

test("sequential edits accept our verified writes and preserve an intervening save", async (t) => {
	for (const conflict of [false, true]) {
		const f = fixture(t);
		const first = f.request("edit_file", change);
		const next = f.request("edit_file", {
			path: name,
			oldText: "09:00",
			newText: "10:00",
		});
		fileActivity(f.scope).propose(first.runId, [first.call, next.call]);
		const saved = await f.open().call(first);
		assert.ok(saved && saved.outcome.kind === "effect");
		const bus = "Bus 09:00\r\n";
		if (conflict) writeFileSync(f.file, bus);
		const resumed = await f.open().call(next);
		assert.ok(resumed);
		assert.equal(resumed.outcome.kind, conflict ? "failed" : "effect");
		assert.equal(
			readFileSync(f.file, "utf8"),
			conflict ? bus : checklist.replace("08:45", "10:00"),
		);
	}
});

test("an edit can follow a verified creation of the same file in the batch", async (t) => {
	const f = fixture(t);
	const path = "draft.txt";
	const first = f.request("create_file", { path, content: checklist });
	const second = f.request("edit_file", { ...change, path });
	fileActivity(f.scope).propose(first.runId, [first.call, second.call]);
	const created = await f.open().call(first);
	assert.ok(created && created.outcome.kind === "effect");
	const edited = await f.open().call(second);
	assert.ok(edited && edited.outcome.kind === "effect");
	assert.equal(
		readFileSync(join(f.project, path), "utf8"),
		checklist.replace("08:45", "09:00"),
	);
});

test("a pending edit retains the target and version selected before approval", async (t) => {
	for (const action of ["resume", "save", "replace"]) {
		const f = fixture(t);
		const request = f.request("edit_file", change);
		assert.equal(await f.open(() => undefined).call(request), undefined);
		const bus = "Train canceled\r\nBus 08:45\r\n";
		if (action === "save") writeFileSync(f.file, bus);
		if (action === "replace") {
			renameSync(f.file, join(f.project, "previous.txt"));
			writeFileSync(f.file, checklist);
		}
		const resumed = await f.open().call(structuredClone(request));
		if (action === "resume") {
			assert.ok(resumed && resumed.outcome.kind === "effect");
			assert.equal(
				readFileSync(f.file, "utf8"),
				checklist.replace("08:45", "09:00"),
			);
		} else {
			assert.ok(resumed && resumed.outcome.kind === "failed");
			assert.match(resumed.outcome.reason, /changed/i);
			assert.equal(
				readFileSync(f.file, "utf8"),
				action === "save" ? bus : checklist,
			);
		}
	}
});

test("an attachment protects its file until a fresh read, without changing another request", async (t) => {
	const f = fixture(t);
	const attached = selectAttachment(f.scope, f.file);
	assert.equal(attached.read(), checklist);
	attached.remember("trip");
	const bus = "Train canceled\r\nBus 08:45\r\n";
	writeFileSync(f.file, bus);
	const stale = await f.run("edit_file", change);
	assert.ok(stale.kind === "failed");
	assert.match(stale.reason, /changed/i);
	assert.equal(readFileSync(f.file, "utf8"), bus);
	assert.equal((await f.run("read_file", { path: name })).kind, "value");
	assert.equal((await f.run("edit_file", change)).kind, "effect");
	assert.equal(readFileSync(f.file, "utf8"), bus.replace("08:45", "09:00"));
	writeFileSync(f.file, checklist);
	const fresh = await f
		.open()
		.call({ ...f.request("edit_file", change), runId: "next" });
	assert.ok(fresh && fresh.outcome.kind === "effect");
});

test("each verified write protects the next edit from a competing save", async (t) => {
	const f = fixture(t);
	for (const operation of ["edit_file", "create_file"] as const) {
		const path = operation === "edit_file" ? name : "draft.txt";
		const first = await f.run(
			operation,
			operation === "edit_file" ? change : { path, content: "Train 09:00" },
		);
		assert.equal(first.kind, "effect");
		const file = join(f.project, path);
		const other = "Train 09:00, platform chosen by user";
		writeFileSync(file, other);
		const args = { path, oldText: "09:00", newText: "10:00" };
		const stale = await f.run("edit_file", args);
		assert.ok(stale.kind === "failed");
		assert.match(stale.reason, /changed/i);
		assert.equal(readFileSync(file, "utf8"), other);
		assert.equal((await f.run("read_file", { path })).kind, "value");
		assert.equal((await f.run("edit_file", args)).kind, "effect");
		assert.equal(
			(await f.run("edit_file", { path, oldText: "10:00", newText: "11:00" }))
				.kind,
			"effect",
		);
		assert.equal(readFileSync(file, "utf8"), other.replace("09:00", "11:00"));
	}
});

test("an empty passage fills only an empty text file and preserves its encoding", async (t) => {
	const f = fixture(t);
	const args = { oldText: "", newText: "First line" };
	const tools = f
		.open()
		.handlers()
		.map((handler) => handler.tool);
	assert.ok(
		validateBatch({ tools, results: [] }, [
			f.request("edit_file", { path: "empty", ...args }).call,
		]),
	);
	assert.equal(
		(await f.run("create_file", { path: "empty", content: "" })).kind,
		"effect",
	);
	assert.equal(
		(await f.run("edit_file", { path: "empty", ...args })).kind,
		"effect",
	);
	assert.equal(readFileSync(join(f.project, "empty"), "utf8"), args.newText);
	const bom = join(f.project, "utf16");
	writeFileSync(bom, "\ufeff", "utf16le");
	assert.equal(
		(await f.run("edit_file", { path: "utf16", ...args })).kind,
		"effect",
	);
	assert.deepEqual(
		readFileSync(bom),
		Buffer.from(`\ufeff${args.newText}`, "utf16le"),
	);
	for (const text of [checklist, " ", "\n"]) {
		writeFileSync(f.file, text);
		assert.equal(
			(await f.run("edit_file", { path: name, ...args })).kind,
			"failed",
		);
		assert.equal(readFileSync(f.file, "utf8"), text);
	}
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
			assert.equal((await f.run("read_file", { path: name })).kind, "value");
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
		const done = handler.execute(req, {
			signal: grant,
			current: async () => true,
			progress() {},
		});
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

test("a request superseded while staging cannot publish a create or an edit", async (t) => {
	const f = fixture(t);
	for (const operation of ["edit_file", "create_file"] as const) {
		const host = f.open();
		const handler = host.handlers().find((h) => h.tool.name === operation);
		assert.ok(handler);
		const req = f.request(
			operation,
			operation === "edit_file"
				? change
				: { path: "draft.txt", content: "new" },
		);
		const grant = await handler.authorize(req, signal);
		assert.ok(grant instanceof AbortSignal);
		let current = true;
		const done = handler.execute(req, {
			signal: grant,
			current: async () => current,
			progress() {},
		});
		assert.ok(
			readdirSync(f.project).some((path) => path.startsWith(".theseus-")),
		);
		current = false;
		const result = await done;
		assert.ok(result && result.outcome.kind === "denied");
		assert.equal(readFileSync(f.file, "utf8"), checklist);
		assert.deepEqual(readdirSync(f.project), [name]);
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
		{ signal, permitted: () => true, recheck: async () => true, progress() {} },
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
	const result = await create.execute(approved, {
		signal,
		current: async () => true,
		progress() {},
	});
	assert.ok(result && result.outcome.kind === "effect");
	assert.equal(readFileSync(created, "utf8"), "written");
	assert.ok(!existsSync(join(f.project, "other.txt")));
});

function fileValue(result: ToolResult | false | undefined) {
	assert.ok(result && result.outcome.kind === "value");
	const { value } = result.outcome;
	assert.ok(value && typeof value === "object" && !Array.isArray(value));
	const { source } = value;
	assert.ok(source && typeof source === "object" && !Array.isArray(source));
	assert.equal(source.path, name);
	assert.match(String(source.reference), /^[a-f0-9]{64}$/);
	return { value, source };
}

test("ranges preserve exact lines and samples retain positions without publishing gaps", async (t) => {
	const f = fixture(t);
	const text = "Iris\r\n\r\nZürich\rMoss\n行程";
	writeFileSync(f.file, Buffer.from("\ufeff" + text, "utf16le").swap16());
	const open = f.open();
	const path = name;
	const select = { kind: "range", from: 1, to: 2 };
	const first = await open.call(f.request("read_file", { path, select }));
	const { value, source } = fileValue(first);
	assert.equal(value.content, "Iris\r\n\r\n");
	assert.deepEqual(value.coverage, { kind: "range", lines: 5, from: 1, to: 2 });
	assert.doesNotMatch(JSON.stringify(value), /Moss|Zürich/);
	assert.equal(
		value.version,
		createHash("sha256").update(readFileSync(f.file)).digest("hex"),
	);
	const next = await f.open().call(
		f.request("read_file", {
			...source,
			select: { kind: "range", from: 3, to: 10 },
		}),
	);
	const rest = fileValue(next).value;
	assert.deepEqual(rest.coverage, { kind: "range", lines: 5, from: 3, to: 5 });
	assert.equal(String(value.content) + String(rest.content), text);
	const all = fileValue(
		await f.open().call(f.request("read_file", source)),
	).value;
	assert.deepEqual(all.coverage, { kind: "full", lines: 5 });
	assert.equal(all.content, text);
	for (const size of [2, 6]) {
		const sample = fileValue(
			await f.open().call(
				f.request("read_file", {
					...source,
					select: { kind: "sample", size },
				}),
			),
		).value;
		assert.deepEqual(sample.coverage, {
			kind: "sample",
			lines: 5,
			size: Math.min(size, 5),
		});
		assert.equal(sample.content, undefined);
		if (size === 2)
			assert.deepEqual(sample.rows, [
				{ line: 2, text: "\r\n" },
				{ line: 4, text: "Moss\n" },
			]);
		else
			assert.deepEqual(
				sample.rows,
				["Iris\r\n", "\r\n", "Zürich\r", "Moss\n", "行程"].map((text, i) => ({
					line: i + 1,
					text,
				})),
			);
	}
	const missing = await f.run("read_file", {
		...source,
		select: { kind: "range", from: 6 },
	});
	assert.equal(missing.kind, "failed");
	const invalid = await f.run("read_file", {
		...source,
		select: { kind: "range", from: 2, to: 1 },
	});
	assert.equal(invalid.kind, "failed");
	const tools = open.handlers().map((h) => h.tool);
	const malformed: ToolCall["arguments"][] = [
		{ kind: "range", from: 0 },
		{ kind: "sample", size: 1.5 },
		{ kind: "full", size: 1 },
		{ kind: "count", contains: "" },
		{ kind: "range", from: Number.MAX_SAFE_INTEGER + 1 },
	];
	for (const select of malformed) {
		const req = f.request("read_file", { path, select });
		assert.equal(validateBatch({ tools, results: [] }, [req.call]), false);
	}
	writeFileSync(f.file, "");
	const empty = fileValue(
		await open.call(
			f.request("read_file", { path, select: { kind: "sample", size: 3 } }),
		),
	).value;
	assert.deepEqual(empty.rows, []);
	assert.deepEqual(empty.coverage, { kind: "sample", size: 0, lines: 0 });
});

test("the record, project and fresh grant must agree on each selected value", async (t) => {
	const f = fixture(t);
	const req = f.request("read_file", {
		path: name,
		select: { kind: "range", from: 1 },
	});
	const open = f.open();
	const result = await open.call(req);
	assert.ok(result);
	const { source, value } = fileValue(result);
	assert.deepEqual(await f.open().read(req, signal), result);
	assert.ok(
		await open.verifyResult({
			...result,
			call: {
				...result.call,
				arguments: { select: { from: 1, kind: "range" }, path: name },
			},
		}),
	);
	const tampered: ToolCall["arguments"][] = [
		{ content: "false" },
		{ coverage: { kind: "full", lines: 2 } },
		{ source: { path: "other", reference: source.reference } },
	];
	for (const patch of tampered) {
		assert.equal(
			await open.verifyResult({
				...result,
				outcome: { kind: "value", value: { ...value, ...patch } },
			}),
			false,
		);
	}
	writeFileSync(join(f.project, "copy"), checklist);
	const wrong = await f.run("read_file", { ...source, path: "copy" });
	assert.equal(wrong.kind, "failed");
	const other = fixture(t);
	const foreign = await other.run("read_file", source);
	assert.equal(foreign.kind, "failed");
	const blocked = f.open(undefined, (_, path) =>
		path === f.file ? "denied" : "allowed",
	);
	assert.equal(await blocked.read(req, signal), undefined);
	assert.equal(await blocked.verifyResult(result), false);
	assert.equal(await blocked.call(f.request("read_file", source)), false);
	f.settings.change("read_file", f.settings.read("read_file"), {
		mode: "revoke",
	});
	assert.equal(await open.read(req, signal), undefined);
	assert.equal(await open.verifyResult(result), false);
	assert.equal(await open.call(f.request("read_file", source)), false);
	f.settings.change("read_file", f.settings.read("read_file"), {
		mode: "default",
	});
	assert.equal(await open.read(req, signal), undefined);
	assert.deepEqual(
		fileValue(await open.call(f.request("read_file", source))).value.content,
		checklist,
	);
	const replacement = join(f.project, "next");
	writeFileSync(replacement, checklist);
	renameSync(replacement, f.file);
	const stale = await f.run("read_file", source);
	assert.equal(stale.kind, "failed");
	unlinkSync(f.file);
	assert.equal((await f.run("read_file", source)).kind, "failed");
});

test("a worker can share a source without passing an approval or saved rows", async (t) => {
	const f = fixture(t);
	const req = f.request("read_file", {
		path: name,
		select: { kind: "sample", size: 1 },
	});
	let allowed = true;
	let approvals = 0;
	const worker = (worker: string) =>
		createFileReader({
			...f.scope,
			worker,
			access: () => (allowed ? "ask" : "denied"),
			approve: () => {
				approvals++;
				return true;
			},
		});
	const owner = worker("first");
	const handler = owner.handlers()[0];
	const grant = await handler.authorize(req, signal);
	assert.ok(grant instanceof AbortSignal);
	const result = await handler.execute(req, { signal: grant, progress() {} });
	assert.ok(result);
	assert.equal(approvals, 1);
	assert.ok(await worker("first").verifyResult(result));
	const peer = worker("second");
	assert.equal(await peer.read(req, signal), undefined);
	assert.equal(await peer.verifyResult(result), false);
	let seen = false;
	const guarded = peer.model(async function* () {
		seen = true;
		yield { kind: "candidate", text: "private" };
	});
	const turn = {
		version: 1 as const,
		runId: req.runId,
		input: "When?",
		instructions: "",
		tools: [handler.tool],
		results: [result],
	};
	const hidden = [];
	for await (const reply of guarded(turn, signal)) hidden.push(reply);
	assert.equal(seen, false);
	assert.match(hidden[0].text ?? "", /couldn’t verify/);
	const readAgain = peer.handlers()[0];
	const secondGrant = await readAgain.authorize(req, signal);
	assert.ok(secondGrant instanceof AbortSignal);
	const copied = await readAgain.execute(req, {
		signal: secondGrant,
		progress() {},
	});
	assert.deepEqual(copied, result);
	assert.equal(approvals, 2);
	const revoked = peer.model(async function* () {
		allowed = false;
		yield { kind: "candidate", text: "private" };
	});
	const stopped = [];
	for await (const reply of revoked(turn, signal)) stopped.push(reply);
	assert.match(stopped[0].text ?? "", /couldn’t verify/);
	assert.equal(await peer.read(req, signal), undefined);
	assert.equal(await owner.verifyResult(result), false);
});

test("inspection records coverage and UTF-8 response volume without file contents or references", async (t) => {
	const f = fixture(t);
	writeFileSync(f.file, "Moss Moss\nElsewhere\nMoss\n");
	const run = new Inspection();
	const choices = [
		{ kind: "full" },
		{ kind: "range", from: 2 },
		{ kind: "sample", size: 2 },
		{ kind: "count", contains: "Moss" },
	] as const;
	const requests = choices.map((select) =>
		f.request("read_file", { path: name, select }),
	);
	const position = { version: 1 as const, runId: "trip", revision: 1 };
	run.event({ ...position, kind: "calls", calls: requests.map((r) => r.call) });
	const results: ToolResult[] = [];
	const volumes = [];
	for (const req of requests) {
		const result = await f.open().call(req);
		assert.ok(result);
		const { value } = fileValue(result);
		results.push(result);
		volumes.push(Buffer.byteLength(JSON.stringify(value)));
	}
	const computation = fileValue(results[3]).value;
	assert.equal(computation.count, 2);
	assert.equal(computation.first, 1);
	assert.equal(computation.last, 3);
	assert.doesNotMatch(JSON.stringify(computation), /Moss|Elsewhere/);
	run.event({ ...position, kind: "accepted", results });
	const measured = record.parse(run.finish("answered"));
	assert.deepEqual(
		measured.tools.map((t) => t.file?.bytes),
		volumes,
	);
	assert.deepEqual(
		measured.tools.map((t) => t.file?.returned),
		[3, 1, 2, 0],
	);
	const report = describeRun(measured);
	assert.match(report, /count across 3 lines/);
	assert.match(report, /range, 1 of 3 lines/);
	assert.doesNotMatch(
		JSON.stringify(measured) + report,
		/Moss|Elsewhere|行程|[a-f0-9]{64}/,
	);
});

test("a verified edit retires the selected text without losing the edit receipt", async (t) => {
	const f = fixture(t);
	const open = f.open();
	const read = await open.call(
		f.request("read_file", { path: name, select: { kind: "range", from: 1 } }),
	);
	const { value } = fileValue(read);
	const edit = await open.call(
		f.request("edit_file", { ...change, version: value.version }),
	);
	assert.ok(read && edit && edit.outcome.kind === "effect");
	const results = [read, edit];
	const guarded = fileEvidenceModel(async function* (turn, _signal, context) {
		assert.deepEqual(turn.results, [edit]);
		assert.doesNotMatch(JSON.stringify(context), /08:45/);
		yield { kind: "candidate", text: "Edited." };
	}, open.verifyResult);
	const replies = [];
	for await (const reply of guarded(
		{
			version: 1,
			runId: read.runId,
			tools: [],
			input: "Edit",
			instructions: "",
			results,
		},
		signal,
		{
			messages: [
				{ role: "tool", callId: read.call.id, content: JSON.stringify(value) },
			],
			contextTokens: 8192,
			outputTokens: 256,
			purpose: "conversation",
			toolChoice: "auto",
		},
	))
		replies.push(reply);
	assert.deepEqual(replies, [{ kind: "candidate", text: "Edited." }]);
	assert.equal(results.length, 2);
	assert.equal(
		readFileSync(f.file, "utf8"),
		checklist.replace("08:45", "09:00"),
	);
});

test("revocation during selection or the host answer leaves no stale claim", async (t) => {
	for (const during of ["draft", "answer"]) {
		const f = fixture(t);
		let allowed = true;
		let state: RunState | undefined;
		const store = {
			load: () => state,
			commit(next: RunState) {
				state = next;
				return true;
			},
		};
		const reader = createFileReader({
			...f.scope,
			worker: "reader",
			access: () => (allowed ? "allowed" : "denied"),
		});
		const dispatcher = createDispatcher({ ...reader, store });
		const req = f.request("read_file", {
			path: name,
			select: { kind: "range", from: 1 },
		});
		let answers = 0;
		const model = reader.model(async function* (turn) {
			if (!turn.results.length) yield { kind: "calls", calls: [req.call] };
			else {
				if (during === "draft") allowed = false;
				yield { kind: "candidate", text: "08:45" };
			}
		});
		const harness = createHarness(
			selectTools({ store, model, verifyResult: reader.verifyResult }, () => ({
				kind: "reads",
				reads: dispatcher.discover(),
				current: (_result, active) => active,
				answer() {
					answers++;
					if (during === "answer") allowed = false;
					return "08:45";
				},
			})),
		);
		const reply = await runHost(
			{ harness, dispatcher },
			{ kind: "start", runId: req.runId, input: "When?" },
		);
		assert.ok(reply.kind === "candidate");
		assert.match(reply.text, /couldn’t verify/);
		assert.equal(answers, during === "draft" ? 0 : 1);
	}
});

test("a full read needs current bytes for answers and a recorded replacement for recovery", async (t) => {
	const f = fixture(t);
	const access = f.open();
	const full = f.request("read_file", { path: f.file });
	const initial = await access.call(full);
	assert.ok(initial && initial.outcome.kind === "value");
	assert.deepEqual(initial.outcome.value, {
		content: checklist,
		version: createHash("sha256").update(checklist).digest("hex"),
	});
	writeFileSync(f.file, "Updated");
	assert.equal(await access.verifyResult(initial), false);
	assert.equal(await access.read(full, signal), undefined);
	const current = await access.call(
		f.request("read_file", { path: `./${name}` }),
	);
	assert.ok(current);
	const replacement = (call: ToolCall) => ({
		followingEdits: [],
		followingReads: [call],
	});
	assert.equal(
		await f.open().verifyResult(initial, replacement(current.call)),
		true,
	);
	assert.equal(
		await f
			.open()
			.verifyResult(initial, replacement({ ...current.call, id: "unknown" })),
		false,
	);
	writeFileSync(join(f.project, "other.txt"), "Updated");
	const other = await access.call(
		f.request("read_file", { path: "other.txt" }),
	);
	assert.ok(other);
	assert.equal(
		await access.verifyResult(initial, replacement(other.call)),
		false,
	);
	const denied = f.open(undefined, (_, path) =>
		path === f.file ? "denied" : "allowed",
	);
	assert.equal(
		await denied.verifyResult(initial, replacement(current.call)),
		false,
	);
	assert.equal(await denied.verifyResult(current), false);
	unlinkSync(f.file);
	assert.equal(await access.verifyResult(current), false);
});

test("a competing save permits a fresh file read but cannot supply a row or count", async (t) => {
	for (const action of ["range", "count", "other", "refresh", "revoke"]) {
		const f = fixture(t);
		const access = f.open();
		const read = await access.call(f.request("read_file", { path: name }));
		assert.ok(read);
		const next = f.request("read_file", {
			path: action === "other" ? "bookings.txt" : name,
			...(action === "range" && { select: { kind: "range", from: 2 } }),
			...(action === "count" && {
				select: { kind: "count", contains: "Zürich" },
			}),
		});
		const model = fileEvidenceModel(async function* () {
			if (action === "revoke")
				f.settings.change("read_file", f.settings.read("read_file"), {
					mode: "revoke",
				});
			writeFileSync(f.file, "Updated");
			yield { kind: "calls", calls: [next.call] };
		}, access.verifyResult);
		for await (const output of model(
			{
				version: 1,
				runId: read.runId,
				input: "Check the train.",
				instructions: "",
				tools: [],
				results: [read],
			},
			signal,
		)) {
			assert.equal(output.kind, action === "refresh" ? "calls" : "candidate");
			if (output.kind === "candidate")
				assert.match(output.text, /couldn’t verify/);
		}
		assert.equal(await access.verifyResult(read), false);
	}
});

test("an edit proves the earlier selection was replaced only for that recorded operation", async (t) => {
	const f = fixture(t);
	const open = f.open();
	const path = name;
	const read = await open.call(
		f.request("read_file", {
			path,
			select: { kind: "range", from: 1 },
		}),
	);
	assert.ok(read && read.outcome.kind === "value");
	const edit = await open.call(f.request("edit_file", change));
	assert.ok(edit && edit.outcome.kind === "effect");
	const check = (result: ToolResult, call: ToolCall) =>
		f.open().verifyResult(result, { followingEdits: [call] });
	assert.equal(await check(read, edit.call), true);
	assert.equal(await open.verifyResult(read), false);
	assert.equal(await open.read(read, signal), undefined);
	assert.equal(await check(read, { ...edit.call, id: "other" }), false);
	assert.equal(
		await check(read, {
			...edit.call,
			arguments: { ...edit.call.arguments, newText: "11:00" },
		}),
		false,
	);
	assert.equal(
		await check(
			{
				...read,
				outcome: { kind: "value", value: "made up" },
			},
			edit.call,
		),
		false,
	);
	assert.equal(await check({ ...read, runId: "elsewhere" }, edit.call), false);
	const other = "other.txt";
	writeFileSync(join(f.project, other), checklist);
	const different = await open.call(
		f.request("edit_file", { ...change, path: other }),
	);
	assert.ok(different && different.outcome.kind === "effect");
	assert.equal(await check(read, different.call), false);
	const fresh = await open.call(
		f.request("read_file", { path, select: { kind: "full" } }),
	);
	assert.ok(fresh && fresh.outcome.kind === "value");
	writeFileSync(f.file, "changed separately");
	assert.equal(await check(fresh, edit.call), false);
	const pending = f.request("edit_file", { ...change, path: f.file });
	assert.equal(await check(fresh, pending.call), false);
	f.settings.change("read_file", f.settings.read("read_file"), {
		mode: "revoke",
	});
	assert.equal(await check(read, edit.call), false);
});

test("retained selections keep their original runs when two calls share an ID", async (t) => {
	const f = fixture(t);
	const access = f.open();
	const other = "next.txt";
	writeFileSync(join(f.project, other), "Next train");
	const history = [];
	for (const path of [name, other]) {
		const req = f.request("read_file", {
			path,
			select: { kind: "range", from: 1 },
		});
		const result = await access.call({
			runId: path,
			call: { ...req.call, id: "line" },
		});
		assert.ok(result && result.outcome.kind === "value");
		const message = {
			role: "tool" as const,
			content: JSON.stringify(result.outcome.value),
			callId: result.call.id,
		};
		rememberRead(message, result, access.verifyResult);
		history.push(message);
	}
	const model = copyContext({ history });
	const current = currentReads(
		[],
		access.verifyResult,
		signal,
		true,
		historyReads(model.history),
	);
	assert.ok(current && (await current()));
	writeFileSync(f.file, "Revised departure");
	assert.equal(await current(), false);
	const shorter = model.history.slice(1);
	retainHistory(model.history, shorter);
	assert.equal(await current(), true);
	unlinkSync(join(f.project, other));
	assert.equal(await current(), false);
	retainHistory(shorter, []);
	assert.equal(await current(), true);
});

test("editing the file from an earlier conversation turn allows a fresh read after the edit", async (t) => {
	const f = fixture(t);
	const session = openSession(f.scope);
	try {
		const { store, journal } = session;
		const access = f.open();
		const dispatcher = createRecoverableDispatcher({
			...access,
			store,
			journal,
		});
		const engine = createEngine({
			contextTokens: 16384,
			outputTokens: 512,
			async context({ tools }, stop) {
				return {
					history: await session.requestHistory(
						{ tools, verifyResult: access.canReplay },
						stop,
					),
				};
			},
		});
		const read = () =>
			f.request("read_file", { path: name, select: { kind: "range", from: 1 } })
				.call;
		const harness = createHarness({
			engine,
			store,
			verifyResult: access.verifyResult,
			model: fileEvidenceModel(async function* (turn, _, context) {
				assert.ok(context);
				session.recordModel(turn.runId, context);
				if (turn.input === "Check the time.") {
					if (!turn.results.length) yield { kind: "calls", calls: [read()] };
					else yield { kind: "candidate", text: "Ready." };
					return;
				}
				if (!turn.results.length) {
					assert.match(JSON.stringify(context.history), /08:45/);
					yield {
						kind: "calls",
						calls: [f.request("edit_file", { ...change, path: f.file }).call],
					};
					return;
				}
				assert.equal(turn.results[0].outcome.kind, "effect");
				assert.doesNotMatch(JSON.stringify(context.history), /08:45/);
				if (turn.results.length === 1) yield { kind: "calls", calls: [read()] };
				else {
					assert.match(JSON.stringify(turn.results[1].outcome), /09:00/);
					yield { kind: "candidate", text: "Updated to 09:00." };
				}
			}, access.verifyResult),
		});
		const host = { store, journal, dispatcher, engine, harness };
		const ask = async (input: string) =>
			runHost(host, await session.start(input, host));
		const before = await ask("Check the time.");
		assert.ok(before.kind === "candidate");
		const after = await ask("Move it to 09:00.");
		assert.ok(after.kind === "candidate");
		assert.equal(after.text, "Updated to 09:00.");
		assert.equal(f.prompts.length, 1);
	} finally {
		session.close();
	}
});

test("a follow-up after an edit keeps the new count and drops the old search arguments", async (t) => {
	for (const selected of [false, true]) {
		const f = fixture(t);
		const ledger = "bookings.txt";
		writeFileSync(join(f.project, ledger), "08:45\n09:00\n09:00\n");
		const session = openSession(f.scope);
		const { store, journal, id } = session;
		const access = f.open();
		const dispatcher = createRecoverableDispatcher({
			...access,
			store,
			journal,
		});
		const tools = dispatcher.discover();
		const read = () =>
			f.request("read_file", { path: name, select: { kind: "range", from: 1 } })
				.call;
		const first = read();
		const edit = f.request("edit_file", { ...change, path: f.file }).call;
		const fresh = read();
		const adapters: Adapters = {
			store,
			verifyResult: access.verifyResult,
			engine: createEngine({ contextTokens: 16384, outputTokens: 512 }),
			model: fileEvidenceModel(async function* (turn, _, context) {
				assert.ok(context);
				session.recordModel(turn.runId, context);
				const lookup = (id: string) =>
					turn.results.find(({ call }) => call.id === id);
				const updated = lookup(edit.id);
				const route = updated ? fresh : first;
				const count = updated ? "new" : "old";
				const result = lookup(route.id);
				if (!result) yield { kind: "calls", calls: [route] };
				else if (!lookup(count)) {
					const time = JSON.stringify(result.outcome).match(/\d\d:\d\d/)?.[0];
					assert.ok(time);
					const call = f.request("read_file", {
						path: ledger,
						select: { kind: "count", contains: time },
					}).call;
					yield {
						kind: "calls",
						calls: [{ ...call, id: count }],
						text: `Count bookings for ${time}.`,
					};
				} else if (!updated) yield { kind: "calls", calls: [edit] };
				else yield { kind: "candidate", text: "Ready." };
			}, access.verifyResult),
		};
		const options = selected
			? selectTools(adapters, () => ({
					kind: "reads",
					reads: tools.filter((tool) => tool.name === "read_file"),
					current: (_, signal) => signal,
					answer: () => "Ready.",
				}))
			: adapters;
		const host = {
			store,
			journal,
			dispatcher,
			engine: options.engine,
			harness: createHarness(options),
		};
		try {
			const answer = await runHost(
				host,
				await session.start("Move the departure and check the bookings.", host),
			);
			assert.ok(answer.kind === "candidate");
			assert.equal(answer.text, "Ready.");
			assert.equal(f.prompts.length, 1);
		} finally {
			session.close();
		}
		const reopened = openSession({ ...f.scope, id });
		try {
			const history = await reopened.requestHistory(
				{ tools, verifyResult: f.open().canReplay },
				signal,
			);
			assert.doesNotMatch(JSON.stringify(history), /08:45/);
			assert.match(JSON.stringify(history), /Count bookings for 09:00/);
			const count = history.find((message) => message.callId === "new");
			assert.ok(count);
			assert.equal(JSON.parse(count.content).count, 2);
		} finally {
			reopened.close();
		}
	}
});

test("an independent route requested again after editing the departure still governs the booking count", async (t) => {
	const hosts = [false, true].flatMap((selected) =>
		[false, true].map((ordinary) => ({ selected, ordinary })),
	);
	for (const { selected, ordinary } of hosts)
		for (const mode of ["unchanged", "replace", "remove", "revoke"]) {
			const f = fixture(t);
			const routeFile = join(f.project, "route.txt");
			writeFileSync(routeFile, "Express");
			writeFileSync(join(f.project, "bookings.txt"), "Express\nLocal\nLocal\n");
			const session = openSession(f.scope);
			const { store, journal, id } = session;
			const access = f.open();
			const dispatcher = createRecoverableDispatcher({
				...access,
				store,
				journal,
			});
			const tools = dispatcher.discover();
			const line = { kind: "range", from: 1 };
			const first = f.request("read_file", { path: name, select: line }).call;
			const route = f.request("read_file", {
				path: "route.txt",
				...(ordinary ? {} : { select: line }),
			}).call;
			const edit = f.request("edit_file", {
				...change,
				path: selected ? f.file : `./${name}`,
			}).call;
			const input = "Change the departure and prepare the count.";
			const adapters: Adapters = {
				store,
				verifyResult: access.verifyResult,
				engine: createEngine({ contextTokens: 16384, outputTokens: 512 }),
				model: fileEvidenceModel(async function* (turn, _, context) {
					assert.ok(context);
					session.recordModel(turn.runId, context);
					const find = (id: string) =>
						turn.results.find((r) => r.call.id === id);
					const value = find(route.id)?.outcome;
					if (!turn.results.length) yield { kind: "calls", calls: [first] };
					else if (!value) yield { kind: "calls", calls: [route] };
					else if (!find(edit.id)) yield { kind: "calls", calls: [edit] };
					else if (!find("count")) {
						assert.equal(find(first.id), undefined);
						assert.equal(value.kind, "value");
						const contains = (value.value as { content: string }).content;
						const lookup = f.request("read_file", {
							path: "bookings.txt",
							select: { kind: "count", contains },
						}).call;
						yield {
							kind: "calls",
							text: "Count the active route.",
							calls: [{ ...lookup, id: "count" }],
						};
					} else yield { kind: "candidate", text: "Ready." };
				}, access.verifyResult),
			};
			const options = selected
				? selectTools(adapters, () => ({
						kind: "reads",
						reads: tools.filter((tool) => tool.name === "read_file"),
						current: (_, signal) => signal,
						answer: () => "Ready.",
					}))
				: adapters;
			const host = {
				store,
				journal,
				dispatcher,
				harness: createHarness(options),
				engine: options.engine,
			};
			try {
				const reply = await runHost(host, await session.start(input, host));
				assert.equal(reply.kind, "candidate");
				const state = await store.load(reply.runId);
				assert.ok(state);
				const routes = state.results.filter(
					({ call }) => call.arguments.path === "route.txt",
				);
				assert.equal(routes.length, 2);
				assert.equal(routes[0].call.id, route.id);
				assert.notEqual(routes[1].call.id, route.id);
				assert.deepEqual(routes[0].call.arguments, routes[1].call.arguments);
				assert.deepEqual(
					state.fileInputs?.find((batch) => batch.first === routes[1].call.id)
						?.reads,
					[],
				);
				assert.deepEqual(
					state?.fileInputs?.find((batch) => batch.first === "count")?.reads,
					[routes[1].call.id],
				);
				assert.equal(state.candidate, "Ready.");
			} finally {
				session.close();
			}
			if (mode === "replace") writeFileSync(routeFile, "Local");
			if (mode === "remove") unlinkSync(routeFile);
			const reopened = openSession({ ...f.scope, id });
			try {
				const reader = f.open(undefined, (_, target) =>
					mode === "revoke" && target === routeFile ? "denied" : "allowed",
				);
				const history = await reopened.requestHistory(
					{ tools, verifyResult: reader.canReplay },
					signal,
				);
				const current = history.find((message) => message.callId === "count");
				if (mode === "unchanged") {
					assert.ok(current);
					assert.equal(JSON.parse(current.content).count, 1);
				} else
					assert.doesNotMatch(
						JSON.stringify(history),
						/Express|Count the active route|contains/,
					);
			} finally {
				reopened.close();
			}
		}
});

test("an edited input retires computed facts and their later lookups before correction and replay", async (t) => {
	for (const selected of [false, true])
		for (const shape of [
			"fallback",
			"refresh",
			"together",
			"restart",
			"summary",
			"prior",
			"prior count",
			"prior ordinary",
			"prior ordinary count",
		]) {
			const f = fixture(t);
			const together = shape === "together";
			const refresh =
				shape === "refresh" || shape === "restart" || shape === "summary";
			const compact = shape === "summary";
			const olderCount = shape.endsWith(" count");
			const prior = shape.startsWith("prior");
			writeFileSync(join(f.project, "bookings.txt"), "08:45\n09:00\n09:00\n");
			writeFileSync(join(f.project, "platform.txt"), "West\nEast\nEast");
			writeFileSync(
				join(f.project, "guide.txt"),
				"Station guide. ".repeat(6000),
			);
			const read = (
				id: string,
				path: string,
				select: ToolCall["arguments"],
			) => ({ id, name: "read_file", arguments: { path, select } });
			const line = { kind: "range", from: 1 };
			const first = shape.includes("ordinary")
				? { id: "original", name: "read_file", arguments: { path: f.file } }
				: read("original", name, line);
			const count = read("old", "bookings.txt", {
				kind: "count",
				contains: "08:45",
			});
			const seat = read("platform", "platform.txt", line);
			const edit = f.request("edit_file", {
				...change,
				path: selected ? `./${name}` : f.file,
			}).call;
			const fresh = read("fresh", name, line);
			const updated = read("new", "bookings.txt", {
				kind: "count",
				contains: "09:00",
			});
			const stages: ToolCall[][] = [
				...(olderCount
					? []
					: together
						? [[first, count]]
						: prior
							? [[count]]
							: [[first], [count]]),
				[seat],
				...(compact
					? [
							[read("guide", "guide.txt", { kind: "full" })],
							[read("notice", "guide.txt", line)],
						]
					: []),
				[edit],
				[fresh],
				...(refresh ? [[updated]] : []),
			];
			let session = openSession(f.scope);
			const id = session.id;
			let index = 0;
			let resumed = false;
			let summarized = false;
			let corrected = false;
			let older: ToolResult | undefined;
			function prepare() {
				const { store, journal } = session;
				const access = f.open((request) =>
					request.call.id !== edit.id || shape !== "restart" || resumed
						? true
						: undefined,
				);
				const dispatcher = createRecoverableDispatcher({
					...access,
					store,
					journal,
				});
				const reads = dispatcher
					.discover()
					.filter((tool) => tool.name === "read_file");
				const adapters: Adapters = {
					store,
					verifyResult: access.verifyResult,
					engine: createEngine({
						contextTokens: compact ? 4096 : 16384,
						outputTokens: 512,
						async context({ tools }, signal) {
							return {
								history: await session.requestHistory(
									{ tools, verifyResult: access.canReplay },
									signal,
								),
							};
						},
					}),
					model: fileEvidenceModel(async function* (turn, _, context) {
						assert.ok(context);
						if (context.purpose === "compaction") {
							const hasCount = context.messages.some(
								(message) => message.callId === "old",
							);
							if (hasCount) summarized = true;
							yield {
								kind: "candidate",
								text: hasCount
									? "Original count was one."
									: "Check current details.",
							};
							return;
						}
						session.recordModel(turn.runId, context);
						if (turn.input === "Check the time.") {
							if (!turn.results.length) yield { kind: "calls", calls: [first] };
							else if (olderCount && turn.results.length === 1)
								yield { kind: "calls", calls: [count] };
							else yield { kind: "candidate", text: "Ready." };
							return;
						}
						if (prior && !index) {
							if (selected && !turn.results.length) {
								yield { kind: "calls", calls: [olderCount ? count : first] };
								return;
							}
							assert.match(
								JSON.stringify([turn.results, context.history]),
								/08:45/,
							);
						}
						if (
							turn.results.some((result) => result.call.id === edit.id) &&
							!together
						) {
							assert.doesNotMatch(
								JSON.stringify(context.messages),
								/Original count was one|West|Count the old time/,
							);
							assert.ok(
								!turn.results.some(
									({ call, outcome }) =>
										["old", "platform"].includes(call.id) &&
										outcome.kind === "value",
								),
							);
						}
						const calls = stages[index++];
						if (calls)
							yield {
								kind: "calls",
								calls,
								...(calls.includes(count) && { text: "Count the old time." }),
							};
						else yield { kind: "candidate", text: "Checking." };
					}, access.verifyResult),
					answers: {
						subjects: (turn) =>
							turn.input === "Check the time."
								? []
								: [
										{
											kind: "fact",
											label: "Bookings",
											sources: [
												{ callId: "old", path: ["count"] },
												{ callId: "new", path: ["count"] },
											],
										},
									],
						claims: () => undefined,
						correct({ turn, evidence }) {
							corrected = true;
							if (!together)
								assert.ok(
									!turn.results.some((r) =>
										["old", "platform"].includes(r.call.id),
									),
								);
							assert.deepEqual(evidence, [
								together || refresh
									? {
											kind: "value",
											label: "Bookings",
											value: refresh ? "2" : "1",
										}
									: { kind: "missing", label: "Bookings" },
							]);
							return undefined;
						},
					},
				};
				const options = selected
					? selectTools(adapters, () => ({
							kind: "reads",
							reads,
							previous: older ? [{ tool: reads[0], result: older }] : [],
							current: (_, signal) => signal,
							answer(results) {
								if (older || !prior) {
									if (!together)
										assert.ok(
											!results.some((r) =>
												["old", "platform"].includes(r.call.id),
											),
										);
								}
								return "Ready.";
							},
						}))
					: adapters;
				return {
					store,
					journal,
					dispatcher,
					engine: options.engine,
					harness: createHarness(options),
				};
			}
			try {
				let host = prepare();
				if (prior) {
					const reply = await runHost(
						host,
						await session.start("Check the time.", host),
					);
					assert.equal(reply.kind, "candidate");
					older = (await host.store.load(reply.runId))?.results.at(-1);
					assert.ok(older);
					if (selected)
						assert.equal(
							session
								.stageContext()
								.commit([{ role: "assistant", content: "Checked." }]),
							true,
						);
					session.close();
					session = openSession({ ...f.scope, id });
					host = prepare();
				}
				let answer = await runHost(
					host,
					await session.start("Move the departure and check the count.", host),
				);
				if (shape === "restart") {
					assert.equal(answer.kind, "pending");
					const { runId, revision } = answer.event;
					assert.equal(
						(await runHost(host, { kind: "suspend", runId, revision })).kind,
						"suspended",
					);
					session.close();
					session = openSession({ ...f.scope, id });
					resumed = true;
					host = prepare();
					answer = await runHost(host, await session.resume(host));
				}
				assert.equal(answer.kind, "candidate");
				assert.equal(corrected, true);
				if (compact) assert.equal(summarized, true);
				assert.equal(
					answer.text,
					together
						? "Bookings is 1."
						: refresh
							? "Bookings is 2."
							: "I can’t determine Bookings.",
				);
				const state = await host.store.load(answer.runId);
				assert.equal(state?.candidate, answer.text);
				assert.ok(
					state?.results.some(
						({ call, outcome }) =>
							call.id === (olderCount ? "platform" : "old") &&
							outcome.kind === "value",
					),
				);
				assert.match(readFileSync(f.file, "utf8"), /09:00/);
				session.close();
				session = openSession({ ...f.scope, id });
				const history = await session.requestHistory(
					{
						tools: host.dispatcher.discover(),
						verifyResult: f.open().canReplay,
					},
					signal,
				);
				if (!together)
					assert.doesNotMatch(
						JSON.stringify(history),
						/West|Count the old time/,
					);
				if (refresh)
					assert.ok(history.some((message) => message.callId === "new"));
			} finally {
				session.close();
			}
		}
});

const methods = [
	"ordinary",
	"full",
	"range",
	"sample",
	"count",
	"source",
] as const;
type Method = (typeof methods)[number];

function payload(result: ToolResult | false | undefined) {
	assert.ok(result && result.outcome.kind === "value");
	return result.outcome.value as {
		content: string;
		rows: { text: string }[];
		count: number;
		source: { path: string; reference: string };
	};
}

async function orderedLookup(
	t: TestContext,
	selected: boolean,
	source: Method,
	lookup: Method,
) {
	const f = fixture(t);
	const original = source === "count" ? "go\ngo" : "2";
	const replacement = source === "count" ? "go" : "1";
	writeFileSync(f.file, original);
	for (const [path, content] of [
		["1.txt", "East"],
		["2.txt", "West"],
		["platforms.txt", "East\nWest"],
		["stops.txt", "South\nEast\nWest"],
		["bookings.txt", "1\n2\n1"],
		["notice.txt", "Open"],
	])
		writeFileSync(join(f.project, path), content);
	const access = f.open();
	const reference = async (path: string) =>
		payload(
			await access.call(
				f.request("read_file", { path, select: { kind: "full" } }),
			),
		).source;
	const read = (id: string, args: ToolCall["arguments"]) => ({
		id,
		name: "read_file",
		arguments: args,
	});
	async function request(
		method: Method,
		path: string,
		row = 1,
	): Promise<ToolCall["arguments"]> {
		switch (method) {
			case "ordinary":
				return { path };
			case "full":
				return { path, select: { kind: "full" } };
			case "range":
				return { path, select: { kind: "range", from: row, to: row } };
			case "sample":
				return { path, select: { kind: "sample", size: row } };
			case "count":
				return {
					path,
					select: {
						kind: "count",
						contains: path === "bookings.txt" ? String(row) : "go",
					},
				};
			case "source":
				return reference(path);
		}
	}
	const first = read("initial", await request(source, f.file));
	const notice = read("notice", { path: "notice.txt" });
	const edit = f.request("edit_file", {
		path: `./${name}`,
		oldText: original,
		newText: replacement,
	}).call;
	const fresh = read(
		"fresh",
		await request(source === "source" ? "ordinary" : source, name),
	);
	const refresh = (methods.indexOf(source) + methods.indexOf(lookup)) % 2 === 0;
	async function dependent(id: string, result: ToolResult | undefined) {
		const value = payload(result);
		const row = Number(value.content ?? value.rows?.[0]?.text ?? value.count);
		assert.equal(row, id === "old" ? 2 : 1);
		const path =
			lookup === "range"
				? "platforms.txt"
				: lookup === "sample"
					? "stops.txt"
					: lookup === "count"
						? "bookings.txt"
						: `${row}.txt`;
		return read(id, await request(lookup, path, row));
	}
	let session = openSession(f.scope);
	const { store, journal, id } = session;
	const dispatcher = createRecoverableDispatcher({ ...access, store, journal });
	const tools = dispatcher.discover();
	const path =
		lookup === "count"
			? ["count"]
			: lookup === "sample"
				? ["rows", "0", "text"]
				: ["content"];
	const expected =
		lookup === "count"
			? "2"
			: lookup === "ordinary" || lookup === "full" || lookup === "source"
				? "East"
				: "East\n";
	let corrected = false;
	const adapters: Adapters = {
		store,
		verifyResult: access.verifyResult,
		engine: createEngine({ contextTokens: 16384, outputTokens: 512 }),
		model: fileEvidenceModel(async function* (turn, _, context) {
			assert.ok(context);
			session.recordModel(turn.runId, context);
			const find = (id: string) =>
				turn.results.find((result) => result.call.id === id);
			if (!turn.results.length) yield { kind: "calls", calls: [first, notice] };
			else if (!find(edit.id)) {
				if (!find("old"))
					yield {
						kind: "calls",
						text: "Check the previous route.",
						calls: [await dependent("old", find("initial"))],
					};
				else yield { kind: "calls", calls: [edit] };
			} else {
				assert.equal(find("initial"), undefined);
				assert.notEqual(find("old")?.outcome.kind, "value");
				assert.equal(payload(find("notice")).content, "Open");
				assert.doesNotMatch(
					JSON.stringify(context.messages),
					/Check the previous route/,
				);
				if (!find("fresh")) yield { kind: "calls", calls: [fresh] };
				else if (refresh && !find("new"))
					yield {
						kind: "calls",
						calls: [await dependent("new", find("fresh"))],
					};
				else yield { kind: "candidate", text: "Checking." };
			}
		}, access.verifyResult),
		answers: {
			subjects: () => [
				{
					kind: "fact",
					label: "Result",
					sources: ["old", "new"].map((callId) => ({ callId, path })),
				},
			],
			claims: () => undefined,
			correct({ turn, evidence }) {
				assert.ok(!turn.results.some(({ call }) => call.id === "old"));
				assert.deepEqual(evidence, [
					refresh
						? { kind: "value", label: "Result", value: expected }
						: { kind: "missing", label: "Result" },
				]);
				corrected = true;
				return undefined;
			},
		},
	};
	const options = selected
		? selectTools(adapters, () => ({
				kind: "reads",
				reads: tools.filter(({ name }) => name === "read_file"),
				current: (_, signal) => signal,
				answer: (results) => {
					assert.ok(!results.some(({ call }) => call.id === "old"));
					return "Checking.";
				},
			}))
		: adapters;
	const host = {
		store,
		journal,
		dispatcher,
		engine: options.engine,
		harness: createHarness(options),
	};
	try {
		const reply = await runHost(
			host,
			await session.start("Check the route, then switch trains.", host),
		);
		assert.equal(reply.kind, "candidate");
		assert.ok(corrected);
		assert.equal(
			reply.text,
			refresh ? `Result is ${expected}.` : "I can’t determine Result.",
		);
		const saved = await store.load(reply.runId);
		assert.equal(saved?.candidate, reply.text);
		assert.deepEqual(
			saved?.fileInputs?.find(({ first }) => first === "old")?.reads,
			["initial", "notice"],
		);
		assert.deepEqual(
			saved?.fileInputs?.find(({ first }) => first === "fresh")?.reads,
			["notice"],
		);
		session.close();
		session = openSession({ ...f.scope, id });
		const history = await session.requestHistory(
			{ tools, verifyResult: f.open().canReplay },
			signal,
		);
		assert.ok(history.some(({ callId }) => callId === "notice"));
		assert.ok(history.some(({ callId }) => callId === "fresh"));
		assert.equal(
			history.some(({ callId }) => callId === "new"),
			refresh,
		);
		assert.ok(
			!history.some(({ callId }) => callId === "initial" || callId === "old"),
		);
		assert.doesNotMatch(JSON.stringify(history), /Check the previous route/);
	} finally {
		session.close();
	}
}

for (const source of methods)
	test(`an edited ${source} input retires all six lookup forms and keeps independent reads`, async (t) => {
		for (const selected of [false, true])
			for (const lookup of methods)
				await orderedLookup(t, selected, source, lookup);
	});

test("a verified edit removes dependent failure details from the model, correction and replay", async (t) => {
	for (const selected of [false, true]) {
		for (const denied of [false, true]) {
			const f = fixture(t);
			const ledger = join(f.project, "bookings.txt");
			if (denied) writeFileSync(ledger, "08:45\n");
			const access = f.open(undefined, (_, target) =>
				target === ledger && denied ? "denied" : "allowed",
			);
			const session = openSession(f.scope);
			try {
				const { store, journal } = session;
				const dispatcher = createRecoverableDispatcher({
					...access,
					store,
					journal,
				});
				const read = f.request("read_file", { path: name }).call;
				const notice = f.request("read_file", { path: "notice.txt" }).call;
				const dependent = f.request("read_file", {
					path: "bookings.txt",
					select: { kind: "count", contains: "08:45" },
				}).call;
				const edit = f.request("edit_file", change).call;
				let checked = false;
				const adapters: Adapters = {
					store,
					verifyResult: access.verifyResult,
					engine: createEngine({ contextTokens: 16384, outputTokens: 512 }),
					model: fileEvidenceModel(async function* (turn, _, context) {
						assert.ok(context);
						session.recordModel(turn.runId, context);
						const find = (call: ToolCall) =>
							turn.results.find((item) => item.call.id === call.id);
						if (find(edit)) {
							assert.equal(find(notice)?.outcome.kind, "failed");
							assert.equal(find(dependent), undefined);
							assert.ok(
								!context.messages.some(
									(message) =>
										message.callId === dependent.id ||
										message.calls?.some(({ id }) => id === dependent.id),
								),
							);
							assert.doesNotMatch(
								JSON.stringify(context.messages),
								/Counting departures/,
							);
							yield { kind: "candidate", text: "Checking." };
						} else if (find(dependent)) {
							assert.equal(
								find(dependent)?.outcome.kind,
								denied ? "denied" : "failed",
							);
							yield { kind: "calls", calls: [edit] };
						} else if (find(read)) {
							yield {
								kind: "calls",
								text: "Counting departures.",
								calls: [dependent],
							};
						} else yield { kind: "calls", calls: [read, notice] };
					}, access.verifyResult),
					answers: {
						subjects: () => [
							{ kind: "action", callId: edit.id, label: "change the time" },
						],
						claims: () => undefined,
						correct({ turn, evidence }) {
							assert.ok(
								!turn.results.some(({ call }) => call.id === dependent.id),
							);
							assert.deepEqual(evidence, [
								{ kind: "completed", label: "change the time" },
							]);
							checked = true;
						},
					},
				};
				const options = selected
					? selectTools(adapters, () => ({
							kind: "reads",
							reads: dispatcher
								.discover()
								.filter(({ name }) => name === "read_file"),
							current: (_, signal) => signal,
							answer: () => "Checking.",
						}))
					: adapters;
				const host = {
					store,
					journal,
					dispatcher,
					engine: options.engine,
					harness: createHarness(options),
				};
				const event = await runHost(
					host,
					await session.start("Count, then update the time.", host),
				);
				assert.equal(event.kind, "candidate");
				assert.ok(checked);
				const history = await session.requestHistory(
					{ tools: dispatcher.discover(), verifyResult: access.canReplay },
					signal,
				);
				assert.ok(!history.some((message) => message.callId === dependent.id));
				assert.ok(history.some((message) => message.callId === notice.id));
				assert.ok(history.some((message) => message.callId === edit.id));
				const restricted = await session.requestHistory(
					{ tools: dispatcher.discover(), verifyResult: f.open().canReplay },
					signal,
				);
				assert.ok(!restricted.some((message) => message.callId === edit.id));
				assert.equal(
					(await store.load(event.runId))?.results[2].outcome.kind,
					denied ? "denied" : "failed",
				);
			} finally {
				session.close();
			}
		}
	}
});

test("file reads retire across a batch, a later approval and a restarted journal", async (t) => {
	for (const selected of [false, true]) {
		for (const mode of [
			"batch",
			"separate",
			"journal",
			"relative",
			"absolute",
			"same",
			"ordinary",
			"ordinary journal",
		]) {
			const f = fixture(t);
			const line = { path: name, select: { kind: "range", from: 1 } };
			const { call: read } = f.request(
				"read_file",
				mode.startsWith("ordinary") ? { path: f.file } : line,
			);
			const { call: edit } = f.request("edit_file", {
				...change,
				path:
					mode === "relative"
						? `./${name}`
						: mode === "absolute"
							? f.file
							: name,
			});
			const { call: later } = f.request("create_file", {
				path: "notice.txt",
				content: "Ready.",
			});
			const { call: fresh } = f.request("read_file", line);
			let resumed = false;
			let edits = 0;
			let corrections = 0;
			function host(session: ReturnType<typeof openSession>) {
				const { store, journal } = session;
				const access = f.open((request) => {
					if (request.call.id === edit.id) edits++;
					if (request.call.id === later.id && !resumed) return;
					return true;
				});
				const dispatcher = createRecoverableDispatcher({
					...access,
					store,
					journal,
				});
				const adapters: Adapters = {
					store,
					engine: createEngine({ contextTokens: 16384, outputTokens: 512 }),
					verifyResult: access.verifyResult,
					model: fileEvidenceModel(async function* (turn, _, context) {
						const has = (call: ToolCall) =>
							turn.results.some((r) => r.call.id === call.id);
						if (!turn.results.length) {
							const calls =
								mode === "batch"
									? [read, edit]
									: mode === "journal" || mode === "ordinary journal"
										? [read, edit, later]
										: [read];
							yield { kind: "calls", calls };
						} else if (!has(edit)) {
							assert.ok(has(read));
							yield {
								kind: "calls",
								calls: mode === "separate" ? [edit] : [edit, later],
							};
						} else {
							assert.equal(has(read), false);
							assert.doesNotMatch(JSON.stringify(context), /train time 08:45/);
							if (mode !== "batch" && !has(later))
								yield { kind: "calls", calls: [later] };
							else if (!has(fresh)) yield { kind: "calls", calls: [fresh] };
							else yield { kind: "candidate", text: "Check the record." };
						}
					}, access.verifyResult),
					answers: {
						subjects: () => [
							{
								kind: "fact",
								label: "Departure",
								sources: [read, fresh].map(({ id }) => ({
									callId: id,
									path: ["content"],
								})),
							},
							{ kind: "action", label: "edit the time", callId: edit.id },
						],
						claims: () => undefined,
						correct({ turn, evidence }) {
							assert.ok(!turn.results.some((r) => r.call.id === read.id));
							assert.deepEqual(evidence, [
								{
									kind: "value",
									label: "Departure",
									value: "train time 09:00\r\n",
								},
								{ kind: "completed", label: "edit the time" },
							]);
							corrections++;
							return undefined;
						},
					},
				};
				const options = selected
					? selectTools(adapters, () => ({
							kind: "reads",
							reads: dispatcher
								.discover()
								.filter((tool) => tool.name === "read_file"),
							current: (_, signal) => signal,
							answer: () => "Check the record.",
						}))
					: adapters;
				return {
					harness: createHarness(options),
					dispatcher,
					engine: options.engine,
					store,
					journal,
				};
			}
			let session = openSession(f.scope);
			try {
				let active = host(session);
				const start = await session.start("Update the time.", active);
				let reply = await runHost(active, start);
				if (mode !== "batch") {
					assert.ok(reply.kind === "pending");
					assert.equal(reply.report.status, "needs_approval");
					const stop = await runHost(active, {
						kind: "suspend",
						runId: start.runId,
						revision: reply.event.revision,
					});
					assert.equal(stop.kind, "suspended");
					const { id } = session;
					session.close();
					session = openSession({ ...f.scope, id });
					resumed = true;
					active = host(session);
					reply = await runHost(active, await session.resume(active));
				}
				assert.ok(reply.kind === "candidate", JSON.stringify(reply));
				assert.match(reply.text, /09:00/);
				assert.match(reply.text, /edit the time succeeded/);
				assert.doesNotMatch(reply.text, /08:45/);
				assert.equal(corrections, 1);
				assert.equal(edits, 1);
				assert.equal(
					readFileSync(f.file, "utf8"),
					checklist.replace("08:45", "09:00"),
				);
				const saved = await session.current(active);
				assert.ok(saved);
				assert.equal(saved.status, "answered");
				assert.deepEqual(
					saved.results.map(({ outcome }) => outcome.kind),
					mode === "batch"
						? ["value", "effect", "value"]
						: ["value", "effect", "effect", "value"],
				);
				assert.equal(await f.open().verifyResult(saved.results[0]), false);
				assert.equal(await f.open().verifyResult(saved.results[1]), true);
			} finally {
				session.close();
			}
		}
	}
});
