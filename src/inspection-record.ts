import { z } from "zod";

const ms = z.number().nonnegative();
const count = z.int().nonnegative();
const tokens = count.optional();

const usage = z.object({
	inputTokens: tokens,
	outputTokens: tokens,
	totalTokens: tokens,
	cachedTokens: tokens,
	cacheWriteTokens: tokens,
	uncachedTokens: tokens,
	reasoningTokens: tokens,
	cost: ms.optional(),
});

const request = z.object({
	purpose: z.enum(["conversation", "summary", "correction", "revision"]),
	result: z.enum(["interrupted", "failed", "answer", "calls"]),
	modelCalled: z.boolean().optional(),
	proposals: tokens,
	wait: ms,
	usage: usage.optional(),
});

const operation = z.object({
	permission: z.enum(["needed", "allowed", "denied", "revoked"]).optional(),
	attempts: count,
	confirmation: z.boolean().optional(),
	outcome: z.enum(["read", "command", "effect", "denied", "failed"]).optional(),
	firstFailure: z
		.enum([
			"missing",
			"unexpected",
			"error",
			"failed",
			"interrupted",
			"authorization",
		])
		.optional(),
	recovery: z.enum(["receipt", "lookup"]).optional(),
});

export const record = z.object({
	outcome: z.enum([
		"answered",
		"interrupted",
		"failed",
		"cancelled",
		"needs_approval",
		"denied",
		"unresolved",
	]),
	requests: z.array(request),
	tools: z.array(operation),
	resumes: count,
	corrections: count.optional(),
	queued: z.boolean().optional(),
	revising: z.boolean().optional(),
	elapsed: ms,
	toolWait: ms,
	verification: ms,
	reply: ms.optional(),
	accepted: ms.optional(),
	evidence: z
		.enum([
			"supported",
			"corrected",
			"fallback",
			"conflict",
			"missing",
			"unconfirmed",
		])
		.optional(),
	partial: z.boolean().optional(),
	earlierUnmeasured: z.boolean().optional(),
	pending: count.optional(),
	notebook: z.object({ lines: count, repeats: count }).optional(),
});

export type Usage = z.infer<typeof usage>;
export type Measurement = z.infer<typeof record>;
export type Request = z.infer<typeof request>;
export type Operation = z.infer<typeof operation>;
