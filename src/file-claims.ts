import { resolve } from "node:path";
import { projectRoot } from "./file-paths.ts";
import type { ToolResult } from "./index.js";
import type { fileActivity } from "./files.js";

const operations = {
	create_file: ["created", "generated"],
	edit_file: [
		"edited",
		"updated",
		"changed",
		"modified",
		"revised",
		"adjusted",
		"corrected",
		"rewrote",
		"rewritten",
		"set",
		"appended",
		"replaced",
	],
	either: ["wrote", "written", "saved", "added"],
};
const completionVerbs = [
	"made",
	"applied",
	"implemented",
	"completed",
	"finished",
	"performed",
];
const verbs = [...Object.values(operations).flat(), ...completionVerbs];
const states = ["complete", "done"];
const markers = [...verbs, ...states];
const completion = new RegExp(`\\b(?:${markers.join("|")})\\b`, "i");
const action = `(${verbs.join("|")})`;
const markersBeforeAction =
	/(?:[-*+⁃•‣‧·›]\s+|\d+[.)]\s+|\[[ xX\p{So}\p{Variation_Selector}]+\]\s*|[\p{So}\p{Extended_Pictographic}\u2190-\u21ff][\p{Emoji_Modifier}\p{Variation_Selector}]*\u200d?\s*)+/u;
const listItem = new RegExp(`^\\s*${markersBeforeAction.source}`, "u");
const separator = new RegExp(
	`(?:[,;:]\\s+|\\s+and\\s+)(?=(?:${markersBeforeAction.source})?(?:(?:I|we)(?:['’]ve| have)?|${verbs.join("|")})\\s)`,
	"iu",
);
const modifiers = "(?:(?:just|now|already|successfully|both|all)\\s+)*";
const active = new RegExp(
	`^(?:(?:done|yes|sure)[,:!]?\\s+)?(?:(?:I|we)(?:['’]ve| have)?\\s+)?${modifiers}${action}(?:\\s+|:\\s*)(.+)$`,
	"i",
);
const resultAction = `(${markers.join("|")})(?=[.!:]|$|\\s+(?:successfully|as|with|from|to|for|under|in|on)\\b)(.*)$`;
const passive = new RegExp(
	`^(.+?)\\s+${modifiers}(?:(?:has|have)\\s+${modifiers}been|was|is|were|are)\\s+${modifiers}${resultAction}`,
	"i",
);
const fragment = new RegExp(`^(.+?)\\s+${resultAction}`, "i");
const history =
	/\b(?:was|were)\s+(?:created|generated|written|saved)\s+(?:with|in|on)\b/i;
const file =
	/^(?:(?:a|an|the|your|my|this|that|new|requested|existing|updated|attached|uploaded)\s+)*(?:files?|documents?|attachments?)(?=$|[\s:])(?:\s+(?:called|named)(?=$|[\s:]))?[\s:]*/i;

const attachment =
	/(?:^|\s+(?:in|inside|within|to|on|as)\s+)(?:(?:a|an|the|your|my|this|that|updated|new|requested)\s+)*(?:attached|uploaded|attachment|(?:file|document)\s+(?:(?:I|you|we)\s+)?(?:attached|uploaded))(?=$|[\s:])/i;
const numerals = [
	"two",
	"three",
	"four",
	"five",
	"six",
	"seven",
	"eight",
	"nine",
	"ten",
];
const collection = new RegExp(
	String.raw`(?:^|\s+(?:in|inside|within|to|on)\s+)((?:(?:both|all|of|the|these|those|my|your|our|${numerals.join("|")}|\d+|requested|selected|following)\s+)*)(?:(?:attached|uploaded)\s+\p{L}+s|(?:files|documents|attachments)(?:\s+(?:(?:I|you|we)\s+)?(?:attached|uploaded))?)(?=$|[\s:])`,
	"iu",
);
const editReport =
	/^(?:(?:a|an|the|all|your|my|our|requested|necessary|new|following|proposed)\s+)*(?:changes?|edits?|updates?|revisions?|modifications?|corrections?)(?=\s).*?\s+(?:to|in|on|for)\s+(.+)$/i;
