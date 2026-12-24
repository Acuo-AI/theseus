import { AsyncLocalStorage } from "node:async_hooks";
import type { Event, Model, ToolResult } from "./index.js";
import type {
	Measurement,
	Operation,
	Request,
	Usage,
} from "./inspection-record.js";
import type { DispatchReport, RecoveryReport } from "./tools.js";

type Context = { run: Inspection; request?: Request };
const key = Symbol.for("@acuo/theseus/inspection/v1");
const shared = globalThis as { [key]?: AsyncLocalStorage<Context> };

function context() {
	shared[key] ??= new AsyncLocalStorage<Context>();
	return shared[key];
}

export function activeInspection() {
	return shared[key]?.getStore()?.run;
}

export function reportUsage(usage: Usage) {
	const request = shared[key]?.getStore()?.request;
	if (!request) return;
	const counts: Usage = {};
	for (const name of [
		"inputTokens",
		"outputTokens",
		"totalTokens",
		"cachedTokens",
		"reasoningTokens",
		"cost",
	] as const) {
		const value = usage[name];
		if (
			typeof value === "number" &&
			value >= 0 &&
			(name === "cost" ? Number.isFinite(value) : Number.isSafeInteger(value))
		)
			counts[name] = value;
	}
	if (Object.keys(counts).length) request.usage = counts;
}

export function measuredModel(model: Model): Model {
	return (...args) => {
		const run = activeInspection();
		return run ? run.model(model, ...args) : model(...args);
	};
}

type Options = {
	now?: () => number;
	save?: (facts: Measurement) => void;
	prior?: Measurement;
};

export class Inspection {
	private readonly now: () => number;
	private readonly save?: Options["save"];
	private readonly start: number;
	private readonly data: Measurement;
	private batch: Operation[] = [];
	private end?: number;

	constructor({ now = () => performance.now(), save, prior }: Options = {}) {
		this.now = now;
		this.start = now() - (prior?.elapsed ?? 0);
		this.save = save;
		this.data = prior
			? structuredClone(prior)
			: {
					outcome: "interrupted",
					elapsed: 0,
					toolWait: 0,
					verification: 0,
					requests: [],
					tools: [],
					resumes: 0,
				};
		this.data.outcome = "interrupted";
	}

	observe<T>(run: () => T) {
		return context().run({ run: this }, run);
	}

	private checkpoint() {
		this.data.elapsed = (this.end ?? this.now()) - this.start;
		this.save?.(this.data);
	}

	private request(purpose: Request["purpose"]) {
		const current: Request = { purpose, result: "interrupted", wait: 0 };
		this.data.requests.push(current);
		this.checkpoint();
		return current;
	}

	async *model(model: Model, ...args: Parameters<Model>) {
		const request = this.request(
			args[2]?.purpose === "compaction" ? "summary" : "conversation",
		);
		const scope = { run: this, request };
		let waiting: number | undefined = this.now();
		try {
			const stream = context().run(scope, () => model(...args));
			const replies = stream[Symbol.asyncIterator]();
			let done = false;
			try {
				for (;;) {
					const next = await context().run(scope, () => replies.next());
					request.wait += this.now() - waiting;
					waiting = undefined;
					if (next.done) {
						done = true;
						if (request.result === "interrupted" && !args[1].aborted)
							request.result = "failed";
						break;
					}
					const reply = next.value;
					if (
						!args[1].aborted &&
						(reply.truncated || reply.kind !== "progress")
					) {
						request.result = reply.truncated
							? "failed"
							: reply.kind === "calls"
								? "calls"
								: "answer";
						if (reply.kind === "calls" && Array.isArray(reply.calls))
							request.proposals = reply.calls.length;
						this.checkpoint();
					}
					yield reply;
					waiting = this.now();
				}
			} finally {
				if (!done) await context().run(scope, () => replies.return?.());
			}
		} catch (error) {
			request.result = args[1].aborted ? "interrupted" : "failed";
			throw error;
		} finally {
			if (waiting !== undefined) request.wait += this.now() - waiting;
			this.checkpoint();
		}
	}

	async correct(
		action: () => string | undefined | Promise<string | undefined>,
		signal: AbortSignal,
	) {
		const request = this.request("correction");
		const start = this.now();
		try {
			const answer = await context().run({ run: this, request }, action);
			request.result = signal.aborted
				? "interrupted"
				: typeof answer === "string" && answer.trim()
					? "answer"
					: "failed";
			return answer;
		} catch (error) {
			request.result = signal.aborted ? "interrupted" : "failed";
			throw error;
		} finally {
			request.wait += this.now() - start;
			this.checkpoint();
		}
	}

	event(event: Event) {
		switch (event.kind) {
			case "progress":
				return;
			case "calls":
				this.batch = event.calls.map(() => ({ attempts: 0 }));
				this.data.tools.push(...this.batch);
				this.data.pending = this.batch.length;
				break;
			case "resumed":
				this.data.resumes++;
				if (
					event.pending.length &&
					event.pending.length !== this.data.pending
				) {
					this.data.partial = true;
					this.data.tools.push(...event.pending.map(() => ({ attempts: 0 })));
					this.data.pending = event.pending.length;
				}
				this.batch = event.pending.length
					? this.data.tools.slice(-event.pending.length)
					: [];
				break;
			case "accepted":
				delete this.data.pending;
				this.data.accepted = this.now() - this.start;
				for (const [index, result] of event.results.entries())
					this.verified(index, result);
				break;
			case "cancelled":
			case "candidate":
				this.end = this.now();
				break;
		}
		this.checkpoint();
	}

	permission(index: number, permission: Operation["permission"]) {
		const operation = this.batch[index];
		if (operation) operation.permission = permission;
	}

	attempt(index: number) {
		const operation = this.batch[index];
		if (operation) operation.attempts++;
		this.checkpoint();
		const start = this.now();
		return (received: boolean) => {
			const end = this.now();
			this.data.toolWait += end - start;
			if (received) this.data.reply = end - this.start;
		};
	}

	verifying() {
		const start = this.now();
		return () => {
			this.data.verification += this.now() - start;
		};
	}

	verified(index: number, result: ToolResult) {
		const operation = this.batch[index];
		if (!operation || operation.outcome) return;
		const { kind } = result.outcome;
		operation.outcome = kind === "value" ? "read" : kind;
	}

	confirmation(index: number, occurred: boolean) {
		const operation = this.batch[index];
		if (operation) operation.outcome = occurred ? "confirmed" : "disputed";
	}

	recoveryReply(index: number, source: Operation["recovery"]) {
		const operation = this.batch[index];
		this.data.reply = this.now() - this.start;
		return () => {
			if (operation) operation.recovery = source;
		};
	}

	dispatch(report: DispatchReport | RecoveryReport) {
		if ("failures" in report && Array.isArray(report.failures)) {
			for (const { index, reason } of report.failures) {
				const operation = this.batch[index];
				if (operation) operation.firstFailure ??= reason;
			}
		}
		this.checkpoint();
	}

	evidence(value: Measurement["evidence"]) {
		this.data.evidence = value;
	}

	finish(outcome: Measurement["outcome"], notebook?: Measurement["notebook"]) {
		this.end ??= this.now();
		this.data.outcome = outcome;
		if (notebook)
			this.data.notebook = { lines: notebook.lines, repeats: notebook.repeats };
		this.checkpoint();
		return structuredClone(this.data);
	}
}
