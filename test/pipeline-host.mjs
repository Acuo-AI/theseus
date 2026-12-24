import { appendFileSync } from "node:fs";
import { createHost as orders } from "./orders.mjs";

const log = (event) =>
	appendFileSync(process.env.TEST_LEDGER, `${JSON.stringify(event)}\n`);
export function createHost(options) {
	const { context, modelName, approve } = options;
	const mode = process.env.TEST_ACCESS;
	log({ type: "open", context, modelName });
	const host = orders({
		...options,
		approve: (request, signal) =>
			process.env.TEST_MIX && request.call.id === "hidden-id"
				? false
				: mode === "allowed"
					? true
					: mode === "denied"
						? false
						: approve(request, signal),
		async *model({ input, results }, signal) {
			log({ type: "model", input });
			if (input === "fail") throw new Error("hidden-error");
			if (input === "echo") {
				yield { kind: "progress", text: "\x1b[33mReading\x1b[0m" };
				yield {
					kind: "candidate",
					text: `\x1b[32m${context}\x1b[0m`,
					reasoning: "hidden-reasoning",
				};
				return;
			}
			if (input === "interrupt") {
				const pending = setTimeout(() => {}, 30000);
				log({ type: "waiting" });
				if (process.platform === "win32") process.emit("SIGINT");
				if (!signal.aborted)
					await new Promise((r) =>
						signal.addEventListener("abort", r, { once: true }),
					);
				clearTimeout(pending);
				log({ type: "stopped" });
				yield { kind: "candidate", text: "late-answer" };
				return;
			}
			if (input === "hold" && !results.length && mode !== "invented") {
				yield {
					kind: "calls",
					calls: [
						"hidden-id",
						...(process.env.TEST_PAIR || process.env.TEST_MIX
							? ["hidden-second"]
							: []),
					].map((id) => ({ id, name: "hold", arguments: { order: 218 } })),
				};
				return;
			}
			yield {
				kind: "candidate",
				text: input === "hold" ? "Done." : input,
				reasoning: "hidden-reasoning",
			};
		},
	});
	host.modelName = modelName === "sample" ? modelName : undefined;
	host.expectedEffects = (input) =>
		input === "hold" ? [{ name: "hold", arguments: { order: 218 } }] : [];
	const execute = host.orders.execute;
	host.orders.execute = (request, signal) => {
		const result = execute(request, signal);
		log({ type: "effect" });
		if (process.env.TEST_PAIR && request.call.id === "hidden-second")
			return { ...result, call: { ...request.call, id: "hidden-wrong" } };
		if (mode === "allowed" && process.env.TEST_LOST) return;
		if (mode === "allowed" && process.env.TEST_LATE) process.emit("SIGINT");
		return result;
	};
	const commit = host.store.commit;
	host.store.commit = (next, previous) => {
		if (
			process.env.TEST_STORE &&
			(next.status === "cancelled" ||
				(next.status === "running" && next.revision > 1))
		) {
			const journal = host.journal.load(next.runId, 0);
			log({ type: "stored", kind: journal?.entries[0]?.kind });
			throw new Error("hidden-commit");
		}
		return commit(next, previous);
	};
	const close = host.close;
	host.close = () => {
		log({
			type: "close",
			attempts: host.orders.attempts,
			changes: host.orders.changes,
		});
		close();
		if (process.env.TEST_CLOSE) throw new Error("hidden-close");
	};
	return host;
}
