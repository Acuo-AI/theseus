import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
	unlinkSync,
} from "node:fs";
import { isIPv4 } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import mdns from "multicast-dns";
import { availableModels, type Connection } from "./provider.ts";

const services = [
	"ollama",
	"lmstudio",
	"lm-studio",
	"llamacpp",
	"llama",
	"openai",
	"vllm",
	"mlx",
	"llm",
];
const ports = [11434, 1234, 8000, 8080];
const serviceNames = services.map((name) => "_" + name + "._tcp.local");
export type LocalModel = { url: string; model: string };
export type Network = {
	name: string;
	address: string;
	netmask: string;
	prefix: string;
	id: string;
};

function subnet(address: string, mask: string) {
	const bytes = mask.split(".").map(Number);
	return address
		.split(".")
		.map((v, i) => Number(v) & bytes[i])
		.join(".");
}

function local(address: string) {
	if (!isIPv4(address)) return false;
	const [a, b] = address.split(".").map(Number);
	return (
		a === 10 ||
		(a === 192 && b === 168) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 169 && b === 254)
	);
}

export function nearby(interfaces = networkInterfaces()) {
	const result: Network[] = [];
	for (const [name, addresses] of Object.entries(interfaces))
		for (const item of addresses ?? []) {
			if (item.internal || item.family !== "IPv4" || !local(item.address))
				continue;
			const { address, netmask } = item;
			const prefix = subnet(address, netmask);
			const id = JSON.stringify([name, prefix, netmask]);
			if (!result.some((r) => r.id === id))
				result.push({ name, address, netmask, prefix, id });
		}
	return result;
}

export function discoverySettings(
	directory = join(homedir(), ".theseus"),
	networks = nearby,
) {
	const file = join(directory, "discovery.json");
	function selected() {
		try {
			const id = JSON.parse(readFileSync(file, "utf8")).network;
			return networks().find((n) => n.id === id);
		} catch {
			return;
		}
	}
	function choose(network?: Network) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const staging = join(directory, randomUUID());
		try {
			writeFileSync(staging, JSON.stringify({ network: network?.id ?? null }), {
				mode: 0o600,
				flag: "wx",
				flush: true,
			});
			renameSync(staging, file);
		} finally {
			try {
				unlinkSync(staging);
			} catch {}
		}
	}
	return { selected, choose };
}

export function nearbyDevices(network: Network, table: string) {
	const devices = new Set<string>();
	for (const line of table.split("\n")) {
		const device =
			line.match(/\bon\s+(\S+)/)?.[1] ??
			line.match(
				/^\s*\d+(?:\.\d+){3}\s+0x\S+\s+0x\S+\s+\S+\s+\S+\s+(\S+)/,
			)?.[1];
		if (device && device !== network.name) continue;
		const ip = line.match(/(?:^|\s|\()(\d+\.\d+\.\d+\.\d+)(?:\)|\s)/)?.[1];
		if (
			!ip ||
			ip === network.address ||
			!local(ip) ||
			subnet(ip, network.netmask) !== network.prefix
		)
			continue;
		const mac = line.match(
			/(?:^|\s)([0-9a-f]{1,2}(?:[:-][0-9a-f]{1,2}){5})(?:$|\s)/i,
		)?.[1];
		if (!mac || /^(?:00[:-]){5}00$/i.test(mac) || Number.parseInt(mac, 16) & 1)
			continue;
		devices.add(ip);
	}
	return [...devices];
}

async function knownDevices(network: Network, signal: AbortSignal) {
	if (process.platform === "linux")
		return nearbyDevices(
			network,
			await readFile("/proc/net/arp", { encoding: "utf8", signal }),
		);
	const windows = process.platform === "win32";
	if (
		!windows &&
		process.platform !== "darwin" &&
		process.platform !== "freebsd"
	)
		return [];
	const file = windows
		? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "arp.exe")
		: "/usr/sbin/arp";
	const { stdout } = await promisify(execFile)(
		file,
		windows ? ["-a", "-N", network.address] : ["-an"],
		{ signal, windowsHide: true, env: { LANG: "C" } },
	);
	return nearbyDevices(network, stdout);
}

function listen(
	network: Network,
	signal: AbortSignal,
	found: (url: string) => void,
) {
	const socket = mdns({ interface: network.address, bind: "0.0.0.0", ttl: 1 });
	const close = () => socket.destroy();
	signal.addEventListener("abort", close, { once: true });
	socket.on("error", close);
	socket.on("response", (packet, source) => {
		if (
			signal.aborted ||
			!local(source.address) ||
			subnet(source.address, network.netmask) !== network.prefix
		)
			return;
		for (const item of [
			...(packet.answers ?? []),
			...(packet.additionals ?? []),
		]) {
			if (item.type !== "SRV" || item.ttl === 0) continue;
			const name = item.name.toLowerCase().replace(/\.$/, "");
			if (name.endsWith("._workstation._tcp.local")) {
				for (const port of ports)
					found("http://" + source.address + ":" + port + "/v1");
			} else if (
				serviceNames.some((n) => name.endsWith("." + n)) ||
				(name.endsWith("._http._tcp.local") &&
					/ollama|lm[ -]?studio|llama\.cpp|vllm|mlx/.test(name))
			) {
				if (item.data.port)
					found("http://" + source.address + ":" + item.data.port + "/v1");
			}
		}
	});
	socket.query(
		[...serviceNames, "_workstation._tcp.local", "_http._tcp.local"].map(
			(name) => ({ type: "PTR" as const, name }),
		),
	);
}

export function endpoint(url: string): Connection {
	return {
		name: "local",
		provider: "local",
		url,
		model: "local",
		contextTokens: 8192,
		outputTokens: 1024,
	};
}

export function discoverModels(
	network: Network | undefined,
	report: (items: LocalModel[]) => void,
	discover = listen,
	models = availableModels,
	devices = knownDevices,
) {
	const controller = new AbortController();
	const { signal } = controller;
	const stop = () => controller.abort();
	const timer = setTimeout(stop, 4000);
	signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
	const visited = new Set<string>();
	const found: LocalModel[] = [];
	function catalog(url: string) {
		if (signal.aborted || visited.has(url)) return;
		visited.add(url);
		void models(endpoint(url), signal)
			.then((ids) => {
				if (signal.aborted || !ids?.length) return;
				for (const model of ids) found.push({ url, model });
				report([...found]);
			})
			.catch(() => undefined);
	}
	for (const port of ports)
		for (const host of ["127.0.0.1", "[::1]"])
			catalog("http://" + host + ":" + port + "/v1");
	if (network) {
		void devices(network, signal)
			.then((hosts) => {
				for (const host of hosts)
					for (const port of ports)
						catalog("http://" + host + ":" + port + "/v1");
			})
			.catch(() => undefined);
		for (const port of ports)
			catalog("http://" + network.address + ":" + port + "/v1");
		try {
			discover(network, signal, catalog);
		} catch {}
	}
	return stop;
}
