import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { createEngine } from "@acuo/theseus/engine";
import { createHarness } from "@acuo/theseus";
import { createAssignment } from "@acuo/theseus/assignments";

const table = {
	kind: "deliverable",
	label: "submit the invoice CSV",
	destination: "finance/invoices.csv",
	version: "2",
	required: { columns: ["invoice", "total"], rows: 2, total: 95 },
};
const attachment = {
	kind: "deliverable",
	label: "send the attachment",
	destination: "finance/inbox",
	version: "3",
	required: { filename: "invoices.csv", attachmentVersion: "2" },
};
const departure = {
	kind: "fact",
	label: "The train departure",
	sources: [{ document: "Schedule", value: "08:45" }],
};
const claims = (text, target = table) =>
	text === "Done. The train leaves at 08:45."
		? [
				{ kind: "completed", label: target.label },
				{ kind: "value", label: departure.label, value: "08:45" },
			]
		: undefined;
const start = {
	kind: "start",
	version: 1,
	runId: "invoices",
	tools: [],
	input: "Submit the invoices and confirm the train time.",
	instructions: "",
};
const finished = "Done. The train leaves at 08:45.";
function proof(target, changes = {}) {
	return {
		kind: "delivered",
		version: target.version,
		destination: target.destination,
		authorized: true,
		contents: structuredClone(target.required),
		...changes,
	};
}
function memory() {
	let saved;
	return {
		load: () => structuredClone(saved),
		commit(record, previous) {
			if ((saved?.revision ?? 0) !== previous) return false;
			saved = structuredClone(record);
			return true;
		},
	};
}
async function last(events) {
	let current;
	for await (const event of events) current = event;
	return current;
}
const ledger = [];
async function exercise(observed, expected, target = table, repair) {
	const store = memory();
	const calls = [];
	const harness = createHarness({
		store,
		verifyResult: () => true,
		async *model() {
			calls.push("initial answer");
			yield { kind: "candidate", text: finished };
		},
		answers: {
			subjects: () => [departure, target],
			claims: (text) => claims(text, target),
			async inspectDelivery(wanted, turn, signal) {
				assert.deepEqual(wanted, target);
				assert.equal(turn.runId, "invoices");
				signal.throwIfAborted();
				return typeof observed === "function" ? observed() : observed;
			},
			correct:
				repair &&
				((request) => {
					calls.push("correct unsupported answer");
					return repair(request);
				}),
		},
	});
	const answer = await last(harness.run(start));
	assert.equal(answer.text, expected);
	assert.equal(store.load().candidate, expected);
	assert.deepEqual(
		calls,
		repair
			? ["initial answer", "correct unsupported answer"]
			: ["initial answer"],
	);
	ledger.push({ answer: answer.text, calls });
}
await exercise(proof(table), finished);
await exercise(proof(attachment), finished, attachment);
const unknown =
	"The train departure is 08:45. I can’t confirm the request to submit the invoice CSV.";
const failed =
	"The train departure is 08:45. The request to submit the invoice CSV failed.";
const draft =
	"The train departure is 08:45. I verified a draft. I can’t confirm the request to submit the invoice CSV.";
await exercise(undefined, unknown);
await exercise(() => {
	throw new Error("Private service details");
}, unknown);
await exercise(proof(table, { destination: "finance/old.csv" }), unknown);
await exercise(proof(table, { version: "1" }), unknown);
await exercise(proof(table, { authorized: false }), unknown);
await exercise(proof(table, { contents: { rows: 2 } }), unknown);
await exercise(
	proof(table, { contents: { ...table.required, total: 100 } }),
	failed,
);
await exercise(proof(table, { kind: "draft" }), draft);
await exercise(proof(table, { kind: "failed" }), failed);
await exercise(
	proof(table, { kind: "denied" }),
	"The train departure is 08:45. Permission to submit the invoice CSV was denied.",
);
await exercise(
	proof(attachment, {
		contents: { ...attachment.required, attachmentVersion: "1" },
	}),
	"The train departure is 08:45. The request to send the attachment failed.",
	attachment,
);
const patch = {
	...table,
	label: "submit the patch",
	destination: "submission",
	required: { changed: ["clock.ts"] },
};
await exercise(
	proof(patch, { contents: { changed: [], localEdits: ["clock.ts"] } }),
	"The train departure is 08:45. The request to submit the patch failed.",
	patch,
);
let latest;
await exercise(
	() => latest,
	finished,
	table,
	({ evidence }) => {
		assert.equal(evidence[1].kind, "unconfirmed");
		latest = proof(table);
		return finished;
	},
);
latest = undefined;
await exercise(
	() => latest,
	unknown,
	table,
	() => finished,
);

