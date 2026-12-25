import { appendFileSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { assignmentFactory } from "@acuo/theseus/host";
import { createHarness } from "@acuo/theseus";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";
import { createHost as storage } from "./orders.mjs";

const teal = { color: "teal" };
const command = ["node", "mcp-cli-server.mjs", "success", "studio.log"];
function studio({ label, server, operation, endpoint }) {
	return (
		label === "art" &&
		server === "studio" &&
		operation === "stamp" &&
		isDeepStrictEqual(endpoint.command, command)
	);
}

export function createHost({ manageTools, mcpTools, sessionId }) {
	const { store, journal, close } = storage({ sessionId });
	const tools = mcpTools({
		access(target, request) {
			if (!request) return "ask";
			if (request.call.arguments.color === "black") return "denied";
			return studio(target) &&
				process.env.STUDIO_ALLOW_TEAL === "1" &&
				isDeepStrictEqual(request.call.arguments, teal)
				? "allowed"
				: "ask";
		},
		verify({ structuredContent }, request, target) {
			if (!studio(target) || !structuredContent) return;
			const rows = readFileSync("studio.log", "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			const call = rows.findLast((row) => row.method === "tools/call");
			const canvas = rows.findLast((row) => row.stamps);
			const reply = rows.findLast((row) => row.reply)?.reply;
			if (
				!call ||
				!canvas ||
				reply?.id !== call.id ||
				canvas.callId !== call.id ||
				call.params.name !== target.operation ||
				!isDeepStrictEqual(call.params.arguments, request.call.arguments) ||
				!isDeepStrictEqual(canvas.stamps, [structuredContent]) ||
				!isDeepStrictEqual(reply.result.structuredContent, structuredContent) ||
				structuredContent.color !== request.call.arguments.color ||
				typeof structuredContent.mark !== "string"
			)
				return;
			return { kind: "effect", receipt: { color: structuredContent.color } };
		},
	});
	if (process.env.STUDIO_LOSE_REPLY === "1") {
		for (const { handler } of tools) {
			const execute = handler.execute;
			handler.execute = async (...args) => {
				await execute(...args);
			};
		}
	}
	const policy = manageTools(() => tools);
	const model = async function* (turn) {
		appendFileSync("model.log", `${JSON.stringify(turn)}\n`);
		if (turn.results.length) {
			const { outcome } = turn.results[0];
			yield {
				kind: "candidate",
				text:
					outcome.kind === "effect"
						? `Stamped ${outcome.receipt.color}.`
						: "No stamp confirmed.",
			};
			return;
		}
		const current = turn.input.split("\n").at(-1);
		const label = current.includes("slow") ? "slow" : "art";
		const name = `mcp/${label}/stamp`;
		if (!turn.tools.some((tool) => tool.name === name)) {
			yield { kind: "candidate", text: "The stamp is unavailable." };
			return;
		}
		const args = current.includes("gold") ? { color: "gold" } : teal;
		yield { kind: "calls", calls: [{ id: "stamp", name, arguments: args }] };
	};
	return {
		store,
		journal,
		close,
		inventory: policy.inventory,
		assignment: assignmentFactory({
			store,
			model,
			verifyResult: policy.verifyResult,
			recovery: { journal, ...policy },
		}),
		harness: createHarness({ store, model, verifyResult: policy.verifyResult }),
		dispatcher: createRecoverableDispatcher({ store, journal, ...policy }),
	};
}
