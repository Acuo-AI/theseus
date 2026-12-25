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
	`(?:[,;:]\\s+|\\s+and\\s+)(?=(?:(?:I|we)(?:['’]ve| have)?|${verbs.join("|")})\\s)`,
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
	/^(?:(?:a|an|the|your|new|requested|existing|updated)\s+)*(?:file|document)(?=$|[\s:])(?:\s+(?:called|named)(?=$|[\s:]))?[\s:]*/i;

const locationPhrase =
	/\s+(?:in|inside|within)\s+(.+?)(?=\s+(?:from|to|with|so|now)\s+|$)/i;
const changesText = /^(?:changed|replaced|edited|updated|modified)$/;
const exchange = /^(?:changed|replaced)$/;
const quotedText =
	/"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|(?<!\w)'[^'\n]*'|\x60[^\x60\n]*\x60/g;
const number = /(?<![\w.:])[-+]?\d+(?:(?::\d{2}){1,2}|\.\d+)?(?!\w|[.:]\d)/g;
const explicitValue = new RegExp(`${quotedText.source}|${number.source}`);

const transition = new RegExp(
	`(${explicitValue.source})(?:\\s+(?:to|with|replaced by)\\s+|\\s*(?:->|→)\\s*)(.+)$`,
	"i",
);
const pathPhrase =
	/(^|,\s+(?:and\s+)?|\s+(?:and|in|inside|within)\s+)([^<>"'“”‘’\x60,;!?\n]+?\.\p{L}[\p{L}\p{N}_-]*)(?=$|[\s,.!;:])/giu;
const bareName =
	/^(?:[A-Z][A-Z0-9_-]+|[A-Z][a-zA-Z]+file)(?=$|\s+(?:file|with|for you|as requested)\b)/;

type Replacement = { before?: string; after: string };
type Claim = { target: string; verb: string; change?: Replacement };
type KnownPath = (path: string) => boolean;

function namePrefix(phrase: string, known: KnownPath) {
	if (known(phrase)) return "";
	const label = file.exec(phrase)?.[0];
	if (label) {
		const preposition = /^(?:as|to|in)\s+/i.exec(phrase.slice(label.length));
		return label + (preposition?.[0] ?? "");
	}
	const reference =
		/^(?:a|an|the|your)\s+.+?\s+(?:of|about|using|for)\s+/i.exec(phrase);
	if (reference) return reference[0];
	const first = /^(.+?)\s+and\s+/i.exec(phrase);
	if (first && (known(first[1]) || bareName.test(first[1]))) return first[0];
	const location = /^(.+?)\s+(?:in|inside|within)\s+/i.exec(phrase);
	if (
		location &&
		(/^(?:[Tt]he|[Aa]n?|[Yy]our)\s+\p{Ll}/u.test(phrase) ||
			explicitValue.exec(location[1])?.[0] === location[1] ||
			transition.test(location[1]))
	)
		return location[0];
	return "";
}

function groupNames(object: string, known: KnownPath) {
	return object.replace(
		pathPhrase,
		(match, separator: string, phrase: string) => {
			if (/https?:\/\//i.test(phrase)) return match;
			const prefix = namePrefix(phrase, known);
			const path = phrase.slice(prefix.length);
			return separator + prefix + path.replaceAll(" ", "\0");
		},
	);
}

function targetOf(clean: string, verb: string, known: KnownPath) {
	const complete = literal(clean);
	if (known(complete)) return complete;
	const location = locationPhrase.exec(clean)?.[1];
	const subject = changesText.test(verb)
		? clean.split(/\s+(?:from|to|with|so|now)\s+/i, 1)[0]
		: clean;
	const labels = subject.split(/\s+(?:to|in|inside|within|into|at|as)\s+/i);
	if (location && operations.edit_file.includes(verb)) labels.unshift(location);
	const direct = /^(?:created|generated|edited|saved|updated|modified)$/.test(
		verb,
	);
	let implicit: string | undefined;
	for (const phrase of labels) {
		const exact = literal(phrase);
		if (known(exact)) return exact;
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
		const titlePath = literal(title);
		if (known(titlePath)) return titlePath;
		const quoted = /^["'“‘\x60]([^"'“”‘’\x60]+)["'”’\x60]/u.exec(title)?.[1];
		const bare = bareName.exec(title)?.[0];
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
		const name = quoted || bare;
		const subjectName =
			exchange.test(verb) &&
			!location &&
			name &&
			/^(?:[A-Z][A-Z0-9_-]{2,}|[A-Z][a-zA-Z]+file)$/.test(name);
		const named =
			name && (direct || phrase === location || code || subjectName);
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

function replacement(
	object: string,
	verb: string,
	target?: string,
): Replacement | undefined {
	if (!changesText.test(verb)) return;
	const text = object
		.replace(locationPhrase, "")
		.replace(/\s+(?:as requested|for you|successfully)$/i, "");
	const values = transition.exec(text);
	const pair =
		/\bfrom\s+(.+?)\s+to\s+(.+)$/i.exec(text) ??
		(values && literal(values[1]) !== target ? values : undefined) ??
		(exchange.test(verb) && locationPhrase.test(object)
			? /^(\S+)\s+(?:with|to)\s+(.+)$/i.exec(text)
			: null);
	const value =
		pair?.[2] ??
		/(?:^|\s)(?:to|with|now|so|reads|shows|says|is)\s+(?:(?:read|say)\s+)?(.+)$/i.exec(
			text,
		)?.[1];
	if (!value) return;
	const explicit = explicitValue.exec(value)?.[0];
	const after = literal(explicit ?? value);
	if (pair)
		return {
			before: literal(explicitValue.exec(pair[1])?.[0] ?? pair[1]),
			after,
		};
	if (explicit || (!/\s/.test(value) && !/^[a-z]+$/.test(value)))
		return { after };
}

function matchesReplacement(call: ToolCall, change?: Replacement) {
	if (!change) return true;
	const { oldText, newText } = call.arguments;
	if (typeof oldText !== "string" || typeof newText !== "string") return false;
	const { before, after } = change;
	if (before === undefined) {
		const numeric = after.match(number)?.[0] === after;
		const contains = (value: string) =>
			numeric
				? (value.match(number)?.includes(after) ?? false)
				: value.includes(after);
		return newText === after || (contains(newText) && !contains(oldText));
	}
	if (oldText === before) return newText === after;
	return (
		oldText.includes(before) && oldText.replace(before, () => after) === newText
	);
}

function reportedOperation(clause: string) {
	const statement = clause.trim().replace(/^[-*]\s+/, "");
	if (!statement || statement.endsWith("?")) return;
	const first = active.exec(statement);
	if (
		!first &&
		history.test(statement) &&
		!/\b(?:as requested|successfully|for you)\b/i.test(statement)
	)
		return;
	const second = first ? undefined : passive.exec(statement);
	const verb = (first?.[1] ?? second?.[2])?.toLowerCase();
	const object = first?.[2] ?? (second && second[1] + second[3]);
	if (verb && object) return { verb, object };
}

function claims(text: string, known: KnownPath) {
	const sentences = text
		.replace(/\x60\x60\x60[\s\S]*?\x60\x60\x60|~~~[\s\S]*?~~~|^\s*>.*$/gm, "")
		.replace(quotedText, (quote) => quote.replaceAll(" ", "\0"))
		.replaceAll("**", "")
		.split(/\n|(?<=[.!?])\s+/);
	const claimed: Claim[] = [];
	for (const sentence of sentences) {
		let targets: Claim[] = [];
		for (const clause of sentence.split(separator)) {
			const operation = reportedOperation(clause);
			if (!operation) continue;
			const { verb, object } = operation;
			let listing = false;
			const parts = groupNames(object, known).split(
				/[,;]\s+(?:and\s+)?|\s+and\s+/i,
			);
			for (const part of parts) {
				const clean = part.replace(/[.,!]+$/u, "").trim();
				const target = targetOf(clean, verb, known);
				const change = replacement(clean, verb, target);
				if (target !== undefined) {
					if (!listing) targets = [];
					const claim = { target, verb };
					targets.push(claim);
					if (!change) claimed.push(claim);
					listing = true;
				}
				if (change && (target !== undefined || !locationPhrase.test(clean))) {
					for (const previous of targets) {
						if (changesText.test(previous.verb))
							claimed.push({ ...previous, change });
					}
					listing = false;
				}
			}
		}
	}
	return claimed;
}

export function fileReview(project = process.cwd()) {
	const root = projectRoot(project);
	let pending = "";
	let held = false;
	function supported(answer: string, results: ToolResult[]) {
		const paths = new Set<string>();
		for (const { call, outcome } of results) {
			if (
				!["read_file", "inspect_path", "edit_file", "create_file"].includes(
					call.name,
				)
			)
				continue;
			const path = call.arguments.path;
			if (typeof path === "string") paths.add(resolve(root, path));
			if (outcome.kind === "effect" && typeof outcome.receipt.path === "string")
				paths.add(resolve(root, outcome.receipt.path));
		}
		const known = (path: string) => paths.has(resolve(root, path));
		return claims(answer, known).every(({ target, verb, change }) =>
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
