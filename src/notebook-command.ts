import { realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { connections } from "./connections.ts";
import { openNotebook, quoteLine, task } from "./notebook.ts";
import { exitStatus, publicText, reviewTarget } from "./output.ts";
import { ConnectionError } from "./provider.ts";
import { readKeys } from "./terminal-editor.ts";
import { branding, display } from "./terminal-view.ts";

function parse(args: string[]) {
	try {
		const { values, tokens } = parseArgs({
			args,
			tokens: true,
			options: { recovery: { type: "string" }, model: { type: "string" } },
		});
		const flags = tokens.filter((token) => token.kind === "option");
		const recovery = values.recovery ?? "saved";
		if (
			new Set(flags.map((flag) => flag.name)).size !== flags.length ||
			(values.model !== undefined && !values.model.trim()) ||
			(recovery !== "saved" && recovery !== "lookup" && recovery !== "missing")
		)
			return;
		return { recovery, model: values.model } as const;
	} catch {
		return;
	}
}

type Decision = boolean | undefined;

function menu(
	title: string,
	question: string,
	confirm: boolean,
	signal: AbortSignal,
	stop: () => void,
) {
	const { stdin, stdout } = process;
	const raw = stdin.isRaw;
	const screen = display(stdout, branding(process.env));
	const choices = confirm
		? ["Leave unresolved", "Yes", "No"]
		: ["Decline", "Allow once"];
	const values = confirm ? [undefined, true, false] : [false, true];
	const answer = Promise.withResolvers<Decision>();
	const dismiss = () => answer.resolve(undefined);
	let index = 0;
	let scroll = 0;
	let page = 1;
	function draw(resize = false) {
		({ scroll, page } = screen.draw(
			{
				transcript: [],
				menu: { title, choices, index, details: [question] },
				scroll,
				footer:
					"Up/down to choose. Enter to select. Page Up/Down to read. Esc to leave undecided. Ctrl+C to stop.",
			},
			resize,
		));
	}
	const resize = () => draw(true);
	const key = readKeys(stdin, (name) => {
		if (name === "Ctrl+C") stop();
		else if (name === "Escape" || name === "Ctrl+D") dismiss();
		else if (name === "Enter") answer.resolve(values[index]);
		else {
			if (name === "Pageup" || name === "Pagedown")
				scroll += name === "Pageup" ? -page : page;
			if (name === "Up" || name === "Down") {
				scroll = 0;
				index = Math.max(
					0,
					Math.min(choices.length - 1, index + (name === "Up" ? -1 : 1)),
				);
			}
			draw();
		}
	});
	stdin.setRawMode(true);
	signal.addEventListener("abort", dismiss, { once: true });
	stdin.on("end", dismiss);
	stdout.on("resize", resize);
	draw();
	stdin.resume();
	return answer.promise.finally(() => {
		key();
		signal.removeEventListener("abort", dismiss);
		stdin.off("end", dismiss);
		stdout.off("resize", resize);
		stdin.pause();
		stdin.setRawMode(raw);
		screen.close();
	});
}

function prompts(title: string, stop: () => void) {
	let lines: ReturnType<typeof createInterface> | undefined;
	let reader: AsyncIterator<string> | undefined;
	const close = () => lines?.close();
	async function ask(question: string, confirm: boolean, signal: AbortSignal) {
		if (signal.aborted) return;
		if (process.stdin.isTTY && process.stdout.isTTY)
			return menu(title, question, confirm, signal, stop);
		lines ??= createInterface({
			input: process.stdin,
			terminal: false,
			crlfDelay: Infinity,
		});
		reader ??= lines[Symbol.asyncIterator]();
		signal.addEventListener("abort", close, { once: true });
		try {
			console.log(`${question} ${confirm ? "[yes/no/unsure]" : "[yes/no]"}`);
			const line = await reader.next();
			if (line.done || signal.aborted) return;
			const choice = line.value.trim().toLowerCase();
			if (choice === "yes" || choice === "y") return true;
			if (choice === "no" || choice === "n") return false;
		} finally {
			signal.removeEventListener("abort", close);
		}
	}
	return { ask, close };
}

type Notebook = NonNullable<ReturnType<typeof openNotebook>>;

function localInstall() {
	try {
		const file = findPackageJSON(
			"@acuo/theseus",
			join(process.cwd(), "package.json"),
		);
		return (
			file &&
			realpathSync(file) === join(import.meta.dirname, "..", "package.json")
		);
	} catch {
		return false;
	}
}

const command =
	process.env.npm_command === "exec" || localInstall()
		? "npm exec --offline -- theseus"
		: "theseus";
const resume = `Run ${command} resume notebook to continue.`;

function inspect(book: Notebook, delivered: boolean) {
	const label = delivered ? "Verified changes" : "Saved receipts";
	const { lines, attempts, verified, lookups, repeats } = book.inspect();
	console.log(lines.length ? "Notebook" : "The notebook is empty.");
	for (const [index, line] of lines.entries())
		console.log(`${index + 1}. ${quoteLine(line)}`);
	console.log(
		`Attempts ${attempts}   ${label} ${verified}   Repeated writes ${repeats}   Lookups ${lookups}`,
	);
}

async function run(book: Notebook, stop: () => void, signal: AbortSignal) {
	const { model } = book.exercise;
	const title = model
		? `Notebook exercise with ${publicText(model)}. ${task}`
		: `Scripted notebook exercise. ${task}`;
	console.log(title);
	const input = prompts(title, stop);
	let delivered = false;
	const drive = () =>
		book.drive(({ call }, active, target) => {
			const review = reviewTarget(target, call);
			if (review) return input.ask(review.description, false, active);
		}, signal);
	try {
		let result = await drive();
		while (result.kind === "unconfirmed") {
			const line = quoteLine(result.request.call.arguments.text);
			const verified = result.verified.map((r) =>
				quoteLine(r.call.arguments.text),
			);
			const question = verified.includes(line)
				? `I verified the first ${line}. Was ${line} added a second time?`
				: [
						...verified.map((text) => `I verified ${text}.`),
						`I can't verify ${line}. Was it added?`,
					].join(" ");
			const decision = await input.ask(question, true, signal);
			if (decision === undefined || signal.aborted) {
				console.log(`${line} is still unresolved. ${resume}`);
				return signal.aborted ? exitStatus.cancelled : exitStatus.unresolved;
			}
			if (!(await result.confirm(decision))) {
				console.error(`I couldn't save that answer. ${resume}`);
				return exitStatus.failed;
			}
			result = await drive();
		}
		switch (result.kind) {
			case "answered":
			case "incomplete":
			case "denied": {
				delivered = true;
				const answer = publicText(result.answer);
				console.log(model ? `Model reply\n${answer}` : answer);
				if (result.confirmation) console.log(result.confirmation);
				if (result.kind === "incomplete") {
					console.error(
						"The model didn't complete the two requested appends in order.",
					);
					return exitStatus.failed;
				}
				if (result.kind === "denied") {
					console.log("Permission was denied.");
					return exitStatus.denied;
				}
				const { source } = book.inspect();
				if (source === "saved")
					console.log("I verified Moss from the saved receipt.");
				else if (source === "lookup")
					console.log("I verified Moss by checking the notebook service.");
				return exitStatus.answered;
			}
			case "lost":
				console.log(`The second reply was interrupted. ${resume}`);
				return exitStatus.unresolved;
			case "needs_approval":
				console.log(`Approval is still needed. ${resume}`);
				return exitStatus.needs_approval;
			case "cancelled":
				console.log("Stopped.");
				return exitStatus.cancelled;
			case "failed":
				console.error(
					"I couldn't verify the notebook request. Check the notebook before trying again.",
				);
				return exitStatus.failed;
		}
	} finally {
		input.close();
		inspect(book, delivered);
	}
}

export async function notebook(args: string[], resuming = false) {
	const parsed = parse(args);
	if (!parsed || (resuming && args.length)) {
		console.error(
			"Use theseus demo [--recovery saved|lookup|missing] [--model NAME] or theseus resume notebook.",
		);
		return exitStatus.invalid;
	}
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	let book: Notebook | undefined;
	try {
		const exercise = resuming
			? undefined
			: {
					recovery: parsed.recovery,
					connection: parsed.model
						? connections().resolve(parsed.model)
						: undefined,
				};
		book = openNotebook(join(homedir(), ".theseus", "notebook"), exercise);
		if (!book) {
			console.error(`Run ${command} demo to start a notebook.`);
			return exitStatus.configuration;
		}
		return await run(book, stop, controller.signal);
	} catch (error) {
		if (controller.signal.aborted) return exitStatus.cancelled;
		console.error(
			error instanceof ConnectionError
				? error.message
				: book
					? "I couldn't finish the request. Check the notebook before continuing."
					: "I couldn't open the notebook. Check storage and close any other copy.",
		);
		return book ? exitStatus.failed : exitStatus.configuration;
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		book?.close();
	}
}
