import { appendFileSync, existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { createHarness } from "@acuo/theseus";
import { assignmentFactory } from "@acuo/theseus/host";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";
import { load, save } from "./recovery-host.mjs";

function records() {
	const key = (id, offset) => `${id}.${offset ?? "run"}.json`;
	return {
		load: (id, offset) => load(key(id, offset)),
		commit(next, previous) {
			const file = key(next.runId, next.offset);
			if ((load(file)?.revision ?? 0) !== previous) return false;
			save(file, next);
			return true;
		},
	};
}

export function createHost({ approve }) {
	const store = records();
	const journal = records();
	const key = (request) => `${request.runId}.${request.call.id}.receipt`;
	const read = (request) => load(key(request));
	const verifyResult = (result) => isDeepStrictEqual(read(result), result);
	const append = {
		tool: {
			name: "privateAppend",
			description: "Add this line?",
			schema: {
				type: "object",
				properties: { name: { type: "string", title: "Line" } },
				required: ["name"],
				additionalProperties: false,
			},
		},
		async authorize(request, signal) {
			const decision = await approve(request, signal);
			if (signal.aborted || decision === undefined) return;
			if (!decision || existsSync("revoked")) {
				save(key(request), {
					...request,
					outcome: { kind: "denied", reason: "Permission denied" },
				});
				return false;
			}
			return signal;
		},
		execute(request, { signal }) {
			signal.throwIfAborted();
			appendFileSync("ledger", `${request.call.arguments.name}\n`);
			const result = {
				...request,
				outcome: { kind: "effect", receipt: { token: "privateReceipt" } },
			};
			save(key(request), result);
			return result;
		},
	};
	async function* model({ input, results }, signal) {
		if (input.startsWith("Add Iris")) {
			const name = input.includes("Moss") ? "Moss" : "Iris";
			if (!results.length)
				yield {
					kind: "calls",
					calls: [{ id: "add", name: append.tool.name, arguments: { name } }],
				};
			else yield { kind: "candidate", text: `Added ${name}.` };
			return;
		}
		if (input === "Family guide") {
			yield { kind: "candidate", text: "Take the lakeside trail." };
			return;
		}
		const revised = input.includes("experienced");
		if (!revised || existsSync("pause")) {
			yield {
				kind: "progress",
				text: revised ? "Revising the guide." : "Reading the map.",
			};
			if (!signal.aborted)
				await new Promise((resolve) =>
					signal.addEventListener("abort", resolve, { once: true }),
				);
			yield { kind: "candidate", text: "Obsolete draft." };
			return;
		}
		if (!input.includes("200-word hiking guide"))
			throw new Error("The original request was lost.");
		yield { kind: "candidate", text: "Follow the seven-mile ridge trail." };
	}
	const recovery = { journal, read, handlers: () => [append] };
	return {
		store,
		journal,
		harness: createHarness({ store, model, verifyResult }),
		dispatcher: createRecoverableDispatcher({
			store,
			verifyResult,
			...recovery,
		}),
		assignment: assignmentFactory({ store, model, verifyResult, recovery }),
		close() {
			if (existsSync("exit-before-display")) process.exit(47);
		},
	};
}
