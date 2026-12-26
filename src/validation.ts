import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { isDeepStrictEqual } from "node:util";
import type { Host, HostRequest } from "./host.js";
import type { Turn, ToolCall, Store, Event } from "./index.js";

export function fields(value: unknown) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function identifier(value: unknown) {
	return typeof value === "string" && value.trim().length > 0;
}

type Batch = Pick<Turn, "tools" | "results">;

export const harnessStores = new WeakMap<Host["harness"], Store>();

export async function completionEvidence(
	host: Host,
	request: HostRequest,
	event: Event,
) {
	const results: Turn["results"] = [];
	let input = request.kind === "start" ? request.input : undefined;
	let unconfirmed = false;
	if (request.kind === "resume") {
		const store = host.store ?? harnessStores.get(host.harness);
		const saved = await store?.load(request.runId);
		if (
			saved?.runId === request.runId &&
			saved.revision === event.revision &&
			event.kind === "resumed"
		) {
			input = saved.input;
			results.push(...structuredClone(saved.results));
		} else unconfirmed = !!store || !!host.expectedEffects;
	}
	return {
		results,
		expected: structuredClone(
			input === undefined ? [] : (host.expectedEffects?.(input) ?? []),
		),
		unconfirmed,
	};
}

export function checkCompletion(
	results: Turn["results"],
	expected: Pick<ToolCall, "name" | "arguments">[],
) {
	const changes = results.filter((result) => result.outcome.kind === "effect");
	const effects = changes.length;
	const missing = expected.some((expectedCall) => {
		const found = changes.findIndex(
			({ call }) =>
				call.name === expectedCall.name &&
				isDeepStrictEqual(call.arguments, expectedCall.arguments),
		);
		if (found < 0) return true;
		changes.splice(found, 1);
		return false;
	});
	return {
		effects,
		missing,
		denied: results.some((result) => result.outcome.kind === "denied"),
		failed: results.some((result) => result.outcome.kind === "failed"),
	};
}

export function validateBatch(state: Batch, calls: ToolCall[]) {
	try {
		return validCalls(state, calls);
	} catch {
		return false;
	}
}

function validCalls(state: Batch, calls: ToolCall[]) {
	if (
		!calls.length ||
		!Array.isArray(state.results) ||
		!Array.isArray(state.tools)
	)
		return false;
	const names = new Map(state.tools.map((tool) => [tool.name, tool]));
	if (names.size !== state.tools.length) return false;
	const ids = new Set(state.results.map((result) => result.call.id));
	if (ids.size !== state.results.length) return false;
	const schemas = new Map<string, (data: unknown) => boolean>();
	for (const call of calls) {
		const tool = names.get(call.name);
		if (
			!tool ||
			!identifier(call.id) ||
			!identifier(call.name) ||
			ids.has(call.id) ||
			!fields(call.arguments) ||
			Object.keys(call).length !== 3
		)
			return false;
		ids.add(call.id);
		let validate = schemas.get(tool.name);
		if (!validate) {
			const { schema } = tool;
			if (!fields(schema) || schema.$async) return false;
			const Validator =
				schema.$schema === "https://json-schema.org/draft/2020-12/schema"
					? Ajv2020
					: schema.$schema === "https://json-schema.org/draft/2019-09/schema"
						? Ajv2019
						: Ajv;
			const validator = new Validator({
				formats: fullFormats,
				ownProperties: true,
				logger: false,
			});
			const check = validator.compile(schema);
			validate = (data) => check(data) === true;
			schemas.set(tool.name, validate);
		}
		if (!validate(call.arguments)) return false;
	}
	return true;
}
