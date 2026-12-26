import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { protocolVersion as version } from "@acuo/theseus";
import { createEngine, modelMessages } from "@acuo/theseus/engine";
import { createFileReader, selectTools } from "@acuo/theseus/selection";
import { openSession } from "@acuo/theseus/sessions";

const connection = { provider: "local", model: "scripted" };
const budget = { contextTokens: 16384, outputTokens: 512 };
const marker = "Bluebird";
const tool = (name) => ({
	name,
	description: name,
	schema: { type: "object" },
});
const source = {
	id: "route",
	name: "read_file",
	arguments: { path: "route.txt", select: { kind: "range", from: 1 } },
};
const collect = { id: "report", name: "collect", arguments: {} };
const last = async (events) => (await Array.fromAsync(events)).at(-1);
const start = (worker, runId, tools = worker.dispatcher.discover()) =>
	last(
		worker.run({
			kind: "start",
			version,
			runId,
			input: runId,
			instructions: "",
			tools,
		}),
	);

async function complete(worker, event) {
	assert.equal(event.kind, "calls");
	const report = await worker.dispatcher.dispatch(event);
	assert.equal(report.status, "complete");
	return last(
		worker.run({ ...event, kind: "results", results: report.results }),
	);
}

async function independentReads(reader, peer, reference) {
	for (const allowed of [false, true]) {
		const policy = reader(allowed);
		const worker = peer.worker({
			assignmentId: allowed ? "granted" : "denied",
			applies: () => false,
			verifyResult: policy.verifyResult,
			recovery: policy,
			async *model(turn) {
				assert.ok(!JSON.stringify(turn.history).includes(marker));
				if (turn.results.length)
					yield { kind: "candidate", text: turn.results[0].outcome.kind };
				else
					yield {
						kind: "calls",
						calls: [{ ...source, arguments: reference }],
					};
			},
		});
		const reply = await complete(
			worker,
			await start(worker, allowed ? "again" : "first"),
		);
		assert.equal(reply.text, allowed ? "value" : "denied");
	}
}

