import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { checkAccess, editBytes, saveFile } from "./file-edits.ts";
import {
	currentFile,
	guardedRefresh,
	rememberTarget,
	readEvidence,
	selectedFile,
	selectionSchema,
} from "./file-evidence.ts";
import {
	errors,
	failure,
	FileError,
	fileSpace,
	type FileScope,
	type FileTarget,
} from "./file-paths.ts";
import { fileRecords } from "./file-records.ts";
import type { Json, Tool, ToolCall, ToolResult } from "./index.js";
import type { ManagedTool } from "./permissions.js";
import type { ToolSettings } from "./tool-settings.js";
import type { ToolRequest } from "./tools.js";

const operations = {
	list_directory: [
		"List a folder",
		"List the entries in a project folder. Use . for the current folder.",
	],
	inspect_path: [
		"Inspect a file or folder",
		"Get the type and size of a project path.",
	],
	read_file: [
		"Read a file",
		"Read a project text file. Keep the version for edits. Select full, a line range (from 1, inclusive, omit to for one line), an evenly spaced sample or count lines containing literal text. For follow-ups reuse source.path and source.reference. Verify missing or ambiguous details before answering. Samples don’t establish totals.",
	],
	create_file: [
		"Create a file",
		"Create a new text file in an existing project folder. Existing files are preserved.",
	],
	edit_file: [
		"Edit a file",
		"Replace one unique passage in a project text file. Use the exact old text, or an empty string for an empty file. Include the version from the latest read.",
	],
};

export type FileOperation = keyof typeof operations;
export function projectRead(name: string) {
	return (
		name === "list_directory" || name === "inspect_path" || name === "read_file"
	);
}
type Access = ReturnType<ManagedTool["access"]>;
type Options = FileScope & {
	access?(operation: FileOperation, target?: string): Access;
	previousRuns?(runId: string): string[];
	settings?: ToolSettings;
	worker?: string;
};

function definition(name: FileOperation): Tool {
	const properties: Record<string, Json> = {
		path: { type: "string", minLength: 1, title: "Path" },
	};
	const required = ["path"];
	if (name === "read_file") {
		properties.select = structuredClone(selectionSchema);
		properties.reference = {
			type: "string",
			pattern: "^[a-f0-9]{64}$",
			writeOnly: true,
		};
	}
	if (name === "create_file") {
		properties.content = { type: "string", writeOnly: true };
		required.push("content");
	}
	if (name === "edit_file") {
		properties.oldText = { type: "string", writeOnly: true };
		properties.newText = { type: "string", writeOnly: true };
		properties.version = {
			type: "string",
			pattern: "^[a-f0-9]{64}$",
			writeOnly: true,
		};
		required.push("oldText", "newText");
	}
	return {
		name,
		description: operations[name][1],
		schema: {
			type: "object",
			properties,
			required,
			additionalProperties: false,
		},
	};
}

export function fileTitle(tool: Tool) {
	if (!Object.hasOwn(operations, tool.name)) return;
	const name = tool.name as FileOperation;
	if (isDeepStrictEqual(tool, definition(name))) return operations[name][0];
}

