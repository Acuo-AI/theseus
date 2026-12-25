import { appendFileSync } from "node:fs";
import { createHarness } from "@acuo/theseus";
import { createDispatcher } from "@acuo/theseus/tools";

const hidden = "private-service-phrase";
const label = "The departure time";
const call = { name: hidden, id: hidden, arguments: { credential: hidden } };

export function createHost({ connectModel, modelName }) {
	const connected = connectModel?.();
	let time = 0;
	let state;
	if (!connected)
		Object.defineProperty(performance, "now", { value: () => time });
	const record = (name, wait) => {
		time += wait;
		appendFileSync(
			process.env.TEST_LEDGER,
			`${JSON.stringify({ name, time })}\n`,
		);
	};
	const store = connected?.store ?? {
		load: () => state,
		commit(next) {
			state = next;
			return true;
		},
	};
	const tool = {
		tool: { name: hidden, description: hidden, schema: { type: "object" } },
		authorize: (_, signal) => signal,
		execute(request) {
			record("read", 11);
			return {
				...request,
				outcome: { kind: "value", value: { time: "08:45", private: hidden } },
			};
		},
	};
	const dispatcher = createDispatcher({ store, handlers: () => [tool] });
	if (connected && process.env.TEST_INSPECTION_RETRY === "1") {
		const harness = createHarness({
			store,
			engine: connected.engine,
			async *model(...args) {
				try {
					yield* connected.model(...args);
				} catch {
					args[1].throwIfAborted();
					yield* connected.model(...args);
				}
			},
			verifyResult: () => false,
		});
		return { store, modelName, harness, dispatcher };
	}
	const harness = createHarness({
		store,
		model:
			connected?.model ??
			async function* ({ results }) {
				record(results.length ? "answer" : "select", 7);
				if (!results.length) {
					yield { kind: "progress", text: "Checking the time." };
					yield { kind: "calls", calls: [call], reasoning: hidden };
				} else yield { kind: "candidate", text: "09:45", reasoning: hidden };
			},
		verifyResult(result) {
			record("verify", 2);
			return result.outcome.value.time === "08:45";
		},
		answers: {
			subjects() {
				return [
					{
						kind: "fact",
						label,
						sources: [{ callId: hidden, path: ["time"] }],
					},
				];
			},
			claims(value) {
				return [{ kind: "value", label, value }];
			},
			async correct({ turn }, signal) {
				record("correct", 5);
				if (turn.input === "unsupported") throw new Error(hidden);
				if (!connected || turn.input === "Correct locally.") return "08:45";
				const ask = async () => {
					const request = { ...turn, instructions: "Check the evidence." };
					for await (const reply of connected.model(request, signal)) {
						if (reply.kind === "candidate") return reply.text;
					}
				};
				try {
					return await ask();
				} catch {
					signal.throwIfAborted();
					return ask();
				}
			},
		},
	});
	return {
		store,
		modelName,
		harness,
		dispatcher,
		expectedEffects: (input) => (input === "unsupported" ? [call] : []),
	};
}