async function exercise(base, change, placement) {
	const project = join(base, "project");
	const directory = join(base, "records");
	mkdirSync(project);
	const path = join(project, "route.txt");
	writeFileSync(path, marker);
	writeFileSync(join(project, "tickets.txt"), `${marker}\nLocal\n`);
	const parent = openSession({ directory });
	let session = openSession({ directory });
	const peer = openSession({ directory });
	if (placement) {
		session.preferences.set("saved", "style", "Use one line.");
		session.preferences.set("memory", "print", "Keep a print copy.");
	}
	const access = new AbortController();
	const delegation = { sessionId: parent.id, runId: "parent", call: collect };
	let allowed = true;
	let shown = true;
	let replay = true;
	let written;
	let worker;
	let reply;
	let shared;
	const views = [];
	const note = change === "receipt";
	const handler = {
		tool: tool("append"),
		authorize: (_, signal) => signal,
		execute(request) {
			assert.equal(written, undefined);
			written = {
				...request,
				outcome: { kind: "effect", receipt: { line: 1 } },
			};
			return written;
		},
	};
	function open(assignmentId, target) {
		const reader = createFileReader({
			project,
			directory,
			worker: session.id,
			access: (file) => (!allowed && file === path ? "denied" : "allowed"),
		});
		const options = {
			assignmentId,
			parent: target,
			connection,
			checklist: placement && {
				placement,
				steps: () => [
					{
						id: "check",
						description:
							assignmentId === "origin"
								? "Get the route"
								: note
									? "Save a note"
									: "Count tickets",
						expected: note && assignmentId !== "origin" ? "effect" : "value",
						operation:
							assignmentId === "origin"
								? { name: source.name, arguments: source.arguments }
								: note
									? { name: "append", arguments: { name: marker } }
									: {
											name: "read_file",
											arguments: {
												path: "tickets.txt",
												select: { kind: "count", contains: marker },
											},
										},
					},
				],
				claims: (text) => (text === "Check the route." ? [] : ["check"]),
			},
			engine: createEngine({
				...budget,
				async context({ tools }, signal) {
					const history = await session.requestHistory(
						{
							tools,
							connection,
							verifyResult: (record, tool) =>
								replay && shown && reader.canReplay(record, tool),
						},
						signal,
					);
					return {
						history,
						...session.preferences.context({
							reminders: [{ memory: "print" }],
						}),
					};
				},
			}),
			applies: () => true,
			recovery: {
				...reader,
				handlers: () => [...reader.handlers(), handler],
				mayShowResult: (tool) =>
					tool.name === "append" || (shown && reader.mayShowResult(tool)),
				read: (request, signal) =>
					request.call.name === "append"
						? written
						: reader.read(request, signal),
				lookup: (request) =>
					request.call.name === "append" ? written : undefined,
			},
			verifyResult: (result, history) =>
				result.call.name === "append"
					? isDeepStrictEqual(written, result)
					: reader.verifyResult(result, history),
			async *model(turn, _, context) {
				assert.equal(turn.history, context.history);
				if (placement) {
					const sent = modelMessages(turn, context).map((item) => item.content);
					assert.ok(sent.some((line) => line.startsWith("Current checklist")));
					const first = turn.runId === "route" && !turn.results.length;
					assert.equal(
						sent.some((line) => line.includes("Keep a print copy.")),
						first,
					);
					assert.equal(
						sent.some((line) => line.includes("Use one line.")),
						first,
					);
					assert.equal(
						sent.some((line) => line.includes("Use short answers.")),
						!first,
					);
					const completed = turn.results.length + turn.evidence.length > 0;
					assert.equal(
						turn.checklist[0].status,
						completed ? "completed" : "open",
					);
					const messages =
						placement === "recorded"
							? context.messages.map((item) => item.content)
							: context.temporary;
					assert.ok(
						messages.some((line) => line.startsWith("Current checklist")),
					);
					assert.equal(
						messages.includes('Confirmed checklist step "check"'),
						completed,
					);
				}
				views.push({ turn, messages: modelMessages(turn, context) });
				if (turn.runId === "route") {
					if (!turn.results.length)
						yield {
							kind: "calls",
							calls: [source],
							...(placement && {
								text: "Checking. Use one line. Keep a print copy.",
							}),
						};
					else yield { kind: "candidate", text: marker };
					return;
				}
				const prior = turn.history.find((item) => item.callId === "route");
				if (!prior) {
					yield {
						kind: "candidate",
						text: written ? "Note saved." : "Check the route.",
					};
					return;
				}
				const name = JSON.parse(prior.content).content;
				assert.equal(name, marker);
				if (turn.results.length || turn.evidence.length)
					yield { kind: "candidate", text: note ? "Saved." : "One ticket." };
				else
					yield {
						kind: "calls",
						calls: [
							note
								? { id: "note", name: "append", arguments: { name } }
								: {
										id: "total",
										name: "read_file",
										arguments: {
											path: "tickets.txt",
											select: { kind: "count", contains: name },
										},
									},
						],
					};
			},
		};
		if (!placement) return session.worker(options);
		return session.worker(
			selectTools(options, () => ({
				kind: "reads",
				reads: reader.handlers().map(({ tool }) => tool),
				current: (_, signal) => signal,
				answer: () => (assignmentId === "origin" ? marker : "One ticket."),
			})),
		);
	}
	function reopen() {
		const { id } = session;
		session.close();
		session = openSession({ directory, id });
	}
	const host = parent.worker({
		assignmentId: "collect",
		applies: () => true,
		async verifyResult(result) {
			return (
				!access.signal.aborted &&
				isDeepStrictEqual(result, shared) &&
				worker.isCurrent(reply)
			);
		},
		async *model(turn) {
			assert.ok(!JSON.stringify(turn).includes(marker));
			if (!turn.results.length) yield { kind: "calls", calls: [collect] };
			else yield { kind: "candidate", text: "Confirmed." };
		},
	});
	try {
		const waiting = await start(host, "parent", [tool("collect")]);
		const origin = open("origin");
		const pending = await start(origin, "route");
		if (placement) {
			session.preferences.set("conversation", "style", "Use short answers.");
			peer.preferences.set("memory", "print", null);
		}
		const checked = await complete(origin, pending);
		assert.equal(checked.text, marker);
		const [original] = session.requests.load("origin").current.results;
		const other = (allowed) =>
			createFileReader({
				project,
				directory,
				worker: peer.id,
				access: (target) => (!allowed && target ? "denied" : "allowed"),
			});
		assert.equal(await other(true).verifyResult(original), false);
		reopen();
		assert.equal((await last(open("origin").resume())).text, checked.text);
		worker = open("inspect", delegation);
		const event = await start(worker, "inspect");
		assert.equal(event.kind, "calls");
		const request = { runId: event.runId, call: event.calls[0] };
		reply = await complete(worker, event);
		assert.equal(reply.text, note ? "Saved." : "One ticket.");
		reopen();
		worker = open("inspect");
		reply = await last(worker.resume());
		assert.equal(reply.kind, "saved");
		const grant = ({ result }) => ({
			access: access.signal,
			outcome: note
				? result.outcome
				: { kind: "value", value: result.outcome.value.source },
		});
		const share = (authorize) =>
			worker.handoff(parent, reply, request, authorize);
		shared = await share(grant);
		assert.ok(shared);
		assert.ok(!JSON.stringify(shared).includes(marker));
		const accept = () =>
			last(host.run({ ...waiting, kind: "results", results: [shared] }));
		if (change === "parent" || change === "later") {
			const answer = await accept();
			assert.equal(await host.isCurrent(answer), true);
			if (change === "later") replay = false;
			else access.abort();
			assert.equal(await host.isCurrent(answer), false);
			assert.equal(await host.retryDelivery("parent"), undefined);
			assert.equal(await worker.isCurrent(reply), change === "parent");
			assert.equal(await share(grant), undefined);
			const renewed = await last(host.resume());
			assert.equal(renewed.kind, "calls");
			assert.notEqual(renewed.calls[0].id, collect.id);
			assert.equal(
				(await last(host.run({ ...renewed, kind: "cancel" }))).kind,
				"cancelled",
			);
			if (change === "parent") {
				await independentReads(other, peer, shared.outcome.value);
				let seen = false;
				const wrong = peer.worker({
					assignmentId: "wrong",
					engine: createEngine({
						...budget,
						async context({ tools }, signal) {
							return {
								history: await session.requestHistory(
									{ tools, connection, verifyResult: () => true },
									signal,
								),
							};
						},
					}),
					applies: () => false,
					verifyResult: () => false,
					async *model() {
						seen = true;
						yield { kind: "candidate", text: "Ready." };
					},
				});
				await assert.rejects(start(wrong, "wrong", []), /Model turn failed/);
				assert.equal(seen, false);
			}
			return;
		}
		if (change === "receipt") {
			reply = await last(
				worker.run({
					...reply,
					kind: "correct",
					nextRunId: "revised",
					input: "Was it saved?",
				}),
			);
			assert.equal(reply.text, "Saved.");
		}
		if (change === "edit") writeFileSync(path, "Local");
		if (change === "denied") allowed = false;
		if (change === "hidden") shown = false;
		if (change === "withdraw" || note) replay = false;
		if (change === "during") {
			assert.equal(
				await share((selection) => {
					writeFileSync(path, "Local");
					return grant(selection);
				}),
				undefined,
			);
		}
		assert.equal(await worker.isCurrent(reply), false);
		if (change === "edit" || change === "denied" || change === "hidden") {
			assert.equal(await open("origin").isCurrent(checked), false);
			assert.equal(await open("origin").retryDelivery("route"), undefined);
		}
		assert.equal(await worker.retryDelivery(reply.runId), undefined);
		assert.equal(await share(assert.fail), undefined);
		await assert.rejects(accept(), /verify/);
		const stale = reply;
		reply = await last(worker.resume());
		assert.equal(reply.text, note ? "Note saved." : "Check the route.");
		assert.ok(!JSON.stringify(views.at(-1)).includes(marker));
		assert.equal(
			await worker.handoff(parent, stale, request, assert.fail),
			undefined,
		);
		if (note) {
			assert.deepEqual(views.at(-1).turn.evidence[0].call.arguments, {});
			const receipt = await share((selection) => {
				assert.deepEqual(selection.result.call.arguments, {});
				return grant(selection);
			});
			assert.deepEqual(receipt, shared);
			assert.equal((await accept()).text, "Confirmed.");
		} else assert.equal(await share(assert.fail), undefined);
	} finally {
		parent.close();
		session.close();
		peer.close();
	}
}

