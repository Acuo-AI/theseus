import { execFile, spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { quote, type Invocation } from "./process-command.ts";
import type { Observation } from "./process-records.js";

export type ProcessOutput = { stream: "stdout" | "stderr"; text: string };

async function stopTree(child: ChildProcess) {
	const pid = child.pid;
	if (!pid || pid <= 0) return;
	if (process.platform === "win32") {
		if (child.exitCode !== null || child.signalCode !== null) return;
		const taskkill = join(
			process.env.SystemRoot ?? "C:\\Windows",
			"System32",
			"taskkill.exe",
		);
		try {
			await promisify(execFile)(taskkill, ["/PID", String(pid), "/T", "/F"], {
				windowsHide: true,
				env: { SystemRoot: process.env.SystemRoot },
			});
		} catch {
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
		}
		return;
	}
	try {
		process.kill(-pid, "SIGTERM");
		await delay(250);
		process.kill(-pid, "SIGKILL");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

export function emptyObservation(): Observation {
	return {
		started: false,
		stopped: false,
		exitCode: null,
		signal: null,
		stdout: "",
		stderr: "",
	};
}

export async function runChild(
	invocation: Invocation,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
	output: (event: ProcessOutput) => void,
) {
	const observation = emptyObservation();
	const { path, executable, args, cwd } = invocation;
	if (!path || signal.aborted) return observation;
	const start = () =>
		spawn(path, args, {
			cwd,
			env,
			argv0: executable,
			shell: false,
			windowsHide: true,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});
	let child: ReturnType<typeof start>;
	try {
		child = start();
	} catch {
		return observation;
	}
	let stopping: Promise<void> | undefined;
	let stopError: unknown;
	function stop() {
		observation.stopped = true;
		stopping ??= stopTree(child).catch((error) => {
			stopError = error;
		});
	}
	const closed = new Promise<void>((resolve) => {
		child.once("spawn", () => {
			observation.started = true;
		});
		child.once("error", () => {
			if (observation.started) observation.outputError = true;
		});
		child.once("close", (code, termination) => {
			if (observation.started) {
				observation.exitCode = code;
				observation.signal = termination;
			}
			resolve();
		});
	});
	for (const stream of ["stdout", "stderr"] as const) {
		const pipe = child[stream];
		pipe.once("error", () => {
			observation.outputError = true;
		});
		pipe.setEncoding("utf8").on("data", (chunk: string) => {
			observation[stream] += chunk;
			if (signal.aborted) return;
			const text =
				(stream === "stdout" ? "Output " : "Error output ") + quote(chunk);
			try {
				Promise.resolve(output({ stream, text })).catch(() => undefined);
			} catch {
				return;
			}
		});
	}
	signal.addEventListener("abort", stop, { once: true });
	try {
		if (signal.aborted) stop();
		await closed;
		await stopping;
		if (stopError) throw stopError;
		return observation;
	} finally {
		signal.removeEventListener("abort", stop);
	}
}
