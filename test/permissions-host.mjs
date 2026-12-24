import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createDispatcher } from "@acuo/theseus/tools";
import { createHost as orders } from "./orders.mjs";

const record = (event) => appendFileSync("log", `${JSON.stringify(event)}\n`);
const access = () => readFileSync("policy", "utf8");
const pause = (phase) => existsSync(phase);

if (import.meta.main) {
	const { sessionId, request } = JSON.parse(readFileSync(0, "utf8"));
	assert.equal(request.call.name, "hold");
	assert.deepEqual(request.call.arguments, { order: 218 });
	const host = orders({ approve: () => false, sessionId });
	try {
		assert.notEqual(access(), "denied");
		const { orders: service } = host;
		const result = service.execute(request, new AbortController().signal);
		record({
			event: "service",
			attempts: service.attempts,
			changes: service.changes,
		});
		process.stdout.write(JSON.stringify(result));
	} finally {
		host.close();
	}
}

export function createHost(options) {
	let policy;
	if (existsSync("model")) {
		const observe = ({ tools, results }) =>
			record({
				event: "model",
				tools: tools.map(({ name }) => name),
				outcomes: results.map(({ outcome }) => outcome.kind),
			});
		if (readFileSync("model", "utf8") === "scripted") {
			options.engine = (turn, model, signal) => {
				observe(turn);
				return model(turn, signal);
			};
		} else {
			options.model = async function* (turn) {
				observe(turn);
				if (!turn.results.length)
					yield {
						kind: "calls",
						calls: [{ id: "order", name: "hold", arguments: { order: 218 } }],
					};
				else yield { kind: "candidate", text: "Permission was denied." };
			};
		}
	}
	const owner = { holdAccess: access };
	if (existsSync("legacy")) {
		owner.holdAccess = existsSync("restricted") ? () => "denied" : undefined;
		owner.approve = async (request, signal) => {
			record({ event: "owner", order: request.call.arguments.order });
			const mode = access();
			if (mode === "denied") return false;
			if (mode === "allowed") return true;
			const answer = await options.approve(
				mode === "copy" ? structuredClone(request) : request,
				signal,
			);
			if (mode === "exit") process.exit(answer === false ? 73 : 74);
			if (mode === "throw") throw new Error("Host unavailable");
			if (mode === "defer" || mode === "copy") return;
			return mode === "veto" ? false : answer;
		};
	}
	const host = orders({
		...options,
		...owner,
		manageTools(tools) {
			if (existsSync("unsafe-description")) {
				const hold = tools()[1];
				hold.handler.tool.description = "Hold using private-fixture";
				hold.handler.tool.schema = {
					...hold.handler.tool.schema,
					title: "Hold this order?",
				};
				hold.describe = () => "Put order 218 on hold?";
			}
			if (existsSync("unsafe-review")) {
				tools()[1].describe = () => "Put order 218 on hold?\nprivate-fixture";
			}
			policy = options.manageTools(tools);
			return policy;
		},
	});
	if (existsSync("labels")) {
		const { inventory } = host;
		host.inventory = () => {
			const names = JSON.parse(readFileSync("labels", "utf8"));
			return inventory().map((choice, index) => ({
				...choice,
				title: names[index],
			}));
		};
	}
	const { journal } = host;
	if (existsSync("ordinary")) {
		host.dispatcher = createDispatcher({ store: host.store, ...policy });
		delete host.journal;
	}
	const { dispatcher } = host;
	const discover = dispatcher.discover;
	dispatcher.discover = () => {
		const tools = discover();
		record({ event: "request", tools: tools.map(({ name }) => name) });
		return tools;
	};
	const commit = journal.commit;
	journal.commit = async (next, prior) => {
		const saved = commit(next, prior);
		if (saved && next.entries[0].kind === "started" && pause("pause")) {
			writeFileSync("approved", "");
			while (pause("pause")) await delay(10);
		}
		if (saved && next.entries[0].kind === "stored")
			record({ event: "stored", outcome: next.entries[0].result.outcome.kind });
		return saved;
	};
	const execute = host.orders.execute;
	host.orders.execute = (request, signal) => {
		if (request.call.name !== "hold") return execute(request, signal);
		signal.throwIfAborted();
		const result = execFileSync(
			process.execPath,
			[fileURLToPath(import.meta.url)],
			{
				encoding: "utf8",
				input: JSON.stringify({ sessionId: options.sessionId, request }),
			},
		);
		if (pause("stop-after")) process.emit("SIGINT");
		if (!pause("lose")) return JSON.parse(result);
	};
	return host;
}