function at(event, kind) {
	return { kind, runId: event.runId, version: 1, revision: event.revision };
}
async function interrupted(after) {
	const store = memory();
	const journal = memory();
	const writes = [];
	const requests = [];
	const tool = {
		name: "send",
		description: "Deliver the report",
		schema: { type: "object" },
	};
	const call = { id: "post", name: "send", arguments: {} };
	let independent;
	const handler = {
		tool,
		authorize: (_, signal) => signal,
		execute(request) {
			const receipt = {
				...request,
				outcome: { kind: "effect", receipt: { index: 1 } },
			};
			writes.push(receipt);
			return receipt;
		},
	};
	const options = {
		assignmentId: "report",
		store,
		applies: () => true,
		recovery: { journal, handlers: () => [handler], read: () => writes[0] },
		verifyResult(received) {
			assert.deepEqual(received, writes[0]);
			return true;
		},
		async *model(turn) {
			requests.push(
				turn.results.length ? "answer after submission" : "request submission",
			);
			if (turn.results.length) yield { kind: "candidate", text: finished };
			else yield { kind: "calls", calls: [call] };
		},
		answers: {
			subjects: () => [departure, table],
			claims: (text) => claims(text),
			inspectDelivery: () => independent,
			correct: () => finished,
		},
	};
	const original = createAssignment(options);
	const calls = await last(original.run({ ...start, tools: [tool] }));
	if (after)
		assert.equal(
			(await original.dispatcher.dispatch(calls)).status,
			"complete",
		);
	const stop = await last(original.run(at(calls, "suspend")));
	const fresh = createAssignment(options);
	const resumed = await last(fresh.run(at(stop, "resume")));
	assert.equal(writes.length, after ? 1 : 0);
	const receipt = await fresh.dispatcher.dispatch(resumed);
	assert.equal(receipt.status, "complete");
	assert.equal(writes.length, 1);
	const answer = await last(
		fresh.run({ ...at(resumed, "results"), results: receipt.results }),
	);
	assert.equal(answer.text, unknown);
	assert.equal((await fresh.retryDelivery(answer.runId)).text, unknown);
	independent = proof(table);
	const reopened = createAssignment(options);
	assert.equal(await reopened.isCurrent(answer), false);
	assert.equal(await reopened.retryDelivery(answer.runId), undefined);
	const checked = await last(reopened.run(at(answer, "resume")));
	assert.equal(
		checked.text,
		"The train departure is 08:45. The request to submit the invoice CSV succeeded.",
	);
	assert.equal((await reopened.retryDelivery(start.runId)).text, checked.text);
	independent = proof(table, { version: "1" });
	assert.equal(await reopened.isCurrent(checked), false);
	assert.equal(await reopened.retryDelivery(start.runId), undefined);
	const suspended = await last(reopened.run(at(checked, "suspend")));
	assert.equal(suspended.kind, "suspended");
	const changed = await last(
		createAssignment(options).run(at(suspended, "resume")),
	);
	assert.equal(changed.text, unknown);
	assert.equal(writes.length, 1);
	assert.deepEqual(requests, ["request submission", "answer after submission"]);
}
for (const after of [false, true]) await interrupted(after);
async function upgrade() {
	const store = memory();
	let calls = 0;
	const options = {
		assignmentId: "legacy",
		store,
		verifyResult: () => true,
		applies: () => false,
		async *model() {
			calls++;
			yield { kind: "candidate", text: finished };
		},
	};
	const earlier = await last(createAssignment(options).run(start));
	assert.equal(earlier.text, finished);
	assert.equal(store.load().current.deliveries, undefined);
	const current = createAssignment({
		...options,
		answers: {
			subjects: () => [departure, table],
			claims: (text) => claims(text),
			inspectDelivery: () => proof(table, { version: "1" }),
		},
	});
	assert.equal(await current.isCurrent(earlier), false);
	assert.equal(await current.retryDelivery(earlier.runId), undefined);
	const reviewed = await last(current.run(at(earlier, "resume")));
	assert.equal(reviewed.text, unknown);
	assert.equal(calls, 1);
}
await upgrade();
async function correction() {
	const store = memory();
	const waiting = Promise.withResolvers();
	const delay = Promise.withResolvers();
	let aborted;
	const worker = createAssignment({
		assignmentId: "revision",
		store,
		applies: () => false,
		verifyResult: () => true,
		async *model() {
			yield { kind: "candidate", text: finished };
		},
		answers: {
			subjects: (turn) => [
				departure,
				{ ...table, version: turn.runId === start.runId ? "2" : "3" },
			],
			claims: (text) => claims(text),
			async inspectDelivery(_target, turn, signal) {
				if (turn.runId === start.runId) {
					waiting.resolve();
					await delay.promise;
					aborted = signal.aborted;
				}
				return proof(table);
			},
		},
	});
	const older = last(worker.run(start));
	await waiting.promise;
	const updated = await last(
		worker.run({
			...at(store.load().current, "correct"),
			nextRunId: "revision-three",
			input: "Submit version three instead.",
		}),
	);
	assert.equal(updated.text, unknown);
	delay.resolve();
	assert.equal((await older).kind, "superseded");
	assert.equal(aborted, true);
	assert.equal((await worker.retryDelivery(start.runId)).kind, "superseded");
}
await correction();
assert.equal(
	ledger.filter((row) => row.answer === finished && row.calls.length === 1)
		.length,
	2,
);
assert.equal(
	ledger.filter((row) => row.answer === finished && row.calls.length === 2)
		.length,
	1,
);
assert.equal(
	ledger.filter((row) => row.answer === unknown && row.calls.length === 2)
		.length,
	1,
);
console.log(
	"Verified deliverables, corrections and late proof without repeating a write.",
);
async function csvFlow(scenario) {
	const root = mkdtempSync(join(tmpdir(), "theseus delivery "));
	const folder = join(root, "finance");
	mkdirSync(folder);
	const delivered = join(root, table.destination);
	const actions = [];
	const checkpoints = [];
	const answer = "Submitted the CSV and sent its attachment.";
	let receipt;
	function publish(total) {
		writeFileSync(
			delivered,
			["invoice,total", "a,50", `b,${total}`].join("\n"),
		);
		receipt = {
			destination: "finance/invoices.csv",
			version: "2",
			authorized: true,
		};
	}
	const store = memory();
	const tool = {
		name: "correctTotal",
		description: "Correct the export from the original invoices",
		schema: { type: "object" },
	};
	const writes = [];
	const handler = {
		tool,
		authorize: (_, signal) => (scenario === "repair file" ? signal : false),
		execute(request) {
			assert.equal(writes.length, 0);
			publish(45);
			const result = {
				...request,
				outcome: {
					kind: "effect",
					receipt: {
						version: receipt.version,
						destination: receipt.destination,
					},
				},
			};
			writes.push(result);
			return result;
		},
	};
	const options = {
		assignmentId: "submit",
		store,
		recovery: {
			journal: memory(),
			handlers: () => [handler],
			read: () => writes[0],
		},
		verifyResult(value) {
			assert.deepEqual(value, writes[0]);
			return true;
		},
		applies: () => false,
		async *model(turn) {
			if (scenario === "repair file" && !turn.results.length) {
				assert.match(turn.input, /85 instead of 95/);
				actions.push("request correction of the wrong invoice total");
				yield {
					kind: "calls",
					calls: [{ id: "repair", name: tool.name, arguments: {} }],
				};
				return;
			}
			actions.push("prepare final answer");
			yield {
				kind: "candidate",
				text: scenario === "repair wording" ? "Saved the draft." : answer,
			};
		},
		answers: {
			subjects: () => [table, attachment],
			claims: (text) =>
				text === answer
					? [table, attachment].map((target) => ({
							kind: "completed",
							label: target.label,
						}))
					: undefined,
			inspectDelivery(target) {
				if (target.label === attachment.label) return proof(attachment);
				const [header, ...rows] = readFileSync(delivered, "utf8").split("\n");
				const total = rows.reduce(
					(sum, row) => sum + Number(row.split(",")[1]),
					0,
				);
				checkpoints.push({ total, operationCount: actions.length });
				return {
					...receipt,
					kind: "delivered",
					contents: { columns: header.split(","), rows: rows.length, total },
				};
			},
			correct({ evidence }) {
				actions.push("revise claim from host checks");
				return evidence.every((c) => c.kind === "completed")
					? answer
					: undefined;
			},
		},
	};
	try {
		const repair = scenario === "repair file";
		publish(scenario === "rescue" || repair ? 35 : 45);
		const worker = createAssignment(options);
		let initial = await last(
			worker.run({
				...start,
				tools: repair ? [tool] : [],
				input: repair
					? "The invoice export shows 85 instead of 95. Correct it and verify the submission."
					: "Verify the submitted invoices and their attachment.",
			}),
		);
		if (repair) {
			assert.equal(initial.kind, "calls");
			assert.equal(options.answers.inspectDelivery(table).contents.total, 85);
			const report = await worker.dispatcher.dispatch(initial);
			assert.equal(report.status, "complete");
			assert.equal(options.answers.inspectDelivery(table).contents.total, 95);
			initial = await last(
				worker.run({ ...at(initial, "results"), results: report.results }),
			);
		}
		assert.equal(writes.length, repair ? 1 : 0);
		if (scenario === "rescue") {
			assert.equal(
				initial.text,
				"The request to submit the invoice CSV failed. The request to send the attachment succeeded.",
			);
			actions.push("user corrects exported totals");
			publish(45);
			const revised = await last(
				createAssignment(options).run(at(initial, "resume")),
			);
			assert.equal(
				revised.text,
				"The request to submit the invoice CSV succeeded. The request to send the attachment succeeded.",
			);
		} else assert.equal(initial.text, answer);
		const sufficient = checkpoints.find((check) => check.total === 95);
		const extra = actions.slice(sufficient.operationCount);
		assert.deepEqual(
			extra,
			scenario === "repair wording"
				? ["revise claim from host checks"]
				: repair
					? ["prepare final answer"]
					: [],
		);
		return {
			scenario,
			requests: actions.filter((a) => !a.startsWith("user")).length,
			afterEvidence: extra,
		};
	} finally {
		unlinkSync(delivered);
		rmdirSync(folder);
		rmdirSync(root);
	}
}
for (const scenario of [
	"first pass",
	"repair file",
	"repair wording",
	"rescue",
])
	console.log(await csvFlow(scenario));