function quote(value: Json) {
	return JSON.stringify(value).replace(
		/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
		(character) =>
			`\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

function describe(
	name: FileOperation,
	request: ToolRequest,
	selection: FileTarget | FileError,
) {
	const args = request.call.arguments;
	const target = quote(
		selection instanceof FileError ? args.path : selection.name,
	);
	switch (name) {
		case "create_file":
			return `Create ${target}?\nContents ${quote(args.content)}`;
		case "edit_file":
			return `Edit ${target}?\nReplace ${quote(args.oldText)}\nWith ${quote(args.newText)}`;
		case "list_directory":
			return `List the contents of ${target}?`;
		case "read_file":
			return `Read ${target}?`;
		case "inspect_path":
			return `Inspect ${target}?`;
	}
}

export function fileDiagnostic(result: ToolResult) {
	const { outcome, call } = result;
	if (
		Object.hasOwn(operations, call.name) &&
		outcome.kind === "failed" &&
		Object.values(errors).includes(outcome.reason)
	)
		return outcome.reason;
}

function locate(
	space: ReturnType<typeof fileSpace>,
	call: ToolCall,
	creating = call.name === "create_file",
) {
	try {
		return space.locate(
			String(call.arguments.path),
			creating ? "create" : "existing",
		);
	} catch (error) {
		return failure(error);
	}
}

export function fileActivity(scope: Options) {
	const space = fileSpace(scope);
	const records = fileRecords(space.root, space.directory, scope.previousRuns);
	return {
		propose(runId: string, calls: readonly ToolCall[]) {
			for (const call of calls) {
				if (call.name !== "edit_file" && call.name !== "create_file") continue;
				const file = locate(space, call);
				const target =
					call.name === "edit_file" &&
					file instanceof FileError &&
					file.message === errors.missing
						? locate(space, call, true)
						: file;
				records.propose({ runId, call }, file, target);
			}
		},
		attached: records.attached,
		attachmentCount: records.attachmentCount,
		passage: records.passage,
	};
}

export function fileTools({
	access = () => "ask",
	previousRuns,
	settings,
	worker,
	...scope
}: Options = {}): ManagedTool[] {
	const space = fileSpace(scope);
	const records = fileRecords(space.root, space.directory, previousRuns, {
		scope(request) {
			if (request.call.name !== "read_file") return;
			const target = locate(space, request.call);
			const policy = settings?.read("read_file");
			const decision = access(
				"read_file",
				target instanceof FileError ? undefined : target.target,
			);
			if (
				!worker &&
				!selectedFile(request.call) &&
				decision === "allowed" &&
				!policy?.revision
			)
				return;
			return { worker, access: JSON.stringify([decision, policy?.revision]) };
		},
		current(result, retired, matches) {
			if (result.outcome.kind !== "value" || result.call.name !== "read_file")
				return true;
			try {
				const file = locate(space, result.call);
				if (file instanceof FileError || (matches && !matches(file)))
					return false;
				const policy = settings?.read("read_file");
				if (
					access("read_file") === "denied" ||
					access("read_file", file.target) === "denied" ||
					policy?.mode === "revoke" ||
					settings?.denied(result)
				)
					return false;
				if (
					!currentFile(file, result.outcome.value, retired) &&
					!guardedRefresh(result.call, (next) => {
						const requested = locate(space, next);
						return (
							!(requested instanceof FileError) &&
							requested.target === file.target
						);
					})
				)
					return false;
				rememberTarget(result.call, file.name);
				return true;
			} catch {
				return false;
			}
		},
	});

	function list(target: FileTarget) {
		if (target.type !== "directory") throw new FileError(errors.folder);
		const entries = [];
		for (const bytes of readdirSync(target.target, { encoding: "buffer" })) {
			const name = bytes.toString("utf8");
			if (!Buffer.from(name).equals(bytes)) throw new FileError(errors.text);
			try {
				const entry = space.locate(join(target.target, name));
				if (access("list_directory", entry.target) !== "denied")
					entries.push({ name, type: entry.type });
			} catch (error) {
				if (![errors.denied, errors.missing].includes(failure(error).message))
					throw error;
			}
		}
		return entries.sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
		);
	}

	function managed(name: FileOperation): ManagedTool {
		const selected = new WeakMap<ToolRequest, FileTarget | FileError>();
		function selection(request: ToolRequest) {
			let saved = selected.get(request);
			if (!saved) {
				saved = locate(space, request.call);
				selected.set(request, saved);
			}
			return saved;
		}

		return {
			title: operations[name][0],
			access(request) {
				if (!request) return access(name);
				const target = selection(request);
				if (target instanceof FileError)
					return target.message === errors.denied ? "denied" : access(name);
				return access(name, target.target);
			},
			describe: (request) => describe(name, request, selection(request)),
			handler: {
				tool: definition(name),
				authorize(request, signal) {
					const target = selection(request);
					if (name === "edit_file" || name === "create_file")
						records.propose(request, target);
					return signal;
				},
				execute(request, context) {
					const target = selection(request);
					return records.perform(request, target, async () => {
						try {
							checkAccess(context);
							if (target instanceof FileError) throw target;
							target.current();
							if (name === "create_file" || name === "edit_file") {
								const { bytes, passage } = editBytes(
									target,
									request.call.arguments,
								);
								const { receipt, verified } = await saveFile(
									target,
									bytes,
									context,
									(path) =>
										space.locate(path ?? String(request.call.arguments.path)),
								);
								return {
									outcome: { kind: "effect", receipt },
									verified,
									passage,
								};
							}
							let value: Json;
							if (name === "list_directory") value = list(target);
							else if (name === "inspect_path")
								value = {
									path: target.name,
									type: target.type,
									...(target.type === "file"
										? { bytes: Number(target.info?.size) }
										: {}),
								};
							else value = readEvidence(target, request.call.arguments);
							checkAccess(context);
							target.current();
							return {
								outcome: { kind: "value", value },
								verified: name === "read_file" ? target : undefined,
							};
						} catch (error) {
							const reason = failure(error).message;
							return {
								outcome: {
									kind: reason === errors.denied ? "denied" : "failed",
									reason,
								},
							};
						}
					});
				},
			},
			read: records.read,
			verifyResult: records.verifyResult,
		};
	}

	return (Object.keys(operations) as FileOperation[]).map(managed);
}
