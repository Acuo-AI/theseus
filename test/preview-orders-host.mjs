import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHost as orders } from "./orders.mjs";

const record = (entry) =>
	appendFileSync("service.jsonl", `${JSON.stringify(entry)}\n`);

if (import.meta.main) {
	const { sessionId, request } = JSON.parse(readFileSync(0, "utf8"));
	assert.deepEqual(request.call.arguments, { order: 218 });
	assert.ok(["shippingDate", "hold"].includes(request.call.name));
	const service = orders({ sessionId, approve: () => false });
	try {
		record({ attempted: request });
		const result = service.orders.execute(request, service.orders.grant.signal);
		assert.deepEqual(service.orders.read(request), result);
		record({ completed: result, changes: service.orders.changes });
		process.stdout.write(JSON.stringify(result));
	} finally {
		service.close();
	}
}

export function connect(host, sessionId) {
	const { scenario } = JSON.parse(readFileSync("scenario.json", "utf8"));
	const { journal, orders } = host;
	const { commit } = journal;
	journal.commit = (next, previous) => {
		const saved = commit(next, previous);
		if (saved && scenario === "revoke" && next.entries[0].kind === "started") {
			orders.grant.abort();
			record({ revoked: next.entries[0].call });
		}
		return saved;
	};
	orders.execute = async (request, signal) => {
		signal.throwIfAborted();
		orders.grant.signal.throwIfAborted();
		const result = JSON.parse(
			execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
				input: JSON.stringify({ sessionId, request }),
				encoding: "utf8",
				timeout: 15000,
			}),
		);
		if (scenario === "lost") return;
		if (scenario === "late" && !signal.aborted)
			await new Promise((resolve) =>
				signal.addEventListener("abort", resolve, { once: true }),
			);
		return result;
	};
	return host;
}

export function createHost(options) {
	const { script, scenario } = JSON.parse(
		readFileSync("scenario.json", "utf8"),
	);
	const holdAccess = () =>
		!script || scenario === "ask"
			? "ask"
			: scenario === "deny"
				? "denied"
				: "allowed";
	return connect(orders({ ...options, holdAccess }), options.sessionId);
}