const destination =
	/^(?:(?:(?:the|a|your|new|updated)\s+)*(?:file|document|it)\s+)?(?:as|to|under)\s+(.+)$/i;
const followup =
	/^(it|they|both|(?:the|your|this|that|both|these)\s+[\p{L} ]+?)\s+((?:now|shows?|reads?|says?|is|are)\s+.+)$/iu;
const locationPhrase =
	/\s+(?:in|inside|within)\s+(.+?)(?=\s+(?:from|to|with|so|now)\s+|$)/i;
const exchange = /^(?:changed|replaced|set)$/;
const quotedText =
	/"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|(?<!\w)'[^'\n]*'|\x60[^\x60\n]*\x60/g;
const number = /(?<![\w.]|\d:)[-+]?\d+(?:(?::\d{2}){1,2}|\.\d+)?(?!\w|[.:]\d)/g;
const explicitValue = new RegExp(`${quotedText.source}|${number.source}`);

const transition = new RegExp(
	`(${explicitValue.source})(?:\\s+(?:to|with|replaced by)\\s+|\\s*(?:->|→)\\s*)(.+)$`,
	"i",
);
const pathPhrase =
	/(^|,\s+(?:and\s+)?|\s+(?:and|&|in|inside|within)\s+)([^<>"'“”‘’\x60,;!?\n]+?\.\p{L}[\p{L}\p{N}_-]*)(?=$|[\s,.!;:])/giu;
const bareName =
	/^(?:[A-Z][A-Z0-9_-]+|[A-Z][a-zA-Z]+file)(?=$|:|\s+(?:file|with|for you|as requested)\b)/;

type Replacement = { before?: string; after: string };
type Reference = {
	target: string;
	attached: boolean;
	collection?: number | "all";
};
type Claim = Reference & {
	verb: string;
	change?: Replacement;
};
type KnownPath = (path: string) => boolean;

function nameLabel(phrase: string, labeled: boolean) {
	const label = file.exec(phrase)?.[0];
	if (label) {
		const preposition = /^(?:as|to|in)\s+/i.exec(phrase.slice(label.length));
		return label + (preposition?.[0] ?? "");
	}
	const article =
		/^(?:(?:the|a|an|your|my|this|that)\s+(?:(?:new|updated|requested|edited|revised|existing|attached|uploaded)\s+)*|(?:attached|uploaded)\s+)/i.exec(
			phrase,
		)?.[0];
	return article &&
		(labeled ||
			attachment.test(article) ||
			!phrase.slice(article.length).includes(" "))
		? article
		: "";
}

function namePrefix(phrase: string, known: KnownPath, labeled: boolean) {
	if (known(phrase)) return "";
	const label = nameLabel(phrase, labeled);
	if (
		label &&
		(file.test(phrase) ||
			attachment.test(label) ||
			known(phrase.slice(label.length)))
	)
		return label;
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
	) {
		const target = phrase.slice(location[0].length);
		return location[0] + (known(target) ? "" : nameLabel(target, labeled));
	}
	return label;
}

function groupNames(object: string, known: KnownPath) {
	return object.replace(
		pathPhrase,
		(match, separator: string, phrase: string, index: number) => {
			if (/https?:\/\//i.test(phrase)) return match;
			const labeled = /^\s+(?:file|document)\b/i.test(
				object.slice(index + match.length),
			);
			const prefix = namePrefix(phrase, known, labeled);
			const path = phrase.slice(prefix.length);
			return separator + prefix + path.replaceAll(" ", "\0");
		},
	);
}

function targetOf(clean: string, verb: string, known: KnownPath) {
	const complete = literal(clean);
	if (known(complete)) return complete;
	const location = locationPhrase.exec(clean)?.[1];
	const subject = operations.edit_file.includes(verb)
		? clean.split(/\s+(?:from|to|with|so|now)\s+/i, 1)[0]
		: clean;
	const labels = subject.split(/\s+(?:to|in|inside|within|into|at|as)\s+/i);
	if (location && operations.edit_file.includes(verb)) labels.unshift(location);
	const direct =
		operations.create_file.includes(verb) ||
		verb === "saved" ||
		(operations.edit_file.includes(verb) && !exchange.test(verb));
	let implicit: string | undefined;
	for (const phrase of labels) {
		const exact = literal(phrase);
		if (known(exact)) return exact;
		const label = phrase.replace(file, "").trim();
		if (
			file.test(phrase) &&
			(!label ||
				transition.exec(label)?.index === 0 ||
				/^(?:with|for|successfully|using|(?:I|we|you)\s+attached)\b/i.test(
					label,
				))
		) {
			if (phrase === location) return "";
			implicit = "";
			continue;
		}
		const title = label.replace(
			/^(?:(?:a|an|the|your|my|this|that|new|updated|requested|edited|revised|existing|attached|uploaded)\s+)+/i,
			"",
		);
		const titlePath = literal(title);
		if (known(titlePath)) return titlePath;
		const quoted = /^["'“‘\x60]([^"'“”‘’\x60]+)["'”’\x60]/u.exec(title)?.[1];
		const bare = bareName.exec(title)?.[0];
		const plain =
			/^[^<>"'“”‘’\x60,!?\n]*?\.[\p{L}][\p{L}\p{N}_-]*(?=\s|$|[,!:;])/u.exec(
				title,
			)?.[0];
		const path = quoted ?? plain ?? bare ?? title.split(/\s+/, 1)[0];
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
		(verb === "written" ? /\bas\s+(.+)$/i.exec(text)?.[1] : undefined) ??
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
	if (
		explicit ||
		(operations.edit_file.includes(verb) &&
			!/\s/.test(value) &&
			!/^[a-z]+$/.test(value))
	)
		return { after };
}

type Activity = Pick<
	ReturnType<typeof fileActivity>,
	"attached" | "attachmentCount" | "passage"
>;
type Write = {
	result: ToolResult;
	path: string;
	oldText: string;
	newText: string;
	offset?: number;
	version?: string;
};

function applyReplacement(previous: Write, next: Write) {
	const start = previous.offset;
	const position = next.offset;
	if (start === undefined || position === undefined) {
		if (previous.newText === next.oldText) previous.newText = next.newText;
		return;
	}
	const end = start + previous.newText.length;
	const until = position + next.oldText.length;
	if (position === start && end === until) {
		previous.newText = next.newText;
		return;
	}
	if (until <= start) {
		previous.offset = start + next.newText.length - next.oldText.length;
		return;
	}
	if (position >= end) return;
	previous.oldText =
		next.oldText.slice(0, Math.max(0, start - position)) +
		previous.oldText +
		next.oldText.slice(end - position);
	previous.newText =
		previous.newText.slice(0, Math.max(0, position - start)) +
		next.newText +
		previous.newText.slice(until - start);
	previous.offset = Math.min(start, position);
}

function finalWrites(root: string, results: ToolResult[], files?: Activity) {
	const writes: Write[] = [];
	for (const result of results) {
		const { call, outcome } = result;
		if (
			outcome.kind !== "effect" ||
			typeof outcome.receipt.path !== "string" ||
			(call.name !== "edit_file" && call.name !== "create_file")
		)
			continue;
		const path = resolve(root, outcome.receipt.path);
		const creating = call.name === "create_file";
		const oldText = creating ? "" : call.arguments.oldText;
		const newText = creating ? call.arguments.content : call.arguments.newText;
		if (typeof oldText !== "string" || typeof newText !== "string") continue;
		const passage = creating ? undefined : files?.passage(result);
		const next: Write = {
			result,
			path,
			oldText: oldText.replaceAll("\r\n", "\n"),
			newText: newText.replaceAll("\r\n", "\n"),
			offset: creating ? 0 : passage?.offset,
			version: String(outcome.receipt.sha256),
		};
		for (const previous of writes) {
			if (
				previous.path !== path ||
				(previous.result.runId !== result.runId && !passage && !creating) ||
				!previous.version
			)
				continue;
			if (creating || (passage && passage.source !== previous.version)) {
				previous.version = undefined;
				continue;
			}
			applyReplacement(previous, next);
			previous.version = next.version;
		}
		writes.push(next);
	}
	return writes;
}

function matchesReplacement(
	{ oldText, newText, version }: Write,
	change?: Replacement,
) {
	if (!change) return true;
	if (!version) return false;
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

function describesContents(
	statement: string,
	subject: string,
	continuing: boolean,
) {
	if (
		/(?:\b(?:files?|documents?|attachments?|checklists?|schedules?)|\.\p{L}[\p{L}\p{N}_-]*["'”’\x60]?)\s+(?:says?|states?|reads?|lists?|shows?|indicates?|mentions?|specif(?:y|ies)|reports?)\s+/iu.test(
			subject,
		)
	)
		return true;
	if (
		continuing ||
		/\b(?:now|just|successfully|as requested|for you)\b/i.test(statement) ||
		transition.test(statement)
	)
		return false;
	return /^\s+(?:is|are)\s+(?:set\s+(?:to|for)|written\s+(?:as|in|on|with))\b/i.test(
		statement.slice(subject.length),
	);
}

function reportedOperation(statement: string, continuing: boolean) {
	if (
		!statement ||
		statement.endsWith("?") ||
		/^(?:if|when|whether|before|after|until|how)\s/i.test(statement)
	)
		return;
	const first = active.exec(statement);
	if (first && /^set\s/i.test(statement)) return;
	const indirect = first ? undefined : passive.exec(statement);
	const summary = first || indirect ? undefined : fragment.exec(statement);
	const second = indirect ?? summary;
	const verb = (first?.[1] ?? second?.[2])?.toLowerCase();
	const object = first?.[2] ?? (second && second[1] + second[3]);
	if (!verb || !object) {
		const reference = continuing && followup.exec(statement);
		if (!reference || !explicitValue.test(reference[2])) return;
		const [, subject, result] = reference;
		if (
			/^is\s+(?!now\s)/i.test(result) &&
			!/\b(?:it|file|document|new|updated|revised|changed)\b/i.test(subject)
		)
			return;
		return { verb: "edited", object: result };
	}
	if (second && describesContents(statement, second[1], continuing)) return;
	const edits = editReport.exec(object)?.[1];
	if (
		!first &&
		!edits &&
		history.test(statement) &&
		!/\b(?:as requested|successfully|for you)\b/i.test(statement)
	)
		return;
	if (summary) {
		const subject = summary[1];
		if (/\b(?:never|not)\b|n['’]t\b/i.test(subject)) return;
		if (
			!edits &&
			!file.test(subject) &&
			!bareName.test(subject) &&
			!/\.\p{L}[\p{L}\p{N}_-]*["'”’\x60]?$/u.test(subject)
		)
			return;
	}
	if (completionVerbs.includes(verb) || states.includes(verb))
		return edits ? { verb: "edited", object: edits } : undefined;
	if (verb === "saved")
		return { verb, object: edits ?? destination.exec(object)?.[1] ?? object };
	return { verb, object };
}

function collectionSize(label: string) {
	for (const word of label.toLowerCase().split(/\s+/)) {
		if (word === "both") return 2;
		if (/^\d+$/.test(word)) return Number(word);
		const index = numerals.indexOf(word);
		if (index >= 0) return index + 2;
	}
	return "all";
}

const heading = /^\s*#{1,6}\s+/;
const labelBreak = new RegExp(
	`^(.+?)(?::(?=\\s|$)|\\s+-\\s+|,(?=\\s+(?:I|we|the|${verbs.join("|")})\\b))\\s*(.*)$`,
	"i",
);
const fileHeading = /^(?:file|document|path):\s*/i;
const bareAction = new RegExp(
	`^(?:I\\s+|we\\s+)?${modifiers}${action}[:.!]?$`,
	"i",
);

function partsOf(object: string, known: KnownPath) {
	const list = collection.test(object)
		? object
		: object.replace(
				/(^|\s+(?:in|inside|within|to|on)\s+)(?:both|all)\s+(?=.+(?:,\s*|\s+and\s+).+)/i,
				"$1",
			);
	return groupNames(list, known)
		.split(/[,;]\s+(?:and\s+)?|\s+(?:and|&)\s+/i)
		.map((part) => part.replace(/[.,!]+$/u, "").trim());
}

function reference(
	clean: string,
	verb: string,
	known: KnownPath,
): Reference | undefined {
	const group = collection.exec(clean);
	const attached =
		attachment.test(clean) ||
		!!(group && /\b(?:attached|uploaded|attachments)\b/i.test(group[0]));
	const target =
		targetOf(clean, verb, known) ?? (group || attached ? "" : undefined);
	if (target === undefined) return;
	if (group && !target)
		return { target, attached, collection: collectionSize(group[1]) };
	return { target, attached };
}

function fileLabels(text: string, known: KnownPath) {
	const phrase = text.trim().replace(/[.:]$/, "");
	if (
		!phrase ||
		active.test(phrase) ||
		passive.test(phrase) ||
		/https?:\/\//i.test(phrase)
	)
		return;
	const names = known(literal(phrase))
		? phrase
		: phrase
				.replace(/^(?:in|inside|within|for|on)\s+/i, "")
				.replace(fileHeading, "");
	const labels: Reference[] = [];
	for (const label of partsOf(names, known)) {
		const ref = reference(label, "edited", known);
		if (!ref) return;
		const title = literal(
			label
				.slice(nameLabel(label, true).length)
				.replace(/\s+(?:file|document)$/i, ""),
		);
		if (
			!known(literal(label)) &&
			title !== ref.target &&
			collection.exec(label)?.[0] !== label
		)
			return;
		labels.push(ref);
	}
	return labels;
}

function labeledLine(sentence: string, known: KnownPath, member: boolean) {
	const line = sentence
		.replace(heading, "")
		.replace(listItem, "")
		.replace(heading, "")
		.trim();
	const prefix = labelBreak.exec(line.replace(fileHeading, ""));
	if (prefix) {
		const labels = fileLabels(prefix[1], known);
		if (labels) return { labels, body: prefix[2] };
	}
	if (member || heading.test(sentence) || fileHeading.test(line)) {
		const labels = fileLabels(line, known);
		if (labels) return { labels, body: "" };
	}
	return { body: line };
}

function listedFiles(object: string, verb: string, known: KnownPath) {
	const group = collection.exec(object);
	if (!group) return;
	const end = group.index + group[0].length;
	const rest = object.slice(end).trim();
	if (!/^[:(]/.test(rest)) return;
	const title = object.slice(0, end);
	const ref = reference(title, verb, known);
	if (!ref) return;
	return {
		claim: { ...ref, verb, change: replacement(title, verb, ref.target) },
		members: rest
			.slice(1)
			.replace(/\)[.!]?$/, "")
			.trim(),
	};
}

function trailingFiles(object: string, known: KnownPath) {
	const suffix = /(?:\s+\(|:\s+)(.+?)\)?[.!]?$/.exec(object);
	if (!suffix || collection.test(object)) return;
	const before = object.slice(0, suffix.index);
	if (!transition.test(before)) return;
	const labels = fileLabels(suffix[1], known);
	if (labels) return { labels, object: before };
}

function claims(text: string, known: KnownPath) {
	const sentences = text
		.replace(/\x60\x60\x60[\s\S]*?\x60\x60\x60|~~~[\s\S]*?~~~|^\s*>.*$/gm, "")
		.replace(quotedText, (quote) => quote.replaceAll(" ", "\0"))
		.replaceAll("**", "")
		.replace(/(?<!\w)__(.+?)__(?!\w)/g, "$1")
		.replace(/(?<!\w)([*_])(?=\S)(.+?)(?<!\s)\1(?!\w)/g, "$2")
		.replace(/^\s*(\d+)\.\s+/gm, "$1) ")
		.split(/\n|(?<=[.!?])\s+/);
	const claimed: Claim[] = [];
	let targets: Claim[] = [];
	let pending: Reference[] | undefined;
	let group: Claim | undefined;
	for (const sentence of sentences) {
		if (!sentence.trim()) continue;
		const line = labeledLine(sentence, known, !!group);
		const { body } = line;
		if (!listItem.test(sentence) && body) group = undefined;
		let labels = line.labels ?? pending;
		pending = undefined;
		if (labels && !body && !group) {
			pending = labels;
			targets = [];
			continue;
		}
		let related = false;
		for (const raw of body.split(separator)) {
			const clause = raw.trim().replace(listItem, "");
			const action =
				(labels || clause.endsWith(":")) && bareAction.exec(clause);
			if (action && !labels) {
				group = { target: "", attached: false, verb: action[1].toLowerCase() };
				continue;
			}
			const operation =
				reportedOperation(clause, !labels && targets.length > 0) ??
				(action
					? { verb: action[1].toLowerCase(), object: "" }
					: group && labels
						? { verb: group.verb, object: clause }
						: undefined);
			if (!operation) continue;
			const { verb, object } = operation;
			const tail = trailingFiles(object, known);
			const scope = tail?.labels ?? labels;
			labels = undefined;
			if (scope) {
				targets = scope.map((ref) => ({
					...ref,
					verb,
					attached:
						ref.attached || !!group?.attached || attachment.test(object),
					change: group?.change,
				}));
				claimed.push(...targets);
				related = true;
			}
			const list = listedFiles(object, verb, known);
			if (list) {
				claimed.push(list.claim);
				targets = [list.claim];
				related = true;
				if (!list.members) group = list.claim;
			}
			let listing = false;
			for (const clean of partsOf(
				list?.members ?? tail?.object ?? object,
				known,
			)) {
				if (!clean) continue;
				const ref = reference(clean, verb, known);
				const named =
					ref &&
					!(scope && (!ref.target || transition.exec(clean)?.index === 0));
				const claim = named
					? {
							...ref,
							verb,
							attached: ref.attached || !!list?.claim.attached,
							change: list?.claim.change,
						}
					: undefined;
				const change = replacement(clean, verb, claim?.target);
				if (claim) {
					related = true;
					if (!listing) targets = [];
					targets.push(claim);
					if (!change) claimed.push(claim);
					listing = true;
				}
				if (change && (claim || scope || !locationPhrase.test(clean))) {
					for (const previous of targets) claimed.push({ ...previous, change });
					related = true;
					listing = false;
				}
			}
		}
		if (!related) targets = [];
	}
	return claimed;
}

export function fileReview(project = process.cwd(), files?: Activity) {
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
		const reports = claims(answer, known);
		if (!reports.length) return true;
		const writes = finalWrites(
			root,
			results,
			reports.some((report) => report.change) ? files : undefined,
		);
		return reports.every(({ target, attached, verb, change, collection }) => {
			const matches = writes.filter((write) => {
				const { result, path } = write;
				const { call } = result;
				if (call.name !== "create_file" && call.name !== "edit_file")
					return false;
				if (
					!operations.either.includes(verb) &&
					!operations[call.name].includes(verb)
				)
					return false;
				if (!matchesReplacement(write, change)) return false;
				if (attached) return files?.attached(result, target) ?? false;
				return (
					!target ||
					path === resolve(root, target) ||
					(typeof call.arguments.path === "string" &&
						resolve(root, call.arguments.path) === resolve(root, target))
				);
			});
			if (!matches.length) return false;
			if (collection === undefined) return true;
			const count = new Set(matches.map((write) => write.path)).size;
			if (count < 2 || (collection !== "all" && count !== collection))
				return false;
			return (
				!attached || count === files?.attachmentCount(matches[0].result.runId)
			);
		});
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
