import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { createHarness } from "@acuo/theseus";
import { assignmentFactory, runHost } from "@acuo/theseus/host";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";

function openOrders(sessionId) {
	const directory = join(homedir(), ".theseus", "orders");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const name = createHash("sha256").update(sessionId).digest("hex");
	const file = join(directory, `${name}.sqlite`);
	closeSync(openSync(file, "a", 0o600));
	const db = new DatabaseSync(file, { timeout: 5000 });
	try {
		db.exec(`
			PRAGMA synchronous = FULL;
			CREATE TABLE IF NOT EXISTS records (
				collection TEXT NOT NULL,
				entry TEXT NOT NULL,
				revision INTEGER NOT NULL,
				body TEXT NOT NULL,
				PRIMARY KEY (collection, entry)
			);
			CREATE TABLE IF NOT EXISTS receipts (
				entry TEXT PRIMARY KEY,
				result TEXT NOT NULL
			);
		`);
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

function records(db, collection) {
	const saved = new Map();
	const key = (id, offset) => JSON.stringify([id, offset]);
	return {
		load(id, offset) {
			const entry = key(id, offset);
			if (!db) return structuredClone(saved.get(entry));
			const row = db
				.prepare("SELECT body FROM records WHERE collection=? AND entry=?")
				.get(collection, entry);
			if (row) return JSON.parse(row.body);
		},
		commit(next, previous) {
			const entry = key(next.runId, next.offset);
			if (next.revision !== previous + 1) return false;
			if (db) {
				const body = JSON.stringify(next);
				const result =
					previous === 0
						? db
								.prepare("INSERT OR IGNORE INTO records VALUES (?,?,?,?)")
								.run(collection, entry, next.revision, body)
						: db
								.prepare(
									"UPDATE records SET revision=?, body=? WHERE collection=? AND entry=? AND revision=?",
								)
								.run(next.revision, body, collection, entry, previous);
				return result.changes === 1;
			}
			if ((saved.get(entry)?.revision ?? 0) !== previous) return false;
			saved.set(entry, structuredClone(next));
			return true;
		},
	};
}

function orderService(db) {
	const ledger = new Map();
	const key = ({ runId, call }) => JSON.stringify([runId, call.id]);
	const holds =
		db
			?.prepare(
				"SELECT count(*) AS n FROM receipts WHERE json_extract(result, '$.outcome.kind')='effect'",
			)
			.get().n ?? 0;
	function read(request) {
		if (!db) return structuredClone(ledger.get(key(request)));
		const row = db
			.prepare("SELECT result FROM receipts WHERE entry=?")
			.get(key(request));
		if (row) return JSON.parse(row.result);
	}
	function record(request, outcome) {
		const result = { ...request, outcome };
		if (db)
			db.prepare("INSERT INTO receipts VALUES (?,?)").run(
				key(request),
				JSON.stringify(result),
			);
		else ledger.set(key(request), structuredClone(result));
		return result;
	}
	const orders = {
		store: records(db, "store"),
		journal: records(db, "journal"),
		grant: new AbortController(),
		attempts: holds,
		changes: holds,
		read,
		deny(request) {
			if (!read(request))
				record(request, { kind: "denied", reason: "Permission denied" });
			return false;
		},
		execute(request, signal) {
			signal.throwIfAborted();
			const previous = read(request);
			if (previous)
				return isDeepStrictEqual(previous.call, request.call)
					? previous
					: undefined;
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

const latest = (input) =>
	input
		.split("\n\nCorrection (takes precedence over earlier wording)\n")
		.at(-1)
		.trim();
const holdRequested = (input) =>
	/^(?:hold order 218|put order 218 on hold)[.!]?$/i.test(latest(input));

async function* scripted({ input, results, tools }) {
	if (!results.length) {
		const hold = holdRequested(input);
		if (!hold && !/^when does order 218 ship\??$/i.test(latest(input))) {
			yield {
				kind: "candidate",
				text: "I can check the ship date or hold order 218.",
			};
			return;
		}
		if (!tools.some((tool) => tool.name === (hold ? "hold" : "shippingDate"))) {
			yield {
				kind: "candidate",
				text: "Show the order tool in /tools to continue.",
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
	manageTools,
	holdAccess,
	orders,
	sessionId,
	model,
	engine,
	modelName,
	connectModel,
	listModels,
}) {
	const connected =
		model === undefined && modelName ? connectModel?.() : undefined;
	const db =
		orders === undefined && sessionId !== undefined
			? openOrders(sessionId)
			: undefined;
	orders ??= orderService(db);
	const { store, journal } = connected ?? orders;
	model ??= connected?.model ?? scripted;
	engine ??= connected?.engine;
	const { read } = orders;
	const lifetime = new AbortController();
	const verifyResult = (result) => isDeepStrictEqual(read(result), result);
	function access(request) {
		if (orders.grant.signal.aborted) return "denied";
		if (holdAccess) return holdAccess(request);
		return request && ownerApproval ? "allowed" : "ask";
	}
	const denied = (request) =>
		access() === "denied" || access(request) === "denied";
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
				if (denied(request)) return orders.deny(request);
				if (!ownerApproval && managed) return grant;
				const decision = ownerApproval
					? await ownerApproval(request, signal)
					: access(request) === "allowed" || undefined;
				if (denied(request) || decision === false) return orders.deny(request);
				if (decision !== true) return;
				grant.addEventListener("abort", () => orders.deny(request), {
					once: true,
					signal: lifetime.signal,
				});
				return grant;
			},
			execute(request, { signal }) {
				if (!denied(request)) return orders.execute(request, signal);
				orders.deny(request);
				return read(request);
			},
		},
	];
	const tools = handlers.map((handler) => {
		const hold = handler.tool.name === "hold";
		return {
			handler,
			title: hold ? "Hold an order" : "Check the ship date",
			access: hold ? access : () => "allowed",
			describe: ({ call }) =>
				`${handler.tool.description}\norder ${call.arguments.order}`,
			read,
			verifyResult,
			onDenied: (request) => orders.deny(request),
		};
	});
	const managed = manageTools?.(() => tools);
	const ownerApproval = approve === managed?.approve ? undefined : approve;
	const options = managed ?? {
		handlers: () => handlers,
		verifyResult,
		read,
	};
	const harness = createHarness({
		store,
		model,
		engine,
		verifyResult: options.verifyResult,
	});
	const dispatcher = createRecoverableDispatcher({
		store,
		journal,
		...options,
	});
	return {
		assignment: assignmentFactory({
			store: connected ? undefined : store,
			model,
			engine,
			verifyResult: options.verifyResult,
			recovery: { journal, ...options },
		}),
		inventory: options.inventory,
		modelName: connected ? modelName : undefined,
		listModels,
		expectedEffects: (input) =>
			holdRequested(input) ? [{ name: "hold", arguments: { order: 218 } }] : [],
		harness,
		dispatcher,
		orders,
		store,
		journal,
		engine,
		close() {
			lifetime.abort();
			if (db?.isOpen) db.close();
		},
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
