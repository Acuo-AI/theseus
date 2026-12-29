import type {
	MaintenanceRecord,
	Measurement,
	Operation,
	Request,
	Usage,
} from "./inspection-record.js";

const outcomes = {
	answered: "Answered.",
	interrupted: "No final result has been recorded.",
	cancelled: "Stopped.",
	needs_approval: "Waiting for permission.",
	denied: "Permission was denied.",
	unresolved: "A requested result is still unconfirmed.",
	failed: "The request failed.",
};
const evidence = {
	supported: "The answer matched the supplied evidence.",
	corrected: "The revised answer matched the same evidence.",
	fallback:
		"The draft disagreed with the evidence. The answer used the verified facts.",
	conflict: "The available sources disagreed.",
	missing: "The sources didn't establish the requested fact.",
	unconfirmed: "The evidence didn't confirm the change.",
};
const failures = {
	missing: "reply missing",
	unexpected: "reply rejected",
	error: "operation failed",
	failed: "tool reported a failure",
	interrupted: "interrupted",
	authorization: "permission check failed",
};
const permissions = {
	allowed: "allowed",
	needed: "permission needed",
	denied: "permission denied",
	revoked: "permission withdrawn",
};
const results = {
	read: "verified read",
	command: "command completed",
	effect: "verified write",
	denied: "denied",
	failed: "tool reported a failure",
};

function count(value: number, label: string) {
	return `${value} ${label}${value === 1 ? "" : "s"}`;
}

function duration(value: number) {
	return `${Number(Math.max(0, value).toFixed(1))} ms`;
}

export function modelRequest(request: Request) {
	return (
		request.purpose !== "correction" ||
		(request.modelCalled ?? request.usage !== undefined)
	);
}

function purpose(request: Request) {
	const title =
		request.purpose === "summary"
			? "Summary"
			: request.purpose === "correction" || request.purpose === "revision"
				? "Correction"
				: "Conversation";
	const result =
		request.result === "calls"
			? count(request.proposals ?? 0, "tool proposal")
			: request.result === "answer"
				? request.purpose === "summary"
					? "completed"
					: "answer"
				: request.result;
	return `${title}  ${result}  ${duration(request.wait)}`;
}

function operation(tool: Operation, index: number) {
	const { file } = tool;
	return [
		`Tool ${index + 1}`,
		tool.permission && permissions[tool.permission],
		count(tool.attempts, "attempt"),
		tool.confirmation === undefined
			? undefined
			: tool.confirmation
				? "you confirmed it happened"
				: "you confirmed it didn't happen",
		tool.firstFailure && `first failure, ${failures[tool.firstFailure]}`,
		tool.recovery === "lookup"
			? "recovered by checking the service"
			: tool.recovery === "receipt"
				? "recovered from a saved receipt"
				: undefined,
		tool.outcome &&
		(tool.outcome !== "failed" || tool.firstFailure !== "failed") &&
		(tool.outcome !== "denied" ||
			tool.permission === "allowed" ||
			!tool.permission)
			? results[tool.outcome]
			: tool.attempts && !tool.outcome && tool.confirmation === undefined
				? "no verified result"
				: undefined,
		file &&
			(file.kind === "count"
				? `count across ${count(file.lines, "line")}`
				: file.kind === "full"
					? `whole file, ${count(file.lines, "line")}`
					: `${file.kind}, ${file.returned} of ${count(file.lines, "line")}`),
		file && `${count(file.bytes, "byte")} returned`,
	]
		.filter(Boolean)
		.join("  ");
}

export function reportedUsage(request: Pick<Request, "usage">): Usage {
	const counts = request.usage ?? {};
	const { totalTokens, inputTokens, outputTokens } = counts;
	if (
		totalTokens === undefined &&
		inputTokens !== undefined &&
		outputTokens !== undefined
	)
		return { ...counts, totalTokens: inputTokens + outputTokens };
	return counts;
}

function usage(requests: Pick<Request, "usage">[], partial: boolean) {
	if (!requests.length) return [];
	const amounts = requests.map(reportedUsage);
	function total(field: keyof Usage, label: string) {
		const supplied = amounts.flatMap((amount) => amount[field] ?? []);
		if (!supplied.length) return;
		const sum = supplied.reduce((a, b) => a + b, 0);
		if (!Number.isFinite(sum)) return;
		const amount =
			field === "cost"
				? `Cost ${Number(sum.toPrecision(15))}`
				: field === "totalTokens"
					? count(sum, "token")
					: `${sum} ${label}`;
		const coverage =
			supplied.length < requests.length || partial
				? ` (partial, ${supplied.length} of ${requests.length} recorded requests)`
				: "";
		return amount + coverage;
	}
	return [
		total("totalTokens", "") ?? "Tokens unknown",
		total("inputTokens", "input"),
		total("outputTokens", "output"),
		total("cachedTokens", "cached"),
		total("cacheWriteTokens", "written to cache"),
		total("uncachedTokens", "uncached"),
		total("reasoningTokens", "reasoning"),
		total("cost", "") ?? "Cost unknown",
	].filter(Boolean);
}

