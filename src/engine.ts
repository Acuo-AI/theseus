import { randomUUID } from "node:crypto";
import { protocolVersion } from "./index.ts";
import {
	pendingProjection,
	preferenceMessages,
	projectMessages,
} from "./preferences.ts";
import {
	copyContext,
	filePresentation,
	historySource,
	inheritHistory,
	provideReads,
	unavailableFile,
} from "./file-evidence.ts";
import {
	appendResults,
	begin,
	checkedCall,
	ensure,
	handoff,
	messages,
	planSummary,
	summaryInputs,
	restore,
	visibleMessages,
} from "./engine-history.ts";
import type {
	Engine,
	Model,
	ModelContext,
	ModelMessage,
	ModelReply,
	Proposal,
	RunState,
	Tool,
	Turn,
} from "./index.js";

type Budget = { contextTokens: number; outputTokens: number };
type Context = Pick<ModelContext, "history" | "preferences" | "temporary"> & {
	instructions?: string;
};
export type EngineOptions = Budget & {
	context?(turn: Turn, signal: AbortSignal): Context | Promise<Context>;
};

export function modelMessages(
	turn: Pick<Turn, "results">,
	{
		messages,
		history,
		preferences,
		temporary,
		purpose,
	}: Pick<
		ModelContext,
		"messages" | "history" | "preferences" | "temporary" | "purpose"
	>,
) {
	const result = structuredClone(messages);
	const effects = new Set(
		turn.results
			.filter(({ outcome }) => outcome.kind === "effect")
			.map(({ call }) => call.id),
	);
	for (const message of result) {
		delete message.reasoning;
		if (
			message.role === "tool" &&
			message.callId &&
			effects.has(message.callId)
		)
			message.content = JSON.stringify({ kind: "effect" });
	}
	if (purpose === "compaction") return result;
	const { stable, transient } = preferenceMessages({ preferences, temporary });
	let start = 0;
	while (result[start]?.role === "system") start++;
	result.splice(start, 0, ...stable);
	if (history?.length) {
		result.splice(start + stable.length, 0, ...structuredClone(history));
		const used = new Set<string>();
		const aliases = new Map<string, string>();
		let next = 1;
		for (const message of result) {
			for (const call of message.calls ?? []) {
				const original = call.id;
				while (used.has(call.id)) call.id = `call_${next++}`;
				used.add(call.id);
				aliases.set(original, call.id);
			}
			if (message.callId)
				message.callId = aliases.get(message.callId) ?? message.callId;
		}
	}
	result.push(...transient);
	return result;
}

function request(
	turn: Turn,
	model: Model,
	signal: AbortSignal,
	budget: Budget,
	messages: ModelMessage[],
	tools: Tool[],
	compact: boolean,
	context?: Context,
	project?: (text: string) => string,
) {
	signal.throwIfAborted();
	const keep = new Set(
		turn.results
			.filter(({ outcome }) => outcome.kind !== "value")
			.map(({ call }) => call.id),
	);
	messages = visibleMessages(messages, turn.tools, keep);
	const active = new Set(messages.map((m) => m.callId));
	const projected = structuredClone({
		...turn,
		tools: tools.map(({ name, description, schema }) => ({
			name,
			description,
			schema,
		})),
		results: turn.results.filter((r) => active.has(r.call.id)),
	});
	if (project) {
		projected.input = project(projected.input);
		messages = projectMessages(messages, project);
	}
	return model(projected, signal, {
		...budget,
		messages,
		...(context?.history && {
			history: inheritHistory(
				context.history,
				visibleMessages(context.history, turn.tools),
			),
		}),
		...(context?.preferences && { preferences: context.preferences }),
		...(context?.temporary && { temporary: context.temporary }),
		purpose: compact ? "compaction" : "conversation",
		toolChoice: compact ? "none" : "auto",
	});
}

const instruction = [
	"You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.",
	"",
	'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section, never drop a section.',
	"",
	"## Primary Request and Intent",
	"- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
	"",
	"## Key Technical Concepts",
	"- [technologies, frameworks, patterns, and conventions in play]",
	"",
	"## Files and Code",
	"- [exact path: why it matters, key changes or snippets]",
	"",
	"## Errors and Fixes",
	"- [error: how it was resolved, plus any related user feedback]",
	"",
	"## Pending Jobs",
	"- [explicitly requested work not yet completed]",
	"",
	"## Current Work",
	"- [precisely what was in progress at this checkpoint]",
	"",
	"## Next Step",
	'- [the single next action, directly in line with the most recent request, or "(none)"]',
	"",
	"## Critical Context",
	"- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]",
	"",
	"Rules:",
	"- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.",
	"- Capture user feedback and explicit instructions faithfully, especially corrections.",
	"- Do NOT mention this summarization request or that the context was compacted.",
	"- Output only the checkpoint text: do not call any tool or take any other action.",
	`- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.`,
].join("\n");

async function summaryText(
	replies: AsyncIterable<ModelReply>,
	signal: AbortSignal,
) {
	let text: string | undefined;
	for await (const reply of replies) {
		signal.throwIfAborted();
		ensure(
			!reply.truncated && !("calls" in reply) && text === undefined,
			"Incomplete summary",
		);
		if (reply.kind === "progress") continue;
		ensure(
			reply.kind === "candidate" &&
				typeof reply.text === "string" &&
				reply.text.trim(),
			"Missing summary",
		);
		text = reply.text;
	}
	signal.throwIfAborted();
	ensure(text !== undefined, "Missing summary");
	return text;
}

type Response = Exclude<ModelReply, { kind: "progress" }>;

