import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createToolSettings } from "../src/tool-settings.ts";
import { openNotebook } from "../src/notebook.ts";
import { openNotebookService } from "../src/notebook-service.ts";

const iris = {
	runId: "notes",
	call: { id: "A", name: "append", arguments: { text: "Iris" } },
};
const moss = {
	runId: "notes",
	call: { id: "B", name: "append", arguments: { text: "Moss" } },
};
const signal = new AbortController().signal;

for (const recovery of ["saved", "lookup", "missing"] as const) {
	test(`A lost reply with ${recovery} proof leaves the notebook intact`, (t) => {
		const folder = mkdtempSync(join(tmpdir(), "notebook "));
		t.after(() => rmSync(folder, { recursive: true, force: true }));
		const file = join(folder, "notebook.sqlite");
		const first = openNotebookService(file, { recovery });
		try {
			assert.throws(() => first.append(iris, AbortSignal.abort()));
			assert.equal(first.inspect().attempts, 0);
			assert.deepEqual(first.append(iris, signal), {
				...iris,
				outcome: { kind: "effect", receipt: { line: 1, text: "Iris" } },
			});
			assert.equal(first.append(moss, signal), undefined);
		} finally {
			first.close();
		}
		const next = openNotebookService(file);
		try {
			assert.deepEqual(next.inspect().lines, ["Iris", "Moss"]);
			assert.equal(next.inspect().attempts, 2);
			assert.equal(next.inspect().verified, recovery === "saved" ? 2 : 1);
			assert.equal(next.inspect().lookups, 0);
			assert.equal(next.read({ ...moss, runId: "other" }), undefined);
			assert.equal(
				next.read({
					...moss,
					call: { ...moss.call, arguments: { text: "Iris" } },
				}),
				undefined,
			);
			const receipt = next.read(moss) ?? next.lookup(moss, signal);
			if (recovery === "missing") assert.equal(receipt, undefined);
			else
				assert.deepEqual(receipt, {
					...moss,
					outcome: { kind: "effect", receipt: { line: 2, text: "Moss" } },
				});
			assert.deepEqual(next.read(moss), receipt);
			assert.equal(next.inspect().lookups, recovery === "lookup" ? 1 : 0);
			assert.equal(next.inspect().attempts, 2);
			assert.equal(next.inspect().repeats, 0);
			next.append(moss, signal);
			assert.deepEqual(next.inspect().lines, ["Iris", "Moss", "Moss"]);
			assert.equal(next.inspect().attempts, 3);
			assert.equal(next.inspect().repeats, 1);
		} finally {
			next.close();
		}
	});
}

test("A decision survives another exit without creating service proof", async (t) => {
	const folder = mkdtempSync(join(tmpdir(), "decision "));
	t.after(() => rmSync(folder, { recursive: true, force: true }));
	const first = openNotebook(folder, { recovery: "missing" });
	assert.ok(first);
	try {
		assert.equal((await first.drive(() => true, signal)).kind, "lost");
	} finally {
		first.close();
	}
	const second = openNotebook(folder);
	assert.ok(second);
	try {
		const pending = await second.drive(
			() => assert.fail("Replayed approval"),
			signal,
		);
		assert.ok(pending.kind === "unconfirmed");
		assert.equal(pending.request.call.arguments.text, "Moss");
		assert.deepEqual(
			pending.verified.map((result) => result.call.arguments.text),
			["Iris"],
		);
		assert.equal(await pending.confirm(true), true);
	} finally {
		second.close();
	}
	const third = openNotebook(folder);
	assert.ok(third);
	try {
		assert.deepEqual(
			await third.drive(() => assert.fail("Replayed approval"), signal),
			{
				kind: "answered",
				answer: "I added Iris. You confirmed Moss was added.",
			},
		);
		assert.equal(third.inspect().attempts, 2);
		assert.equal(third.inspect().verified, 1);
		assert.equal(third.inspect().lookups, 0);
	} finally {
		third.close();
	}
});

for (const after of [0, 1]) {
	test(`Stop after ${after} writes leaves only approved lines`, async (t) => {
		const folder = mkdtempSync(join(tmpdir(), "stop "));
		t.after(() => rmSync(folder, { recursive: true, force: true }));
		const controller = new AbortController();
		const first = openNotebook(folder, { recovery: "saved" });
		assert.ok(first);
		let prompts = 0;
		try {
			const result = await first.drive(() => {
				if (prompts++ === after) controller.abort();
				return true;
			}, controller.signal);
			assert.equal(result.kind, "cancelled");
			assert.equal(first.inspect().attempts, after);
		} finally {
			first.close();
		}
		const second = openNotebook(folder);
		assert.ok(second);
		try {
			assert.equal(
				(await second.drive(() => assert.fail("Replayed approval"), signal))
					.kind,
				"cancelled",
			);
			assert.deepEqual(second.inspect().lines, ["Iris"].slice(0, after));
			assert.equal(second.inspect().attempts, after);
		} finally {
			second.close();
		}
	});
}

test("Revoking access during a decision leaves the earlier line intact", async (t) => {
	const folder = mkdtempSync(join(tmpdir(), "revoked "));
	t.after(() => rmSync(folder, { recursive: true, force: true }));
	const settings = createToolSettings({ project: folder, directory: folder });
	const book = openNotebook(folder, { recovery: "saved" });
	assert.ok(book);
	try {
		const result = await book.drive(({ call }) => {
			if (call.arguments.text === "Moss")
				settings.change("append", settings.read("append"), { mode: "revoke" });
			return true;
		}, signal);
		assert.equal(result.kind, "denied");
		assert.equal(book.inspect().attempts, 1);
		assert.deepEqual(book.inspect().lines, ["Iris"]);
	} finally {
		book.close();
	}
	settings.change("append", settings.read("append"), { mode: "default" });
	const again = openNotebook(folder);
	assert.ok(again);
	try {
		assert.equal(
			(await again.drive(() => assert.fail("Replayed denial"), signal)).kind,
			"denied",
		);
		assert.deepEqual(again.inspect().lines, ["Iris"]);
	} finally {
		again.close();
	}
});
