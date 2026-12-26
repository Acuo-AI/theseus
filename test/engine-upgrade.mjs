import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createHarness } from "@acuo/theseus";
import { runHost } from "@acuo/theseus/host";
import { listSessions, openSession } from "@acuo/theseus/sessions";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";
import { load } from "./recovery-host.mjs";
import { call, handler, input } from "./session-host.mjs";

const [stage, source = "dsh"] = process.argv.slice(2);
const saving = stage === "save";
const approving = stage === "approve";
const reopening = stage === "reopen";
const earlier =
	saving || reopening || stage === "rollback" || stage === "incompatible";
const createEngine = earlier
	? (await import("@acuo/theseus/dsh")).createDshEngine
	: (await import("@acuo/theseus/engine")).createEngine;
if (earlier && source === "theseus")
	assert.equal(
		createEngine,
		(await import("@acuo/theseus/engine")).createEngine,
	);
const budget = { contextTokens: 8192, outputTokens: 1024 };
const next = { ...call, id: "b", arguments: { text: "Moss" } };
const receipt = () => load("receipt.json");

async function exercise(directory) {
	const interrupted = directory === "interrupted";
	const scope = { directory, project: import.meta.dirname };
	const sessions = listSessions(scope);
	assert.equal(sessions.length, saving ? 0 : 1);
	const session = openSession({ ...scope, id: sessions[0]?.id });
	try {
		const { store, journal } = session;
		const engine = createEngine(budget);
		let denied;
		const append = {
			...handler,
			authorize(request, signal) {
				if (approving || (saving && interrupted)) return signal;
				if (stage === "finish" && interrupted) {
					assert.deepEqual(request.call, next);
					denied = request;
					return false;
				}
			},
			execute(request) {
				assert.ok(approving || (saving && interrupted));
				assert.deepEqual(request.call, call);
				const result = handler.execute(request);
				if (approving) return result;
				process.exit(23);
			},
		};
		const verifyResult = (result) =>
			isDeepStrictEqual(result, receipt()) ||
			(!!denied &&
				isDeepStrictEqual(result, {
					...denied,
					outcome: { kind: "denied", reason: "Permission denied" },
				}));
		const dispatcher = createRecoverableDispatcher({
			store,
			journal,
			verifyResult,
			handlers: () => [append],
			read: (request) => {
				const saved = receipt();
				if (
					saved?.runId === request.runId &&
					isDeepStrictEqual(saved.call, request.call)
				)
					return saved;
			},
		});
		const harness = createHarness({
			store,
			engine,
			verifyResult,
			async *model(turn, signal, context) {
				signal.throwIfAborted();
				assert.equal(context.contextTokens, budget.contextTokens);
				assert.equal(context.outputTokens, budget.outputTokens);
				if (context.purpose === "compaction") {
					yield { kind: "candidate", text: "Iris was saved." };
				} else if (saving) {
					yield { kind: "calls", calls: [call] };
				} else {
					assert.ok(approving || interrupted);
					assert.deepEqual(turn.results[0], receipt());
					if (stage === "resume") yield { kind: "calls", calls: [next] };
					else yield { kind: "candidate", text: "I added Iris." };
				}
			},
		});
		const host = { store, journal, engine, harness, dispatcher };
		const before = await session.current(host);
		if (reopening) {
			assert.equal(before.status, "answered");
			assert.equal(before.candidate, "I added Iris.");
			assert.deepEqual(before.results, [receipt()]);
			await assert.rejects(session.resume(host), /answered/);
			assert.deepEqual(await session.current(host), before);
			return;
		}
		if (!saving) {
			assert.equal(before.status, "waiting");
			const advanced =
				interrupted && (stage === "finish" || stage === "incompatible");
			assert.equal(before.checkpoint.engine, advanced ? "theseus" : source);
			assert.deepEqual(before.pending, [advanced ? next : call]);
			assert.deepEqual(before.results, advanced ? [receipt()] : []);
		}
		if (stage === "incompatible") {
			await assert.rejects(session.resume(host), /Invalid engine checkpoint/);
			assert.deepEqual(await session.current(host), before);
			return;
		}
		const command = saving
			? await session.start(interrupted ? "Add Iris and Moss" : input, host)
			: await session.resume(host);
		const result = await runHost(host, command);
		const state = await session.current(host);
		if ((!interrupted && !approving) || stage === "resume") {
			assert.equal(result.kind, "pending");
			assert.equal(result.report.status, "needs_approval");
			assert.deepEqual(state.pending, [interrupted ? next : call]);
			assert.deepEqual(state.results, interrupted ? [receipt()] : []);
			if (interrupted) {
				assert.equal(state.checkpoint.engine, "theseus");
				assert.equal(state.checkpoint.sessionId, before.checkpoint.sessionId);
				const summary = await harness.compaction.summarize(
					[{ role: "user", content: state.input }],
					new AbortController().signal,
				);
				assert.equal(summary, "Iris was saved.");
				assert.deepEqual(await session.current(host), state);
			} else if (!saving) {
				assert.deepEqual(state.checkpoint, before.checkpoint);
				if (stage === "finish") {
					const { runId, revision } = state;
					const stopped = await runHost(host, {
						kind: "cancel",
						runId,
						revision,
					});
					assert.equal(stopped.kind, "cancelled");
					await assert.rejects(session.resume(host), /cancelled/);
				}
			}
			return;
		}
		assert.equal(result.kind, "candidate");
		assert.equal(result.text, "I added Iris.");
		assert.deepEqual(state.results[0], receipt());
		assert.deepEqual(
			state.results.map(({ outcome }) => outcome.kind),
			stage === "finish" ? ["effect", "denied"] : ["effect"],
		);
		await assert.rejects(session.resume(host), /answered/);
	} finally {
		session.close();
	}
}

if (stage !== "incompatible") await exercise("approval");
if (!approving && !reopening) await exercise("interrupted");