function terminal(reply: ModelReply): Response {
	if (reply.truncated) return { kind: "candidate", text: "", truncated: true };
	ensure(
		(reply.text === undefined || typeof reply.text === "string") &&
			(reply.reasoning === undefined || typeof reply.reasoning === "string"),
		"Invalid model response",
	);

	if (reply.kind === "candidate") {
		ensure(!("calls" in reply), "Invalid model response");
		return { kind: "candidate", text: reply.text };
	}
	ensure(
		reply.kind === "calls" && Array.isArray(reply.calls) && reply.calls.length,
		"Missing tool calls",
	);
	const ids = new Set<string>();
	const calls = reply.calls.map(({ id, name, arguments: args }) => {
		ensure(
			typeof id === "string" &&
				id.trim() &&
				!ids.has(id) &&
				typeof name === "string" &&
				name.trim(),
			"Invalid tool identity",
		);
		ids.add(id);
		return checkedCall({ id, name, arguments: args });
	});

	return { kind: "calls", calls, text: reply.text, reasoning: reply.reasoning };
}

async function* conversation(
	run: () => AsyncIterable<ModelReply>,
	signal: AbortSignal,
	stop: AbortController,
): AsyncGenerator<Proposal, Response> {
	try {
		signal.throwIfAborted();
		for await (const reply of run()) {
			signal.throwIfAborted();
			if (reply.kind !== "progress" || reply.truncated) return terminal(reply);
			let resumed = false;
			try {
				yield { kind: "progress", text: reply.text };
				resumed = true;
			} finally {
				if (!resumed) stop.abort();
			}
			signal.throwIfAborted();
		}
		throw new Error("Missing model response");
	} catch {
		signal.throwIfAborted();
		throw new Error("Model turn failed");
	}
}

export function createEngine({
	contextTokens,
	outputTokens,
	context,
}: EngineOptions): Engine {
	ensure(
		Number.isSafeInteger(contextTokens) &&
			Number.isSafeInteger(outputTokens) &&
			outputTokens > 0 &&
			contextTokens > outputTokens,
		"Provide a context window larger than the positive output budget",
	);
	const budget = { contextTokens, outputTokens };
	const engine: Engine = async function* (turn, model, signal, session) {
		ensure(session, "Run this engine through the harness");
		const stop = new AbortController();
		const active = AbortSignal.any([signal, stop.signal]);
		try {
			active.throwIfAborted();
			const { history, pending } = restore(turn, session.checkpoint);
			appendResults(history, pending, turn.results);
			const files = filePresentation(session);
			if (files && (files.active.size || files.expiry.size))
				for (const id of summaryInputs(history, files.expiry))
					if (files.active.has(id)) files.inputs.add(id);
			const original = turn;
			let supplied: Context | undefined;
			let project: ReturnType<typeof pendingProjection>;
			let valid = !session.checkHistory;
			async function refresh() {
				if (!context) return;
				const source = await context(structuredClone(original), active);
				supplied = copyContext(source);
				if (session?.checkHistory)
					valid = await session.checkHistory(supplied.history);
				active.throwIfAborted();
				project = pendingProjection(
					original.runId,
					source.preferences,
					source.history,
				);
				turn = {
					...original,
					instructions: supplied.instructions ?? original.instructions,
				};
			}
			if (context) await refresh();
			else if (session.checkHistory) valid = await session.checkHistory();
			for (let pass = 0; valid && pass < 2; pass++) {
				const plan = planSummary(
					history,
					turn,
					contextTokens,
					outputTokens,
					session.additionalInput?.length
						? {
								...supplied,
								temporary: [
									...(supplied?.temporary ?? []),
									...session.additionalInput,
								],
							}
						: supplied,
				);
				if (!plan) break;
				plan.messages.push({ role: "user", content: instruction });
				const before = turn.instructions;
				let summary: string;
				try {
					const replies = request(
						turn,
						model,
						active,
						budget,
						plan.messages,
						plan.tools,
						true,
						undefined,
						project,
					);
					summary = await summaryText(replies, active);
				} catch {
					active.throwIfAborted();
					if (context) await refresh();
					break;
				}
				if (context) await refresh();
				if (before !== turn.instructions || !plan.replace(summary)) break;
			}
			if (!valid) {
				yield { kind: "candidate", text: unavailableFile };
				return;
			}
			begin(history, turn, outputTokens);
			const reply = yield* conversation(
				() =>
					request(
						turn,
						model,
						active,
						budget,
						messages(history, turn),
						turn.tools,
						false,
						supplied,
						project,
					),
				active,
				stop,
			);
			active.throwIfAborted();
			ensure(!reply.truncated, "Model response cut short");
			if (reply.kind === "candidate") {
				ensure(reply.text?.trim(), "Incomplete model response");
				yield { kind: "candidate", text: reply.text };
				return;
			}
			const { calls } = reply;
			const saved = handoff(history, turn, calls, reply.text, reply.reasoning);

			if (reply.text) yield { kind: "progress", text: reply.text };
			active.throwIfAborted();
			session.save(saved);
			yield { kind: "calls", calls };
		} finally {
			stop.abort();
		}
	};
	if (context)
		provideReads(engine, async (turn, signal) =>
			historySource((await context(structuredClone(turn), signal)).history),
		);
	engine.validate = (saved: RunState) => {
		restore(saved, saved.checkpoint, saved.pending);
	};
	engine.compaction = (model) => ({
		...budget,
		async summarize(messages, signal) {
			signal.throwIfAborted();
			const turn: Turn = {
				version: protocolVersion,
				runId: randomUUID(),
				input: messages.at(-1)?.content ?? "",
				instructions: "",
				tools: [],
				results: [],
			};
			const replies = model(turn, signal, {
				...budget,
				messages: structuredClone(messages),
				purpose: "compaction",
				toolChoice: "none",
			});
			return summaryText(replies, signal);
		},
	});
	return engine;
}
