import { createInterface } from "node:readline/promises";
import { runHost } from "@acuo/theseus/host";
import { createHost } from "./orders.mjs";
import { connect } from "./preview-orders-host.mjs";

const sessionId = "purchases";
const runId = "order-request";
const [input] = process.argv.slice(2);
async function approve({ call }, signal) {
	const form = createInterface({
		input: process.stdin,
		output: process.stdout,
	});
	try {
		const prompt = `Hold order ${call.arguments.order}? [yes/no] `;
		const choice = await form.question(prompt, { signal });
		return choice.trim() === "yes";
	} finally {
		form.close();
	}
}

const open = () => connect(createHost({ approve, sessionId }), sessionId);
async function request() {
	if (input) return { kind: "start", input, runId };
	const host = open();
	const saved = host.store.load(runId);
	const pause = await runHost(host, {
		kind: "suspend",
		runId,
		revision: saved.revision,
	});
	return { kind: "resume", runId, revision: pause.revision };
}

const action = await request();
const response = await runHost(open(), action);
if (response.kind === "pending") {
	console.log("I don't have confirmation yet.");
	process.exitCode = 6;
} else {
	console.log(response.text);
}
