import { wrap, type Editor } from "./terminal-editor.ts";
const colorMark = [
	"\u001b[38;2;255;219;34m    ___       \u001b[38;2;255;255;255m_______ _\u001b[0m",
	"\u001b[38;2;255;255;255m ___|____     \u001b[38;2;255;255;255m|_   _| |__   ___  ___  ___ _   _ ___\u001b[0m",
	"\u001b[38;2;255;255;255m \\  >_   \\    \u001b[38;2;255;255;255m  | | | '_ \\ / _ \\/ __|/ _ \\ | | / __|\u001b[0m",
	"\u001b[38;2;255;255;255m /_______/    \u001b[38;2;255;255;255m  | | | | | |  __/\\__ \\  __/ |_| \\__ \\\u001b[0m",
	"\u001b[38;2;255;219;34m\\_________/   \u001b[38;2;255;255;255m  |_| |_| |_|\\___||___/\\___|\\__,_|___/\u001b[0m",
];
const plainMark = [
	"    ___       _______ _",
	" ___|____     |_   _| |__   ___  ___  ___ _   _ ___",
	" \\  >_   \\      | | | '_ \\ / _ \\/ __|/ _ \\ | | / __|",
	" /_______/      | | | | | |  __/\\__ \\  __/ |_| \\__ \\",
	"\\_________/     |_| |_| |_|\\___||___/\\___|\\__,_|___/",
];
const black = "\x1b[48;2;9;9;9m";
const white = "\x1b[38;2;255;255;255m";
const yellow = "\x1b[38;2;255;219;34m";
const cursor = "\x1b[48;2;255;219;34m\x1b[38;2;9;9;9m";
const reset = "\x1b[0m";

export function branding(env: NodeJS.ProcessEnv) {
	return (
		env.NO_COLOR === undefined &&
		env.TERM !== "dumb" &&
		/^(truecolor|24bit)$/i.test(env.COLORTERM ?? "") &&
		/;(0|8)$/.test(env.COLORFGBG ?? "")
	);
}

export function logo(columns: number, color: boolean) {
	return columns < 52 ? ["Theseus"] : color ? colorMark : plainMark;
}

export interface View {
	editor?: Editor;
	transcript: string[];
	footer: string;
	menu?: { title: string; choices: string[]; index: number };
	scroll: number;
}

export function frame(
	view: View,
	columns: number,
	height: number,
	color: boolean,
) {
	const width = Math.max(1, columns - 2);
	const accent = (text: string) => (color ? yellow + text + white : text);
	const split = (text: string, size = columns) =>
		wrap(text.replaceAll("\t", " "), size).map((line) => line.text);
	const footer = view.footer
		? split(view.footer)
				.slice(0, Math.max(1, Math.floor(height / 3)))
				.map(accent)
		: [];
	const space = Math.max(1, height - footer.length);
	let rows: string[] = [];
	let scroll = view.scroll;
	let row: number | undefined,
		column = 0;
	const { menu, editor } = view;
	if (menu) {
		const title = split(menu.title).map(accent);
		let focus = 0;
		const choices = menu.choices.flatMap((value, i) => {
			const selected = i === menu.index;
			const lines = split(value, width);
			if (i < menu.index) focus += lines.length;
			return lines.map((line, j) =>
				selected ? accent((j === 0 ? "> " : "  ") + line) : `  ${line}`,
			);
		});
		const content = title.concat(choices);
		const target = choices.length ? title.length + focus : 0;
		const center = Math.max(0, target - Math.floor(space / 2));
		const start = Math.max(
			0,
			Math.min(center + scroll, content.length - space),
		);
		scroll = start - Math.min(center, Math.max(0, content.length - space));
		rows = content.slice(start, start + space);
	} else {
		const input: string[] = [];
		if (editor) {
			const { lines, index, offset } = editor.layout(width);
			const start = Math.max(0, index - space + 1);
			row = index - start;
			column = offset + 2;
			for (const [i, line] of lines.slice(start, start + space).entries()) {
				let text = line.text.replaceAll("\t", " ");
				if (color && i === row) {
					const point = editor.caret - line.start;
					const char =
						new Intl.Segmenter().segment(text).containing(point)?.segment ??
						" ";
					text =
						text.slice(0, point) +
						cursor +
						char +
						black +
						white +
						text.slice(point + char.length);
				}
				input.push((i + start === 0 ? accent("> ") : "  ") + text);
			}
		}
		const history = logo(height < 8 ? 0 : columns, color).concat(
			"",
			view.transcript.flatMap((line) => split(line)),
		);
		const capacity = space - input.length;
		scroll = Math.min(scroll, Math.max(0, history.length - capacity));
		const start = Math.max(0, history.length - capacity - scroll);
		rows = history.slice(start, start + capacity);
		if (row !== undefined) row += rows.length;
		rows.push(...input);
	}
	rows.push(...footer);
	if (color)
		rows = rows.map((line) => `${black + white}\x1b[2K${line}${reset}`);
	return { rows: rows.slice(0, height), row, column, scroll };
}

export function display(output: NodeJS.WriteStream, color: boolean) {
	let previous: string[] = [];
	output.write("\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[2J");
	return {
		draw(view: View, resize = false) {
			const { rows, row, column, scroll } = frame(
				view,
				output.columns || 80,
				output.rows || 24,
				color,
			);
			const move = (y: number, x = 0) => `\x1b[${y + 1};${x + 1}H`;
			let next = resize ? "\x1b[2J" : "";
			for (
				let i = 0;
				i < (resize ? rows.length : Math.max(previous.length, rows.length));
				i++
			) {
				if (!resize && previous[i] === rows[i]) continue;
				next +=
					move(i) + (color && rows[i] ? rows[i] : `\x1b[2K${rows[i] ?? ""}`);
			}
			previous = rows;
			output.write(
				"\x1b[?25l" +
					next +
					(row !== undefined && !color ? `${move(row, column)}\x1b[?25h` : ""),
			);
			return scroll;
		},
		close() {
			output.write(`${color ? reset : ""}\x1b[?2004l\x1b[?25h\x1b[?1049l`);
		},
	};
}