async function versionReceipt(engine, mode) {
	const store = memory();
	const tool = {
		name: "read",
		description: "Read the requested detail",
		schema: { type: "object" },
	};
	const calls = [];
	let models = 0;
	let version = "1";
	let current = true;
	const options = {
		engine,
		assignmentId: "export",
		store,
		applies: () => mode !== "unrelated",
		verifyResult(result) {
			return (
				(current || result.runId !== start.runId) &&
				calls.some(
					(item) =>
						item.runId === result.runId &&
						item.outcome.value.price === result.outcome.value.price,
				)
			);
		},
		async *model(turn) {
			models++;
			if (
				!turn.results.length &&
				(turn.runId === start.runId ||
					mode === "collision" ||
					mode === "explicit")
			) {
				yield {
					kind: "calls",
					calls: [{ name: "read", id: "detail", arguments: {} }],
				};
				return;
			}
			yield { kind: "candidate", text: "Submitted. The price is $1." };
		},
		answers: {
			subjects(turn) {
				return [
					{
						kind: "fact",
						label: "The price",
						sources: [
							{
								callId: "detail",
								path: ["price"],
								...(mode === "explicit" ? { runId: start.runId } : {}),
							},
						],
					},
					{ ...table, version: turn.runId === start.runId ? "1" : "2" },
				];
			},
			claims: () => undefined,
			inspectDelivery: () => proof(table, { version }),
		},
	};
	async function answer(command) {
		const worker = createAssignment(options);
		const item = await last(worker.run(command));
		if (item.kind !== "calls") return item;
		const result = {
			runId: item.runId,
			call: item.calls[0],
			outcome: {
				kind: "value",
				value: { price: item.runId === start.runId ? "$1" : "$2" },
			},
		};
		calls.push(result);
		return last(worker.run({ ...at(item, "results"), results: [result] }));
	}
	const prior = await answer({
		...start,
		tools: [tool],
		input: "Submit version one and check the price.",
	});
	assert.equal(
		prior.text,
		"The price is $1. The request to submit the invoice CSV succeeded.",
	);
	if (mode === "expired") current = false;
	const revised = await answer({
		...at(prior, "correct"),
		nextRunId: "two",
		input: "Submit version two and keep the original price.",
	});
	const price =
		mode === "retained" || mode === "explicit"
			? "The price is $1."
			: "I can’t determine the price.";
	assert.equal(
		revised.text,
		price + " I can’t confirm the request to submit the invoice CSV.",
	);
	const before = models;
	version = "2";
	const reopened = createAssignment(options);
	assert.equal(await reopened.retryDelivery("two"), undefined);
	const review = await last(reopened.run(at(revised, "resume")));
	assert.equal(
		review.text,
		price + " The request to submit the invoice CSV succeeded.",
	);
	assert.equal((await reopened.retryDelivery("two")).text, review.text);
	assert.equal(models, before);
	assert.equal(calls.filter((r) => r.runId === start.runId).length, 1);
}
for (const engine of [
	undefined,
	createEngine({ contextTokens: 8192, outputTokens: 512 }),
]) {
	for (const mode of [
		"retained",
		"expired",
		"unrelated",
		"collision",
		"explicit",
	])
		await versionReceipt(engine, mode);
}
