import { fork } from "node:child_process";
import { addAbortListener, once } from "node:events";
import { clientHost, openConversation } from "./client.ts";

if (import.meta.main) {
	process.once("disconnect", () => process.exit(1));
	const [host, project] = process.argv.slice(2);
	const options = { host, project };
	const session = openConversation(options);
	try {
		const loaded = await clientHost(options, session, () => undefined);
		await loaded.close?.();
	} finally {
		session.close();
	}
	process.send?.("ready", () => process.exit(0));
}

export async function checkHost(
	{ host, project }: { host: string; project: string },
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const child = fork(new URL(import.meta.url), [host, project], {
		execArgv: [],
		stdio: ["ignore", "ignore", "ignore", "ipc"],
		windowsHide: true,
	});
	let ready = false;
	child.on("message", (value) => {
		if (value === "ready") ready = true;
	});
	const listener = addAbortListener(signal, () => child.kill("SIGKILL"));
	try {
		const [code] = await once(child, "close");
		signal.throwIfAborted();
		if (code !== 0 || !ready) throw new Error();
	} finally {
		listener[Symbol.dispose]();
	}
}
