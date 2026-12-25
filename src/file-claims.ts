import { resolve } from "node:path";
import { projectRoot } from "./file-paths.ts";
import type { ToolCall, ToolResult } from "./index.js";

const operations = {
	create_file: ["created", "generated"],
	edit_file: [
		"edited",
		"updated",
		"changed",
		"modified",
		"appended",
		"replaced",
	],
	either: ["wrote", "written", "saved", "added"],
};
const verbs = Object.values(operations).flat();
const markers = [...verbs, "done"];
const completion = new RegExp(`\\b(?:${markers.join("|")})\\b`, "i");
const action = `(${verbs.join("|")})`;
const separator = new RegExp(
	`\\n|(?<=[.!?])\\s+|(?:[,;:]\\s+|\\s+and\\s+)(?=(?:(?:I|we)(?:['’]ve| have)?|${verbs.join("|")})\\s)`,
	"i",
);
const active = new RegExp(
	"^(?:(?:done|yes|sure)[,:!]?\\s+)?(?:(?:I|we)(?:['’]ve| have)?\\s+)?(?:(?:just|now|already|successfully)\\s+)*" +
		action +
		"\\s+(.+)$",
	"i",
);
const passive = new RegExp(
	"^(.+?)\\s+(?:has been|was|is|have been|were)\\s+(?:(?:just|now|successfully)\\s+)*" +
		action +
		"(?=[.!]|$|\\s+(?:successfully|as requested|with|from|to|for)\\b)(.*)$",
	"i",
);
const history =
	/\b(?:was|were)\s+(?:created|generated|written|saved)\s+with\b/i;
const file =
	/^(?:(?:a|an|the|your|new|requested|existing|updated)\s+)*(?:file|document)\b(?:\s+(?:called|named))?[\s:]*/i;

const locationPhrase =
	/\s+(?:in|inside|within)\s+(.+?)(?=\s+(?:from|to|with)\s+|$)/i;
const changesText = /^(?:changed|replaced|edited|updated|modified)$/;

type Replacement = { before?: string; after: string };

function targetOf(clean: string, verb: string) {
	const location = locationPhrase.exec(clean)?.[1];
	const subject = changesText.test(verb)
		? clean.split(/\s+(?:from|to|with)\s+/i, 1)[0]
		: clean;
	const labels = subject.split(/\s+(?:to|in|inside|within|into|at|as)\s+/i);
	if (location && operations.edit_file.includes(verb)) labels.unshift(location);
	const direct = /^(?:created|generated|edited|saved|updated|modified)$/.test(
		verb,
	);
	let implicit: string | undefined;
	for (const phrase of labels) {
		const label = phrase.replace(file, "").trim();
		if (
			file.test(phrase) &&
			(!label || /^(?:with|for|successfully|using)\b/i.test(label))
		) {
			if (phrase === location) return "";
			implicit = "";
			continue;
		}
		const title = label.replace(
			/^(?:(?:a|an|the|your|new|requested|existing)\s+)+/i,
			"",
		);
		const quoted = /^["'“‘\x60]([^"'“”‘’\x60]+)["'”’\x60]/u.exec(title)?.[1];
		const bare =
			/^(?:[A-Z][A-Z0-9_-]+|[A-Z][a-zA-Z]+file)(?=$|\s+(?:file|with|for you|as requested)\b)/.exec(
				title,
			)?.[0];
		const plain =
			/^[^<>"'“”‘’\x60,!?\n]+?\.[\p{L}][\p{L}\p{N}_-]*(?=\s|$|[,!])/u.exec(
				label,
			)?.[0];
		const path = quoted ?? plain ?? bare ?? label.split(/\s+/, 1)[0];
		if (
			!path ||
			/https?:\/\//i.test(path) ||
			/^(?:if|when|whether|once|before|after|until|how)\s|\s(?:about|of|using|for|like|from)\s/i.test(
				path,
			)
		)
			continue;
		const code =
			quoted &&
			title.startsWith("\x60") &&
			!/^\S+\s+(?:with|to)\s+/i.test(clean);
		const named = (quoted || bare) && (direct || phrase === location || code);
		if (
			named ||
			/[\\/]|^\.|[^\s.]\.\p{L}/u.test(path) ||
			(file.test(phrase) && (quoted || label === path))
		)
			return path.replaceAll("\0", " ");
	}
	return implicit;
}