function charges(task: MaintenanceRecord): Pick<Request, "usage">[] {
	return task.usage
		? [{ usage: task.usage }]
		: task.requests.filter(modelRequest);
}

function maintenance(task: MaintenanceRecord) {
	const label = {
		title: "Title",
		summary: "Presentation summary",
		maintenance: "Maintenance",
	}[task.purpose];
	const owner =
		task.owner === "independent" ? "separate request" : "for this reply";
	const counts = charges(task);
	return [
		[
			label,
			owner,
			task.result ?? "completion unrecorded",
			task.end !== undefined && duration(task.end),
		]
			.filter(Boolean)
			.join("  "),
		...usage(counts, false),
	].join("  ");
}

export function describeUsage(records: Measurement[]) {
	if (!records.length)
		return "No usage has been recorded for this conversation.";
	const requests = records
		.flatMap((facts) => facts.requests)
		.filter(modelRequest);
	const tasks = records.flatMap((facts) => facts.maintenance ?? []);
	const all = [...requests, ...tasks.flatMap(charges)];
	const corrections = records.reduce(
		(n, facts) => n + (facts.corrections ?? 0),
		0,
	);
	const queued = records.filter((facts) => facts.queued).length;
	const summaries =
		requests.filter((item) => item.purpose === "summary").length +
		tasks
			.filter((task) => task.purpose === "summary")
			.reduce((sum, task) => sum + charges(task).length, 0);
	const partial =
		tasks.some((task) => !task.result) ||
		records.some((facts) => facts.partial || facts.earlierUnmeasured);
	return [
		count(all.length, "model request"),
		queued && count(queued, "queued request"),
		corrections && count(corrections, "user correction"),
		summaries && count(summaries, "summary request"),
		partial && "Some measurements are missing. Totals are partial.",
		...usage(all, partial),
	]
		.filter(Boolean)
		.join("\n");
}

export function describeRun(facts?: Measurement) {
	if (!facts) return "No measurements are available for this request.";
	const {
		tools,
		requests,
		reply,
		accepted,
		elapsed,
		verification,
		toolWait,
		notebook,
	} = facts;
	const model = requests.filter(modelRequest);
	const tasks = facts.maintenance ?? [];
	const all = [...model, ...tasks.flatMap(charges)];
	const complete =
		tasks.length && tasks.every((item) => item.end !== undefined);
	const modelWait = model.reduce((sum, request) => sum + request.wait, 0);
	const reads = tools.filter((tool) => tool.outcome === "read").length;
	const attempts = tools.reduce((sum, tool) => sum + tool.attempts, 0);
	const writes = tools.filter((tool) => tool.outcome === "effect").length;
	return [
		outcomes[facts.outcome],
		facts.queued && "Sent from the queue.",
		facts.corrections && count(facts.corrections, "user correction"),
		facts.evidence && evidence[facts.evidence],
		facts.resumes && `Resumed ${count(facts.resumes, "time")}.`,
		facts.partial && "Measurements are partial.",
		count(all.length, "model request"),
		...requests.map(purpose),
		tools.length &&
			[
				count(tools.length, "tool call"),
				count(attempts, "attempt"),
				count(reads, "read"),
				count(writes, "verified write"),
			].join("  "),
		...tools.map(operation),
		notebook &&
			`Notebook  ${count(notebook.lines, "line")}  ${count(notebook.repeats, "repeated write")}`,
		reply !== undefined && `Last tool reply ${duration(reply)}`,
		accepted !== undefined && `Results accepted ${duration(accepted)}`,
		facts.firstAnswer !== undefined &&
			`First useful answer ${duration(facts.firstAnswer)}`,
		facts.stableAnswer !== undefined &&
			`Stable answer ${duration(facts.stableAnswer)}`,
		reply !== undefined && `After the last reply ${duration(elapsed - reply)}`,
		`Total ${duration(elapsed)}`,
		[
			model.length && `Model wait ${duration(modelWait)}`,
			attempts && `Tool wait ${duration(toolWait)}`,
			tools.length && `Verification ${duration(verification)}`,
			`Host time ${duration(elapsed - modelWait - toolWait - verification)}`,
		]
			.filter(Boolean)
			.join("  "),
		...tasks.map(maintenance),
		complete &&
			`Maintenance finished ${duration(tasks.reduce((latest, item) => Math.max(latest, item.end ?? 0), 0))}`,
		...usage(all, !!facts.partial || (tasks.length > 0 && !complete)),
	]
		.filter(Boolean)
		.join("\n");
}