async function check(change, placement) {
	const directory = realpathSync.native(
		mkdtempSync(join(tmpdir(), "workers ")),
	);
	try {
		await exercise(directory, change, placement);
	} finally {
		rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
	}
}

async function correctedInput() {
	const directory = mkdtempSync(join(tmpdir(), "correction "));
	let session = openSession({ directory });
	const { id } = session;
	const previous = "Use commas.";
	const input = `${previous} Check the date.`;
	const correction = "Include the city. Use commas.";
	const open = () =>
		session.worker({
			assignmentId: "parcel",
			engine: createEngine({
				...budget,
				context: () => session.preferences.context(),
			}),
			applies: () => false,
			verifyResult: () => true,
			async *model(turn, _, context) {
				if (turn.runId === "first") {
					yield { kind: "calls", calls: [collect] };
					return;
				}
				assert.equal(turn.input.split(previous).length, 2);
				assert.ok(turn.input.endsWith(correction));
				assert.ok(
					context.messages.some((message) => message.content === turn.input),
				);
				assert.deepEqual(context.preferences.conversation, ["Use pipes."]);
				yield { kind: "candidate", text: "Oslo, May 13." };
			},
		});
	try {
		session.preferences.set("conversation", "format", previous);
		const pending = await last(
			open().run({
				kind: "start",
				version,
				runId: "first",
				input,
				instructions: "",
				tools: [tool("collect")],
			}),
		);
		assert.equal(pending.kind, "calls");
		session.preferences.set("conversation", "format", "Use pipes.");
		session.close();
		session = openSession({ directory, id });
		const result = await last(
			open().run({
				...pending,
				kind: "correct",
				nextRunId: "next",
				input: correction,
			}),
		);
		assert.equal(result.text, "Oslo, May 13.");
		assert.ok(session.history()[0].content.startsWith(input));
		const replay = session.modelHistory()[0].content;
		assert.ok(replay.endsWith(correction));
		assert.equal(replay.split(previous).length, 2);
	} finally {
		session.close();
		rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
	}
}

await correctedInput();
for (const change of [
	"parent",
	"later",
	"edit",
	"denied",
	"hidden",
	"withdraw",
	"during",
	"receipt",
])
	await check(change);
for (const placement of ["recorded", "temporary"])
	for (const change of ["edit", "hidden", "withdraw", "denied", "receipt"])
		await check(change, placement);
