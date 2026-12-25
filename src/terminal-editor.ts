import { emitKeypressEvents, type Key } from "node:readline";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";

const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function cells(glyph: string) {
	if (/^[\p{Mark}\p{Cf}]+$/u.test(glyph)) return 0;
	if (
		/^[\p{Emoji_Presentation}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff01-\uff60]|[\ufe0f\u20e3]/u.test(
			glyph,
		)
	)
		return 2;
	return 1;
}

export function wrap(text: string, width: number, editing = false) {
	const lines = [];
	let start = 0,
		size = 0;
	for (const { segment, index } of segments.segment(text)) {
		const next = cells(segment);
		if (segment === "\n" || size + next > width) {
			lines.push({ text: text.slice(start, index), start });
			start = segment === "\n" ? index + 1 : index;
			size = 0;
		}
		if (segment !== "\n") size += next;
	}
	lines.push({ text: text.slice(start), start });
	if (editing && size === width) lines.push({ text: "", start: text.length });
	return lines;
}

export function column(text: string) {
	let width = 0;
	for (const { segment } of segments.segment(text)) width += cells(segment);
	return width;
}

export class Editor {
	text = "";
	caret = 0;
	pasted = false;

	insert(text: string, pasted = false) {
		this.text =
			this.text.slice(0, this.caret) + text + this.text.slice(this.caret);
		this.caret += text.length;
		this.pasted ||= pasted;
	}

	take() {
		const submitted = { text: this.text, pasted: this.pasted };
		this.text = "";
		this.caret = 0;
		this.pasted = false;
		return submitted;
	}

	layout(width: number) {
		const lines = wrap(this.text, width, true);
		const index = lines.findLastIndex((line) => line.start <= this.caret);
		const row = lines[index];
		const offset = column(this.text.slice(row.start, this.caret));
		if (offset === width) {
			lines.splice(index + 1, 0, { text: "", start: this.caret });
			return { lines, index: index + 1, offset: 0 };
		}
		return { lines, index, offset };
	}

	edit(key: string, width: number) {
		const glyphs = segments.segment(this.text);
		const before = glyphs.containing(this.caret - 1)?.index ?? 0;
		const after =
			this.caret + (glyphs.containing(this.caret)?.segment.length ?? 0);
		if (key === "Left") this.caret = before;
		if (key === "Right") this.caret = after;
		if (key === "Newline") this.insert("\n");
		if (key === "Home" || key === "Ctrl+A")
			this.caret = this.text.slice(0, this.caret).lastIndexOf("\n") + 1;
		if (key === "End" || key === "Ctrl+E")
			this.caret =
				this.text.indexOf("\n", this.caret) < 0
					? this.text.length
					: this.text.indexOf("\n", this.caret);
		if (key === "Backspace" || key === "Delete") {
			const left = key === "Backspace" ? before : this.caret;
			this.text =
				this.text.slice(0, left) +
				this.text.slice(key === "Delete" ? after : this.caret);
			this.caret = left;
			if (!this.text) this.pasted = false;
		}
		if (key === "Up" || key === "Down") {
			const { lines, index, offset } = this.layout(width);
			const line = lines[index + (key === "Up" ? -1 : 1)];
			if (!line) return;
			this.caret = line.start;
			let size = 0;
			for (const { segment } of segments.segment(line.text)) {
				size += cells(segment);
				if (size > offset) break;
				this.caret += segment.length;
			}
		}
	}
}

export function readKeys(
	input: NodeJS.ReadableStream,
	handle: (key: string, text?: string) => void,
) {
	let paste: string | undefined;
	const decoder = new StringDecoder();
	const keyboard = new PassThrough();
	function insert(value: string) {
		const text = stripVTControlCharacters(value)
			.replace(/\r\n?/g, "\n")
			.replace(/\p{Cc}/gu, (c) => (c === "\n" || c === "\t" ? c : ""));
		handle("Paste", text);
	}
	function read(chunk: Buffer | string) {
		const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
		if (
			paste === undefined &&
			!text.includes("\x1b") &&
			text.slice(0, -1).includes("\r")
		)
			insert(text);
		else keyboard.write(text);
	}
	function press(value: string | undefined, key: Key) {
		const sequence = key.sequence ?? "";
		if (
			paste === undefined &&
			sequence.startsWith("\x1b\x1b") &&
			sequence.length > 2
		)
			handle("Escape");
		if (key.name === "paste-start" && paste === undefined) paste = "";
		else if (key.name === "paste-end" && paste !== undefined) {
			insert(paste);
			paste = undefined;
		} else if (paste !== undefined) paste += key.sequence ?? "";
		else if (
			key.name === "enter" ||
			(key.name === "return" && (key.meta || key.shift)) ||
			key.sequence === "\x1b[13;2u"
		)
			handle("Newline");
		else if (
			key.meta &&
			sequence.startsWith("\x1b") &&
			/^[^\p{Cc}]$/u.test(sequence.slice(1))
		) {
			handle("Escape");
			handle("Type", sequence.slice(1));
		} else if (sequence === "\x1b\x03" || sequence === "\x1b\x04") {
			handle("Escape");
			handle(sequence.endsWith("\x03") ? "Ctrl+C" : "Ctrl+D");
		} else if (key.name === "return") handle("Enter");
		else if (key.ctrl && key.name) handle(`Ctrl+${key.name.toUpperCase()}`);
		else if (value && !/\p{Cc}/u.test(value)) handle("Type", value);
		else if (key.name) handle(key.name[0].toUpperCase() + key.name.slice(1));
	}
	emitKeypressEvents(keyboard);
	keyboard.on("keypress", press);
	input.on("data", read);
	return () => {
		input.off("data", read);
		keyboard.off("keypress", press);
		keyboard.destroy();
	};
}
