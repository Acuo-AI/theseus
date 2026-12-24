import { isDeepStrictEqual } from "node:util";

export function service() {
	const attempts = [];
	const records = [];
	const assignments = [];
	const writes = [];
	const rooms = {
		kitchen: ["range", "island"],
		study: ["desk", "shelf"],
	};
	const lamps = { range: true, island: false, desk: false, shelf: true };
	let access = true;
	let blocked;
	let fail = false;
	let declined = false;
	const current = new Map();

	function perform({ name, arguments: args }) {
		if (name === "members") return { kind: "value", value: rooms[args.room] };
		if (name === "observe") {
			if (fail) {
				fail = false;
				return { kind: "failed", reason: "Sensor offline" };
			}
			return { kind: "value", value: lamps[args.target] };
		}
		if (name === "search") return { kind: "value", value: "Inline findings" };
		if (name === "research") {
			if (declined) return { kind: "failed", reason: "Queue full" };
			return {
				kind: "effect",
				receipt: { position: assignments.push(args.task) },
			};
		}
		if (name === "append")
			return { kind: "effect", receipt: { line: writes.push(args.text) } };
		throw new Error("Unexpected request");
	}
	return (message) => {
		switch (message.kind) {
			case "configure":
				access = message.access ?? true;
				blocked = message.blocked;
				declined = message.declined ?? false;
				fail = message.fail ?? false;
				if (message.expire) current.delete(message.expire);
				Object.assign(lamps, message.values);
				return true;
			case "permission":
				return access && (!blocked || message.target !== blocked);
			case "current": {
				const { result } = message;
				return (
					access &&
					result.call.arguments.target !== blocked &&
					isDeepStrictEqual(current.get(result.call.arguments.target), result)
				);
			}
			case "execute": {
				const { request } = message;
				if (!access || (blocked && request.call.arguments.target === blocked))
					throw new Error("Unauthorized execution");
				attempts.push(request);
				const result = { ...request, outcome: perform(request.call) };
				records.push(result);
				if (request.call.name === "observe")
					current.set(request.call.arguments.target, result);
				return result;
			}
			case "verify":
				return records.some((record) =>
					isDeepStrictEqual(record, message.result),
				);
			case "log":
				return { attempts, records, assignments, writes };
			default:
				throw new Error("Unknown message");
		}
	};
}

if (import.meta.main) {
	const handle = service();
	process.on("message", (message) => process.send(handle(message)));
}
