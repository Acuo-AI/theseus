import { AsyncLocalStorage } from "node:async_hooks";
import { fileMeasurement } from "./inspection-record.ts";
import type { Event, Model, ToolResult } from "./index.js";
import type {
	Measurement,
	Operation,
	Request,
	Usage,
} from "./inspection-record.js";
import type { DispatchReport, RecoveryReport, ToolRequest } from "./tools.js";

type Source = "host" | "connection";
type Context = {
	run: Inspection;
	request?: Request;
	source?: Source | "correction";
	pause?: () => (() => void) | undefined;
};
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
		"cacheWriteTokens",
		"uncachedTokens",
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

export function measuredModel(model: Model, source: Source = "host"): Model {
	return (...args) => {
		const run = activeInspection();
		return run ? run.model(source, model, ...args) : model(...args);
	};
}

export function measuredConnection(model: Model): Model {
	return measuredModel(model, "connection");
}

type Options = {
	now?: () => number;
	save?: (facts: Measurement) => void;
	prior?: Measurement;
	preparation?: Measurement;
	queued?: boolean;
};

export class Inspection {
	private readonly now: () => number;
	private readonly save?: Options["save"];
	private readonly start: number;
	private readonly data: Measurement;
	private batch: Operation[] = [];
	private readonly operations = new Map<string, Operation>();
	private revision = 0;
	private end?: number;

	constructor({
		now = () => performance.now(),
		save,
		prior,
		preparation,
		queued,
	}: Options = {}) {
		this.now = now;
		this.start =
			now() -
			(prior?.elapsed ?? 0) -
			(preparation?.requests.length ? preparation.elapsed : 0);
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
		if (queued) this.data.queued = true;
		if (preparation?.requests.length)
			this.data.requests.push(...preparation.requests);
	}

	observe<T>(run: () => T) {
		return context().run({ run: this }, run);
	}

	private checkpoint() {
		this.data.elapsed = (this.end ?? this.now()) - this.start;
		this.save?.(this.data);
	}

	corrected() {
		this.revision++;
		this.data.revising = true;
		this.data.corrections = (this.data.corrections ?? 0) + 1;
		delete this.data.pending;
		delete this.data.evidence;
		this.batch = [];
		this.checkpoint();
	}

	private request(purpose: Request["purpose"], wrapper?: Request) {
		const current: Request = { purpose, result: "interrupted", wait: 0 };
		if (wrapper) {
			const index = this.data.requests.indexOf(wrapper);
			if (index !== -1) this.data.requests.splice(index, 1);
			if (purpose === "correction") current.modelCalled = true;
		}
		this.data.requests.push(current);
		this.checkpoint();
		return current;
	}

	async *model(source: Source, model: Model, ...args: Parameters<Model>) {
		const outer = context().getStore();
		const resume = outer?.run === this ? outer.pause?.() : undefined;
		const version = this.revision;
		const summary = args[2]?.purpose === "compaction";
		const wrapper =
			outer?.run === this &&
			(outer.source === "correction" ||
				(outer.source === "host" && source === "connection"))
				? outer.request
				: undefined;
		const purpose =
			wrapper?.purpose ?? (this.data.revising ? "revision" : "conversation");
		const request = this.request(summary ? "summary" : purpose, wrapper);
		if (!summary) delete this.data.revising;
		let waiting: number | undefined = this.now();
		const stop = () => {
			if (waiting === undefined) return;
			request.wait += this.now() - waiting;
			waiting = undefined;
		};
		const begin = () => {
			if (!args[1].aborted) waiting = this.now();
		};
		const scope: Context = {
			run: this,
			request,
			source,
			pause() {
				if (waiting === undefined) return;
				stop();
				return begin;
			},
		};
		args[1].addEventListener("abort", stop, { once: true });
		try {
			const stream = context().run(scope, () => model(...args));
			const replies = stream[Symbol.asyncIterator]();
			let done = false;
			try {
				for (;;) {
					const next = await context().run(scope, () => replies.next());
					stop();
					if (next.done) {
						done = true;
						if (
							request.result === "interrupted" &&
							!args[1].aborted &&
							version === this.revision
						)
							request.result = "failed";
						break;
					}
					const reply = next.value;
					if (
						!args[1].aborted &&
						version === this.revision &&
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
					begin();
				}
			} finally {
				if (!done) await context().run(scope, () => replies.return?.());
			}
		} catch (error) {
			request.result =
				args[1].aborted || version !== this.revision ? "interrupted" : "failed";
			throw error;
		} finally {
			args[1].removeEventListener("abort", stop);
			stop();
			this.checkpoint();
			resume?.();
		}
	}

	async correct(
		action: () => string | undefined | Promise<string | undefined>,
		signal: AbortSignal,
	) {
		const correction = this.request("correction");
		const start = this.now();
		let answer: string | undefined;
		try {
			answer = await context().run(
				{ run: this, request: correction, source: "correction" },
				action,
			);
			return answer;
		} finally {
			if (this.data.requests.includes(correction)) {
				correction.result = signal.aborted
					? "interrupted"
					: typeof answer === "string" && answer.trim()
						? "answer"
						: "failed";
				correction.wait = this.now() - start;
				this.checkpoint();
			}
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
				this.register(event.runId, event.calls);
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
				this.register(event.runId, event.pending);
				break;
			case "accepted":
				delete this.data.pending;
				this.data.accepted = this.now() - this.start;
				for (const result of event.results) this.verified(result);
				break;
			case "cancelled":
			case "candidate":
				this.end = this.now();
				break;
		}
		this.checkpoint();
	}

	private register(runId: string, calls: ToolRequest["call"][]) {
		for (const [i, call] of calls.entries())
			this.operations.set(JSON.stringify([runId, call.id]), this.batch[i]);
	}

	private operation(request: ToolRequest) {
		return this.operations.get(
			JSON.stringify([request.runId, request.call.id]),
		);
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

	verified(result: ToolResult, value: "read" | "command" = "read") {
		const operation = this.operation(result);
		if (
			!operation ||
			operation.outcome === "effect" ||
			operation.outcome === "command"
		)
			return;
		const { kind } = result.outcome;
		if (!operation.file) {
			const file = fileMeasurement(result);
			if (file) operation.file = file;
		}
		if (kind !== "value" || operation.confirmation === undefined)
			operation.outcome = kind === "value" ? value : kind;
	}

	confirmation(index: number, occurred: boolean, request?: ToolRequest) {
		const operation = request ? this.operation(request) : this.batch[index];
		if (operation) operation.confirmation = occurred;
	}

	recoveryReply(
		index: number,
		source: Operation["recovery"],
		request?: ToolRequest,
	) {
		const operation = request ? this.operation(request) : this.batch[index];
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

	partial() {
		this.data.partial = true;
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
