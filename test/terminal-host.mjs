import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHarness } from "@acuo/theseus";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";

function records(file) {
	return {
		load(id, offset) {
			const value = existsSync(file) && JSON.parse(readFileSync(file, "utf8"));
			if (value.runId === id && value.offset === offset) return value;
		},
		commit(value, prior) {
			if ((this.load(value.runId, value.offset)?.revision ?? 0) !== prior)
				return false;
			writeFileSync(file, JSON.stringify(value));
			return true;
		},
	};
}

export function createHost({ approve, history, sessionId }) {
	const store = records(`${sessionId}.json`);
	const journal = records(`${sessionId}.journal`);
	const receipt = (call) =>
		call.arguments.order === 218
			? existsSync("delay")
				? "late-effect"
				: "receipt"
			: [sessionId, call.arguments.order, "effect"].join(".");
	const read = ({ runId, call }) => {
		const result = existsSync(receipt(call))
			? JSON.parse(readFileSync(receipt(call), "utf8"))
			: undefined;
		if (result?.runId === runId && result.call.id === call.id) return result;
	};
	const verifyResult = (result) =>
		result.outcome.kind === "denied" || !!read(result);
	const handler = {
		tool: {
			name: "privateToolName",
			description: existsSync("long")
				? [
						"Hold this order?",
						...Array.from({ length: 16 }, (_, i) => `Delivery note ${i + 1}`),
					].join("\n")
				: "Hold this order?",
			schema: {
				type: "object",
				definitions: {
					limited: { type: "string", writeOnly: true },
					reference: { type: "integer" },
				},
				properties: {
					order: { allOf: [{ $ref: "#/definitions/reference" }] },
					shippingMethod: { type: "string" },
					access_token: { type: "string" },
					apikey: { type: "string" },
					auth: { type: "string" },
					privateKey: { type: "string" },
					secret: { type: "number" },
					login: { type: "string", description: "The account credential" },
					metadata: { type: "object" },
					batch: { type: "array" },
					apiKey: { type: "string", title: "Authorization" },
					hidden: { $ref: "#/definitions/limited" },
					memo: { allOf: [{ type: "string", writeOnly: true }] },
				},
				required: ["order"],
				additionalProperties: false,
			},
		},
		async authorize(request, signal) {
			if (request.call.arguments.order === 219 && existsSync("preapproved"))
				return signal;
			const decision = await approve(request, signal);
			return decision ? signal : decision;
		},
		async execute(request, { signal }) {
			const result = {
				...request,
				outcome: { kind: "effect", receipt: { token: "privateReceipt" } },
			};
			writeFileSync(receipt(request.call), JSON.stringify(result), {
				flag: "wx",
			});
			if (existsSync("delay")) await wait(signal);
			return result;
		},
	};
	const ship = {
		...handler,
		tool: {
			...handler.tool,
			name: "privateDispatch",
			description: "Ship this order?",
		},
	};
	async function wait(signal) {
		if (!signal.aborted)
			await new Promise((resolve) =>
				signal.addEventListener("abort", resolve, { once: true }),
			);
	}
	async function* model({ input, results }, signal) {
		if (input === "notebook" || input === "pair" || input === "parcel") {
			if (!results.length) {
				yield {
					kind: "calls",
					calls: (input === "pair" ? [219, 220] : [218]).map((order) => ({
						id: `privateCallId${order}`,
						name:
							order === 219 && existsSync("ship")
								? ship.tool.name
								: handler.tool.name,
						arguments: {
							order,
							hidden: "privateGrant",
							memo: "privateMemo",
							apiKey: "privateCredential",
							access_token: "privateAuth",
							apikey: "privateKey",
							auth: "privateAccess",
							privateKey: "privateKey",
							login: "privateLogin",
							secret: 786501,
							metadata: { name: "privateNested" },
							batch: ["privateBatch"],
							...(input === "parcel" ? { shippingMethod: "Express" } : {}),
						},
					})),
				};
			} else
				yield {
					kind: "candidate",
					text:
						results[0].outcome.kind === "effect"
							? "Order held."
							: "Order declined.",
				};
			return;
		}
		if (input === "wait") {
			yield {
				kind: "progress",
				text: "Draft in flight.",
				reasoning: "privateThought",
			};
			await wait(signal);
			yield { kind: "candidate", text: "Obsolete reply." };
			return;
		}
		if (input === "broken") throw new Error("privateFailure");
		if (input === "follow") {
			yield {
				kind: "candidate",
				text: `First input was ${history[0]?.content ?? "absent"}`,
			};
			return;
		}
		yield { kind: "progress", text: "Reading." };
		yield {
			kind: "candidate",
			text: `Received ${JSON.stringify(input)}\x1b[33m`,
			reasoning: "privateThought",
		};
	}
	return {
		store,
		journal,
		harness: createHarness({ store, model, verifyResult }),
		dispatcher: createRecoverableDispatcher({
			store,
			journal,
			handlers: () => [handler, ship],
			read,
			verifyResult,
		}),
	};
}
