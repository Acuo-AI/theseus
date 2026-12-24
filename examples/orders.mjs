import { isDeepStrictEqual } from "node:util";
import { createHarness } from "@acuo/theseus";
import { runHost } from "@acuo/theseus/host";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";

function records() {
	const saved = new Map();
	const key = (id, offset) => JSON.stringify([id, offset]);
	return {
		load: (id, offset) => structuredClone(saved.get(key(id, offset))),
		commit(next, previous) {
			const id = key(next.runId, next.offset);
			if ((saved.get(id)?.revision ?? 0) !== previous) return false;
			saved.set(id, structuredClone(next));
			return true;
		},
	};
}

function orderService() {
	const ledger = new Map();
	const key = ({ runId, call }) => JSON.stringify([runId, call.id]);
	const read = (request) => structuredClone(ledger.get(key(request)));
	function record(request, outcome) {
		const result = { ...request, outcome };
		ledger.set(key(request), structuredClone(result));
		return result;
	}
	const orders = {
		store: records(),
		journal: records(),
		grant: new AbortController(),
		attempts: 0,
		changes: 0,
		read,
		deny(request) {
			if (!ledger.has(key(request)))
				record(request, { kind: "denied", reason: "Permission denied" });
			return false;
		},
		execute(request, signal) {
			signal.throwIfAborted();
			if (request.call.name === "shippingDate")
				return record(request, { kind: "value", value: "May 12" });
			if (orders.grant.signal.aborted) return;
			orders.attempts++;
			const receipt = {
				order: request.call.arguments.order,
				hold: ++orders.changes,
			};
			return record(request, { kind: "effect", receipt });
		},
	};
	return orders;
}

const holdRequested = (input) =>
	/^(?:hold order 218|put order 218 on hold)[.!]?$/i.test(input.trim());

async function* scripted({ input, results }) {
	if (!results.length) {
		const hold = holdRequested(input);
		if (!hold && !/^when does order 218 ship\??$/i.test(input.trim())) {
			yield {
				kind: "candidate",
				text: "I can check the ship date or hold order 218.",
			};
			return;
		}
		yield { kind: "progress", text: "Checking order 218." };
		yield {
			kind: "calls",
			calls: [
				{
					id: "order",
					name: hold ? "hold" : "shippingDate",
					arguments: { order: 218 },
				},
			],
		};
		return;
	}
	const [{ outcome }] = results;
	const text =
		outcome.kind === "value"
			? `Order 218 ships on ${outcome.value}.`
			: outcome.kind === "effect"
				? "Order 218 is on hold."
				: "I couldn't put order 218 on hold.";
	yield { kind: "candidate", text };
}

export function createHost({
	approve,
	orders = orderService(),
	model = scripted,
	engine,
}) {
	const { store, journal, read } = orders;
	const lifetime = new AbortController();
	const verifyResult = (result) => isDeepStrictEqual(read(result), result);
	const schema = {
		type: "object",
		properties: { order: { type: "integer", const: 218 } },
		required: ["order"],
		additionalProperties: false,
	};
	const handlers = [
		{
			tool: {
				name: "shippingDate",
				description: "Check the order's ship date.",
				schema,
			},
			authorize: (_, signal) => signal,
			execute: (request, { signal }) => orders.execute(request, signal),
		},
		{
			tool: { name: "hold", description: "Put the order on hold.", schema },
			async authorize(request, signal) {
				const grant = orders.grant.signal;
				if (grant.aborted) return orders.deny(request);
				const decision = await approve(request, signal);
				if (grant.aborted || decision === false) return orders.deny(request);
				if (decision !== true) return;
				grant.addEventListener("abort", () => orders.deny(request), {
					once: true,
					signal: lifetime.signal,
				});
				return grant;
			},
			execute: (request, { signal }) => orders.execute(request, signal),
		},
	];
	const harness = createHarness({ store, model, engine, verifyResult });
	const dispatcher = createRecoverableDispatcher({
		store,
		journal,
		handlers: () => handlers,
		verifyResult,
		read,
	});
	return {
		expectedEffects: (input) =>
			holdRequested(input) ? [{ name: "hold", arguments: { order: 218 } }] : [],
		harness,
		dispatcher,
		orders,
		store,
		journal,
		engine,
		close: () => lifetime.abort(),
	};
}

if (import.meta.main) {
	const host = createHost({ approve: () => false });
	const result = await runHost(host, {
		kind: "start",
		runId: "shipping",
		input: "When does order 218 ship?",
	});
	if (result.kind !== "candidate") throw new Error("Check the order request.");
	console.log(result.text);
}
