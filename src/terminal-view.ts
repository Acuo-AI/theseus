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

export function reportText(text: string) {
	if (!process.stdout.isTTY || !branding(process.env)) return text;
	const [headline, ...body] = text.split("\n");
	return [yellow + headline + reset, ...body].join("\n");
}

export function logo(columns: number, color: boolean) {
	return columns < 52 ? ["Theseus"] : color ? colorMark : plainMark;
}

export interface View {
	editor?: Editor;
	transcript: string[];
	footer: string;
	menu?: {
		brand?: boolean;
		title: string;
		choices: string[];
		index: number;
		details?: string[];
	};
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
	const { menu, editor } = view;
	const footer = view.footer
		? split(view.footer)
				.slice(0, Math.max(1, Math.floor(height / 3)))
				.map(accent)
		: [];
	let rows: string[] = [];
	let scroll = view.scroll;
	let row: number | undefined,
		column = 0;
	let page = Math.max(1, Math.floor(height / 2));
	function window(lines: string[], capacity: number) {
		page = Math.max(1, capacity);
		scroll = Math.max(0, Math.min(scroll, lines.length - capacity));
		return lines.slice(scroll, scroll + capacity);
	}
	if (menu) {
		const title = menu.title ? split(menu.title).map(accent) : [];
		const choices = menu.choices.map((value, i) =>
			split(value, width).map((line, j) =>
				i === menu.index ? accent((j === 0 ? "> " : "  ") + line) : `  ${line}`,
			),
		);
		if (menu.details) {
			const details = menu.details.flatMap((value) => split(value)).map(accent);
			const selected = choices[menu.index];
			const all = choices.flat();
			const minimum = Math.min(2, title.length);
			const pinTargets = height >= minimum + selected.length + details.length;
			const targets = pinTargets ? details : [];
			const lines = pinTargets ? title : title.concat(details);
			const room = height - targets.length;
			const actions =
				all.length + Math.min(2, lines.length) <= room ? all : selected;
			const space = Math.max(0, room - actions.length);
			footer.splice(Math.max(0, space - Math.min(2, lines.length)));
			const capacity = space - footer.length;
			const pinned = capacity > 1 ? lines.splice(0, 1) : [];
			rows = [
				...pinned,
				...window(lines, capacity - pinned.length),
				...targets,
				...actions,
			];
		} else if (choices.length) {
			const space = Math.max(1, height - footer.length);
			if (menu.brand) {
				const full = logo(columns, color);
				const room = space - title.length - choices.flat().length;
				if (room >= full.length) title.unshift(...full);
				else if (room >= 1) title.unshift("Theseus");
				if (room > full.length) title.push("");
			}
			const before = title.concat(choices.slice(0, menu.index).flat());
			const selected = choices[menu.index];
			const content = before.concat(choices.slice(menu.index).flat());
			const start = Math.max(
				0,
				Math.min(
					before.length - Math.floor(Math.max(0, space - selected.length) / 2),
					content.length - space,
				),
			);
			rows = content.slice(start, start + space);
			scroll = 0;
		} else rows = window(title, Math.max(1, height - footer.length));
	} else {
		footer.splice(Math.max(0, height - 2));
		const space = Math.max(1, height - footer.length);
		const input: string[] = [];
		const paging = editor && space === 1 && scroll > 0;
		if (editor && !paging) {
			const { lines, index, offset } = editor.layout(width);
			const room = Math.max(1, space - 1);
			const start = Math.max(0, index - room + 1);
			row = index - start;
			column = offset + 2;
			for (const [i, line] of lines.slice(start, start + room).entries()) {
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
		page = Math.max(1, capacity);
		const end = Math.max(0, history.length - capacity + (paging ? 1 : 0));
		scroll = Math.min(scroll, end);
		const start = end - scroll;
		rows = history.slice(start, start + capacity);
		if (row !== undefined) row += rows.length;
		rows.push(...input);
	}
	rows.push(...footer);
	if (color)
		rows = rows.map((line) => `${black + white}\x1b[2K${line}${reset}`);
	return { rows: rows.slice(0, height), row, column, scroll, page };
}

export function display(output: NodeJS.WriteStream, color: boolean) {
	let previous: string[] = [];
	const erase = (area: "J" | "K") =>
		`${color ? black : ""}\x1b[2${area}${color ? reset : ""}`;
	output.write(`\x1b[?1049h\x1b[?2004h\x1b[?25l${erase("J")}`);
	return {
		draw(view: View, resize = false) {
			const { rows, row, column, scroll, page } = frame(
				view,
				output.columns || 80,
				output.rows || 24,
				color,
			);
			const move = (y: number, x = 0) => `\x1b[${y + 1};${x + 1}H`;
			let next = resize ? erase("J") : "";
			for (
				let i = 0;
				i < (resize ? rows.length : Math.max(previous.length, rows.length));
				i++
			) {
				if (!resize && previous[i] === rows[i]) continue;
				next +=
					move(i) + (color && rows[i] ? rows[i] : erase("K") + (rows[i] ?? ""));
			}
			previous = rows;
			output.write(
				"\x1b[?25l" +
					next +
					(row !== undefined && !color ? `${move(row, column)}\x1b[?25h` : ""),
			);
			return { scroll, page };
		},
		close() {
			output.write(`${color ? reset : ""}\x1b[?2004l\x1b[?25h\x1b[?1049l`);
		},
	};
}
