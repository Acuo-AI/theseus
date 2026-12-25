import { randomUUID } from "node:crypto";
import { protocolVersion } from "./index.ts";
import {
	appendResults,
	begin,
	checkedCall,
	ensure,
	handoff,
	messages,
	planSummary,
	restore,
} from "./engine-history.ts";
import type {
	Engine,
	Model,
	ModelMessage,
	ModelReply,
	Proposal,
	RunState,
	Tool,
	Turn,
} from "./index.js";

export type EngineOptions = { contextTokens: number; outputTokens: number };

function request(
	turn: Turn,
	model: Model,
	signal: AbortSignal,
	budget: EngineOptions,
	messages: ModelMessage[],
	tools: Tool[],
	compact: boolean,
) {
	signal.throwIfAborted();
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
	return model(projected, signal, {
		...budget,
		messages,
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
			for (let pass = 0; pass < 2; pass++) {
				const plan = planSummary(history, turn, contextTokens, outputTokens);
				if (!plan) break;
				plan.messages.push({ role: "user", content: instruction });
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
					);
					summary = await summaryText(replies, active);
				} catch {
					active.throwIfAborted();
					break;
				}
				if (!plan.replace(summary)) break;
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