function literal(value: string) {
	return value.replace(/^["'“‘\x60]|["'”’\x60]$/gu, "").replaceAll("\0", " ");
}

function replacement(object: string, verb: string): Replacement | undefined {
	if (!changesText.test(verb)) return;
	const text = object
		.replace(locationPhrase, "")
		.replace(/\s+(?:as requested|for you|successfully)$/i, "");
	const pair =
		/\bfrom\s+(.+?)\s+to\s+(.+)$/i.exec(text) ??
		(/^(?:changed|replaced)$/.test(verb) && locationPhrase.test(object)
			? /^(\S+)\s+(?:with|to)\s+(.+)$/i.exec(text)
			: null);
	if (pair) return { before: literal(pair[1]), after: literal(pair[2]) };
	const value = /\s+(?:to|with)\s+(?:read\s+|say\s+)?(\S+)$/i.exec(text)?.[1];
	if (value && !/^[a-z]+$/.test(value)) return { after: literal(value) };
}

function matchesReplacement(call: ToolCall, change?: Replacement) {
	if (!change) return true;
	const { oldText, newText } = call.arguments;
	if (typeof oldText !== "string" || typeof newText !== "string") return false;
	const { before, after } = change;
	if (before === undefined)
		return (
			newText === after || (newText.includes(after) && !oldText.includes(after))
		);
	if (oldText === before) return newText === after;
	return (
		oldText.includes(before) && oldText.replace(before, () => after) === newText
	);
}

function claims(text: string) {
	const quoted =
		/"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|(?<!\w)'[^'\n]*'|\x60[^\x60\n]*\x60/g;
	const sentences = text
		.replace(/\x60\x60\x60[\s\S]*?\x60\x60\x60|~~~[\s\S]*?~~~|^\s*>.*$/gm, "")
		.replace(quoted, (quote) => quote.replaceAll(" ", "\0"))
		.replaceAll("**", "")
		.split(separator);
	const claimed = [];
	for (const sentence of sentences) {
		const statement = sentence.trim().replace(/^[-*]\s+/, "");
		if (!statement || statement.endsWith("?")) continue;
		const first = active.exec(statement);
		if (
			!first &&
			history.test(statement) &&
			!/\b(?:as requested|successfully|for you)\b/i.test(statement)
		)
			continue;
		const second = first ? undefined : passive.exec(statement);
		const verb = (first?.[1] ?? second?.[2])?.toLowerCase();
		const object = first?.[2] ?? (second && second[1] + second[3]);
		if (!verb || !object) continue;
		for (const part of object.split(/,\s+|\s+and\s+/i)) {
			const clean = part.replace(/[.!]+$/u, "").trim();
			const target = targetOf(clean, verb);
			if (target !== undefined)
				claimed.push({ target, verb, change: replacement(clean, verb) });
		}
	}
	return claimed;
}

export function fileReview(project = process.cwd()) {
	const root = projectRoot(project);
	let pending = "";
	let held = false;
	function supported(answer: string, results: ToolResult[]) {
		return claims(answer).every(({ target, verb, change }) =>
			results.some(({ call, outcome }) => {
				if (
					outcome.kind !== "effect" ||
					(call.name !== "create_file" && call.name !== "edit_file")
				)
					return false;
				if (
					!operations.either.includes(verb) &&
					!operations[call.name].includes(verb)
				)
					return false;
				if (!matchesReplacement(call, change)) return false;
				return (
					!target ||
					[outcome.receipt.path, call.arguments.path].some(
						(path) =>
							typeof path === "string" &&
							resolve(root, path) === resolve(root, target),
					)
				);
			}),
		);
	}
	function progress(text: string) {
		if (held) return "";
		pending += text;
		if (completion.test(pending)) {
			held = true;
			return "";
		}
		const last = pending.match(/[a-z]+$/i)?.[0].toLowerCase();
		if (last && markers.some((verb) => verb.startsWith(last))) return "";
		const next = pending;
		pending = "";
		return next;
	}
	return {
		supported,
		progress,
		reset() {
			pending = "";
			held = false;
		},
	};
}
