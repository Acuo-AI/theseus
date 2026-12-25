import { execFile, spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { quote } from "./process-command.ts";
import type { Invocation } from "./process-command.js";
import { filterOutput } from "./process-environment.ts";
import type { Observation } from "./process-records.js";

export type ProcessOutput = { stream: "stdout" | "stderr"; text: string };

export function outputLine(stream: ProcessOutput["stream"], chunk: string) {
	return (stream === "stdout" ? "Output " : "Error output ") + quote(chunk);
}

type ProcessTree = Map<
	number,
	{ parent: number; group: number; started: string }
>;

function linuxOutputs(pid: number) {
	const sockets: string[] = [];
	for (const fd of [1, 2]) {
		try {
			const file = statSync(`/proc/${pid}/fd/${fd}`, { bigint: true });
			if (file.isSocket()) sockets.push(`${file.dev}:${file.ino}`);
		} catch {}
	}
	return sockets;
}

async function macWriters(root: number) {
	const sockets = (...fields: string[]) =>
		promisify(execFile)("/usr/sbin/lsof", ["-nP", "-a", "-U", ...fields], {
			encoding: "utf8",
			env: { LC_ALL: "C" },
		});
	const [controller, command, descriptors] = await Promise.all([
		sockets("-p", String(process.pid), "-Fpd"),
		sockets("-p", String(root), "-d", "1,2", "-Fpdn"),
		sockets("-d", "1,2", "-Fpd"),
	]);
	const local = new Set(controller.stdout.split("\n"));
	const owned = new Set<string>();
	for (const [, device, peer] of command.stdout.matchAll(
		/^(d0x[\da-f]+)\nn->(0x[\da-f]+)$/gim,
	)) {
		if (local.has(`d${peer}`) && !/^d0x0+$/i.test(device)) owned.add(device);
	}
	const writers = new Set<number>();
	let pid = 0;
	for (const line of descriptors.stdout.split("\n")) {
		if (line.startsWith("p")) pid = Number(line.slice(1));
		else if (owned.has(line)) writers.add(pid);
	}
	return writers;
}

type OutputWriters = (rows: ProcessTree) => Set<number> | Promise<Set<number>>;

function outputWriters(root?: number): OutputWriters | undefined {
	if (!root) return;
	if (process.platform === "darwin") return () => macWriters(root);
	if (process.platform === "linux") {
		const owned = linuxOutputs(root);
		if (owned.length)
			return (rows: ProcessTree) => {
				const writers = new Set<number>();
				for (const pid of rows.keys()) {
					if (linuxOutputs(pid).some((socket) => owned.includes(socket)))
						writers.add(pid);
				}
				return writers;
			};
	}
}

async function processes() {
	for (const path of ["/bin/ps", "/usr/bin/ps"]) {
		try {
			const { stdout } = await promisify(execFile)(
				path,
				["-A", "-o", "pid=,ppid=,pgid=,lstart="],
				{ encoding: "utf8", env: { LC_ALL: "C" } },
			);
			const rows: ProcessTree = new Map();
			for (const line of stdout.split("\n")) {
				const [pid, parent, group, ...started] = line.trim().split(/\s+/);
				if (Number(pid) > 1 && Number(group) > 1 && started.length)
					rows.set(Number(pid), {
						parent: Number(parent),
						group: Number(group),
						started: started.join(" "),
					});
			}
			if (rows.size) return rows;
		} catch {}
	}
}

async function signalTree(
	child: ChildProcess,
	root: number,
	signal: NodeJS.Signals,
	{ previous, outputs }: { previous?: ProcessTree; outputs?: OutputWriters },
) {
	const rows = await processes();
	let writers: Set<number> | undefined;
	if (rows && outputs) {
		try {
			writers = await outputs(rows);
		} catch {}
	}
	const running = child.exitCode === null && child.signalCode === null;
	const tree: ProcessTree = new Map();
	const targets = new Set<number>();
	if (rows) {
		const children = new Map<number, number[]>();
		const pending: number[] = [];
		for (const [pid, row] of rows) {
			const ownedGroup = row.group === root && (running || !rows.has(root));
			if (
				ownedGroup ||
				previous?.get(pid)?.started === row.started ||
				(running && writers?.has(pid))
			)
				pending.push(pid);
			const siblings = children.get(row.parent) ?? [];
			siblings.push(pid);
			children.set(row.parent, siblings);
		}
		for (const pid of pending) {
			const member = rows.get(pid);
			if (!member || tree.has(pid)) continue;
			tree.set(pid, member);
			for (const id of children.get(pid) ?? []) pending.push(id);
		}
		for (const [pid, { group }] of tree)
			targets.add(group === root || tree.has(group) ? -group : pid);
	}
	if (!rows || running) targets.add(-root);
	for (const target of targets) {
		try {
			process.kill(target, signal);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	}
	return rows ? tree : undefined;
}

async function stopTree(child: ChildProcess, outputs?: OutputWriters) {
	const pid = child.pid;
	if (!pid || pid <= 1) return;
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
	const tree = await signalTree(child, pid, "SIGTERM", { outputs });
	await delay(250);
	await signalTree(child, pid, "SIGKILL", { previous: tree });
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
	protectedValues: Set<string>,
	signal: AbortSignal,
	output: (event: ProcessOutput) => void,
) {
	const observation = emptyObservation();
	const { path, executable, args, cwd } = invocation;
	if (!path || signal.aborted) return observation;
	const start = () =>
		spawn(path, args, {
			cwd,
			env: { ...env, PWD: cwd },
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
	const outputs = outputWriters(child.pid);
	let stopping: Promise<void> | undefined;
	let stopError: unknown;
	function stop() {
		observation.stopped = true;
		stopping ??= stopTree(child, outputs).catch((error) => {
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
		const redact = filterOutput(protectedValues);
		pipe.once("error", () => {
			observation.outputError = true;
		});
		function receive(chunk: string) {
			if (!chunk) return;
			observation[stream] += chunk;
			if (signal.aborted) return;
			const text = outputLine(stream, chunk);
			try {
				Promise.resolve(output({ stream, text })).catch(() => undefined);
			} catch {
				return;
			}
		}
		pipe
			.setEncoding("utf8")
			.on("data", (chunk: string) => receive(redact(chunk)));
		pipe.once("end", () => receive(redact("", true)));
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
