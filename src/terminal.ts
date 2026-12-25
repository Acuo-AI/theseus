import { parseArgs } from "node:util";
import {
	hostModels,
	mcpAuthority,
	toolInventory,
	ConnectionError,
	openConversation,
	perform,
	scope,
	SetupError,
	type ClientOptions,
	type Conversation,
} from "./client.ts";
import type { HostResult } from "./host.js";
import { mcpAction } from "./mcp-actions.ts";
import { modelAction } from "./connections.ts";
import {
	attachmentContext,
	selectAttachment,
	type Attachment,
} from "./attachments.ts";
import { FileError } from "./file-paths.ts";
import { toolActions } from "./tool-actions.ts";
import { observe } from "./run.ts";
import { outputLine } from "./process-child.ts";
import {
	commandReports,
	exitStatus,
	messages,
	publicText,
	reviewTarget,
	actionText,
	unconfirmedText,
	type Evidence,
} from "./output.ts";
import {
	listSessions,
	previewSession,
	type ApprovalLabel,
	type SessionScope,
	type SessionSummary,
} from "./sessions.ts";
import { Editor, readKeys } from "./terminal-editor.ts";
import { branding, display, type View } from "./terminal-view.ts";

export interface Action {
	name: string;
	key?: string;
	help: string;
	run(
		shell: Terminal,
		argument: string,
		signal: AbortSignal,
	): void | Promise<void>;
}

const commands: Action[] = [
	modelAction(undefined, hostModels),
	...toolActions<Terminal>(toolInventory),
	mcpAction<Terminal>(
		(shell) => ({
			...scope(shell.options),
			approve: (request, signal, target) => {
				const label = reviewTarget(target, request.call);
				if (label) return shell.approval(label, signal);
			},
		}),
		mcpAuthority,
	),
	{
		name: "/attach",
		help: "Attach a text file to the next message. Include the path after /attach.",
		run: (shell, path) => shell.attach(path),
	},
	{
		name: "/new",
		key: "Ctrl+N",
		help: "Start a new conversation.",
		run: (shell) => shell.open(),
	},
	{
		name: "/sessions",
		key: "Ctrl+S",
		help: "Choose a saved conversation.",
		run: (shell, query) => shell.choose(query),
	},
	{
		name: "/help",
		key: "F1",
		help: "Show commands and keys.",
		run: (shell) => shell.help(),
	},
];

type PublicTurn = ReturnType<typeof previewSession>[number];

function outcomeText(turn: PublicTurn, compact = false) {
	const lines: string[] = [];
	const action = publicText(turn.approval?.description ?? "").replace(
		/\s+/g,
		" ",
	);
	const details = publicText(turn.approval?.details.join(", ") ?? "");
	if (turn.answer !== undefined) lines.push(publicText(turn.answer));
	else if (turn.stopped) lines.push(compact ? "Stopped." : messages.cancelled);
	else if (turn.approval === undefined) lines.push("Unfinished request.");
	else if (compact)
		lines.push(
			action || details
				? `Needs approval (${details || action})`
				: "Needs approval",
		);
	if (turn.changes.length) {
		const changes = turn.changes.flatMap((change) =>
			change ? [actionText(change)] : [],
		);
		const count =
			turn.changes.length === 1
				? "One change was confirmed."
				: `${turn.changes.length} changes were confirmed.`;
		if (compact && changes.length)
			lines.push(`Confirmed ${changes.join(", ")}`);
		else lines.push(count, ...changes);
	}
	if (turn.unconfirmed.length) lines.push(unconfirmedText(turn.unconfirmed));
	if (turn.approval !== undefined && !compact) {
		lines.push("Approval is still needed.");
		if (action) lines.push(details ? `${action} (${details})` : action);
		else if (details) lines.push(details);
	}
	return lines.join(compact ? " / " : "\n");
}

function picker(scope: SessionScope, matches: SessionSummary[]) {
	const line = (text: string) => publicText(text).replace(/\s+/g, " ").trim();
	const labels = matches.map(({ title, lastInput }) =>
		line(title === lastInput ? title : `${title} / ${lastInput}`),
	);
	const cache = new Map<number, { messages: string[]; last: string }>();
	function preview(index: number) {
		const saved = cache.get(index);
		if (saved) return saved;
		const turns = previewSession(scope, matches[index].id);
		const last = turns.at(-1);
		const result = {
			messages: turns.flatMap((turn) => [
				publicText(turn.input),
				outcomeText(turn),
			]),
			last: last ? outcomeText(last, true) : "",
		};
		cache.set(index, result);
		return result;
	}
	function distinguish(indices: number[]) {
		if (indices.length < 2) return;
		let groups = Map.groupBy(indices, (index) =>
			line(matches[index].lastAnswer ?? preview(index).last),
		);
		for (let i = 0; groups.size === 1; i++) {
			if (indices.every((index) => i >= preview(index).messages.length)) return;
			groups = Map.groupBy(indices, (index) =>
				line(preview(index).messages[i] ?? ""),
			);
		}
		for (const [detail, group] of groups) {
			if (detail) for (const index of group) labels[index] += ` / ${detail}`;
			distinguish(group);
		}
	}
	for (const group of Map.groupBy(
		labels.keys(),
		(index) => labels[index],
	).values())
		distinguish(group);
	return {
		labels,
		preview: (index: number) =>
			preview(index)
				.messages.map((message, i) => (i % 2 ? message : `> ${message}`))
				.join("\n"),
	};
}

type Menu = NonNullable<View["menu"]> & {
	preview?(index: number): string;
	choose(index: number | undefined, signal: AbortSignal): void | Promise<void>;
};
const navigation = "Up/down to choose. Enter to select. Esc to go back.";
const unavailable =
	"Check the project folder and close any other copy of this conversation.";

export class Terminal {
	readonly editor = new Editor();
	readonly options: ClientOptions;
	readonly actions = [...commands];
	private readonly screen: ReturnType<typeof display>;
	private readonly exit: (code: number) => void;
	private readonly output: NodeJS.WriteStream;
	session?: Conversation;
	private menu?: Menu;
	private transcript: string[] = [];
	private readonly commandLog = new Map<number, string[]>();
	private attachments: Attachment[] = [];
	private pastedPath?: string;
	private work: string[] = [];
	private notice = "";
	private pending = false;
	private replaceable = false;
	private active?: AbortController;
	private scroll = 0;
	private page = 1;

	constructor(
		options: ClientOptions,
		output: NodeJS.WriteStream,
		exit: (code: number) => void,
	) {
		this.options = options;
		this.output = output;
		this.exit = exit;
		this.screen = display(output, branding(process.env));
	}

	draw(resize = false) {
		const running = this.active;
		const footer = this.menu
			? this.menu.choices.length
				? this.menu.details
					? "PgUp/PgDn read. Enter selects.\nEsc leaves open. Ctrl+C stops."
					: this.menu.preview
						? `Tab to preview. ${navigation}`
						: navigation
				: "Up/down to scroll. Esc to go back."
			: running
				? running.signal.aborted
					? "Stopping."
					: "Ctrl+C to stop."
				: this.pending
					? this.replaceable
						? "Enter to continue. Type a new request to replace this one."
						: "Enter to continue. Ctrl+D to leave it saved."
					: "/help for keys. Ctrl+D to exit.";
		const frame = this.screen.draw(
			{
				menu: this.menu,
				editor: running ? undefined : this.editor,
				transcript: [
					...this.transcript,
					...this.work,
					...(this.attachments.length
						? [
								`Attached ${this.attachments.map((file) => publicText(file.name)).join(", ")}`,
							]
						: []),
					...(this.notice ? [this.notice] : []),
				],
				footer,
				scroll: this.scroll,
			},
			resize,
		);
		this.scroll = frame.scroll;
		this.page = frame.page;
	}

	present(
		title: string,
		choices: string[],
		choose: Menu["choose"],
		options?: Pick<Menu, "preview" | "details">,
	) {
		this.scroll = 0;
		this.menu = {
			title: publicText(title),
			choices: choices.map(publicText),
			index: 0,
			choose,
			...options,
		};
		this.draw();
	}

	show(message: string) {
		this.notice = publicText(message);
		this.draw();
	}

	private invoke(run: (signal: AbortSignal) => void | Promise<void>) {
		const controller = new AbortController();
		const failed = (error: unknown) => {
			if (controller.signal.aborted) return;
			if (!this.session) throw error;
			this.notice =
				error instanceof SetupError || error instanceof FileError
					? error.message
					: unavailable;
		};
		try {
			const task = run(controller.signal);
			if (task) {
				this.active = controller;
				this.draw();
				return task.catch(failed).finally(() => {
					if (this.active === controller) this.active = undefined;
					this.draw();
				});
			}
		} catch (error) {
			failed(error);
		}
		this.draw();
	}

	help() {
		this.present(
			[
				...this.actions.map((action) =>
					[action.name, action.key, action.help].filter(Boolean).join("  "),
				),
				"Enter  Send. Ctrl+J  Add a line.",
				"Arrows, Home, End  Move within your message.",
				"Page Up, Page Down  Read the transcript or approval details.",
				"Tab  Preview a conversation before opening it.",
				"Ctrl+C  Stop work or clear your message and attachments.",
				"Ctrl+D  Exit with any suspended work saved.",
			].join("\n"),
			[],
			() => {},
		);
	}

	private restore(session: Conversation) {
		const last = session.lastTurn();
		this.transcript = session
			.transcript()
			.flatMap((turn, index) => [
				`> ${publicText(turn.input)}`,
				...(this.commandLog.get(index) ?? []),
				outcomeText(turn),
			]);
		this.pending =
			!!last && last.status !== "answered" && last.status !== "cancelled";
		this.replaceable = this.pending && session.canReplacePrompt();
	}

	attach(path: string) {
		if (this.pending && !this.replaceable)
			return this.show("Continue the unfinished request or use /new first.");
		if (!path) return this.show("Type /attach followed by a file path.");
		if (
			path.length > 1 &&
			(path.startsWith('"') || path.startsWith("'")) &&
			path.endsWith(path[0])
		)
			path = path.slice(1, -1);
		this.attachments.push(selectAttachment(this.options, path));
		this.notice = "";
	}

	open(id?: string) {
		if (id && this.session?.id === id) return;
		const next = openConversation(this.options, { id });
		try {
			this.commandLog.clear();
			this.restore(next);
		} catch (error) {
			next.close();
			throw error;
		}
		this.session?.close();
		this.session = next;
		this.attachments = [];
		this.pastedPath = undefined;
		this.editor.take();
		this.notice = "";
		this.scroll = 0;
	}

	choose(query = "") {
		const project = scope(this.options);
		const all = listSessions(project);
		const search = query.trim().toLowerCase();
		const exact = all.filter(
			(item) => item.id === search || item.title.toLowerCase() === search,
		);
		const matches = exact.length
			? exact
			: all.filter((item) =>
					[item.title, item.lastInput].some((text) =>
						text.toLowerCase().includes(search),
					),
				);
		if (!matches.length) {
			const message = search
				? "No matching conversation in this project."
				: "No saved conversations in this project.";
			if (!this.session) throw new SetupError(message);
			this.notice = message;
			return;
		}
		if (search && matches.length === 1) return this.open(matches[0].id);
		const { labels, preview } = picker(project, matches);
		this.present(
			"Conversations, newest first",
			labels,
			(index) => {
				if (index !== undefined) this.open(matches[index].id);
				else if (!this.session) this.exit(0);
			},
			{ preview },
		);
	}

	approval(label: ApprovalLabel, signal: AbortSignal) {
		return new Promise<boolean | undefined>((resolve) => {
			const dismiss = () => {
				if (this.menu?.choose === choose) this.menu = undefined;
				resolve(undefined);
			};
			const choose = (index?: number) => {
				signal.removeEventListener("abort", dismiss);
				resolve(index === undefined ? undefined : index === 1);
			};
			if (signal.aborted) return dismiss();
			signal.addEventListener("abort", dismiss, { once: true });
			this.present(
				label.description || "Allow this action?",
				["Decline", "Allow once"],
				choose,
				{
					details: label.details,
				},
			);
		});
	}

	private async send(input?: string) {
		const session = this.session;
		if (!session) return;
		const controller = new AbortController();
		this.active = controller;
		const { signal } = controller;
		this.notice = "";
		this.scroll = 0;
		this.work = input ? [`> ${publicText(input)}`] : [];
		this.work.push("In progress");
		this.draw();
		const evidence: Evidence = { results: [], expected: [] };
		const view = observe(evidence);
		let completed: HostResult | undefined;
		const attachments = this.attachments;
		this.attachments = [];
		try {
			const context = attachmentContext(attachments, undefined, signal);
			completed = await perform({
				evidence,
				onDispatch: view.dispatch,
				onOutput: ({ text }) => {
					if (signal.aborted || controller !== this.active) return;
					this.work.push(text);
					this.draw();
				},
				options: this.options,
				session,
				input,
				context,
				attachments,
				replacePrompt: this.replaceable && input !== undefined,
				signal,
				approve: (request, access, target) => {
					if (signal.aborted || controller !== this.active) return;
					const label = view.approval(request);
					if (!label) return;
					const active = AbortSignal.any([signal, access]);
					if (target === undefined) return this.approval(label, active);
					const tool = this.options.host
						? evidence.tools?.find(({ name }) => name === request.call.name)
						: undefined;
					const review = reviewTarget(target, request.call, tool);
					if (review) return this.approval(review, active);
				},
				onEvent: (event) => {
					if (controller !== this.active) return;
					view.event(event);
					if (signal.aborted) return;
					if (event.kind === "progress") this.work.push(publicText(event.text));
					else if (event.kind === "candidate") {
						this.work = [];
						this.restore(session);
					}
					this.draw();
				},
			});
		} catch (error) {
			if (error instanceof FileError && input) this.editor.insert(input, true);
			if (
				error instanceof ConnectionError &&
				error.code === "context" &&
				input &&
				(!session.pendingSettings() || session.canReplacePrompt())
			) {
				this.editor.insert(input, true);
				this.attachments = attachments;
			}
			this.notice =
				error instanceof SetupError ||
				error instanceof ConnectionError ||
				error instanceof FileError
					? error.message
					: signal.aborted
						? "Check the saved request before trying again."
						: messages.failed;
		} finally {
			this.active = undefined;
			this.menu = undefined;
			this.work = [];
			const { outcome } = view.finish(completed, signal.aborted, session);
			const output = commandReports(evidence).flatMap(
				({ stdout, stderr, exitCode }) => [
					...(stdout ? [outputLine("stdout", stdout)] : []),
					...(stderr ? [outputLine("stderr", stderr)] : []),
					...(exitCode === 0 && !signal.aborted
						? ["The command exited with code 0."]
						: []),
				],
			);
			if (output.length)
				this.commandLog.set(session.transcript().length - 1, output);
			this.restore(session);
			if (outcome === "unresolved" && completed?.kind === "pending")
				this.notice = messages.unresolved;
			else if (
				outcome === "failed" &&
				!this.notice &&
				completed?.kind === "pending"
			)
				this.notice = messages.failed;
			this.draw();
		}
	}

	key(key: string, text?: string) {
		if (key === "Ctrl+C" && this.active) {
			this.active.abort();
		} else if (this.menu) {
			const menu = this.menu;
			if (key === "Ctrl+D" && !this.active) return this.exit(0);
			if (key === "Escape" || key === "Ctrl+C" || key === "Enter") {
				this.menu = undefined;
				this.scroll = 0;
				const selected =
					key === "Enter" && menu.choices.length ? menu.index : undefined;
				return this.invoke((signal) => menu.choose(selected, signal));
			}
			const preview = menu.preview;
			if (key === "Tab" && preview)
				return this.invoke(() =>
					this.present(preview(menu.index), [], () => {
						this.menu = menu;
						this.scroll = 0;
					}),
				);
			const page = key === "Pageup" || key === "Pagedown";
			if (page || key === "Up" || key === "Down") {
				const delta =
					(key === "Up" || key === "Pageup" ? -1 : 1) * (page ? this.page : 1);
				if (!menu.choices.length || (page && menu.details))
					this.scroll += delta;
				else
					menu.index = Math.max(
						0,
						Math.min(menu.choices.length - 1, menu.index + delta),
					);
			}
		} else if (key === "Pageup" || key === "Pagedown") {
			this.scroll = Math.max(
				0,
				this.scroll + (key === "Pageup" ? this.page : -this.page),
			);
		} else if (!this.active) {
			if (key === "Ctrl+D") return this.exit(0);
			const action = this.actions.find((action) => action.key === key);
			if (action) return this.invoke((signal) => action.run(this, "", signal));
			else if (key === "Ctrl+C") {
				this.editor.take();
				this.attachments = [];
				this.pastedPath = undefined;
				this.notice = "";
			} else if (key === "Enter") {
				if (this.pending && !this.editor.text && !this.attachments.length)
					return this.send();
				const { text } = this.editor;
				const pasted = this.editor.pasted && this.pastedPath !== text;
				this.pastedPath = undefined;
				if (
					this.pending &&
					!this.replaceable &&
					(pasted || !text.startsWith("/") || text.includes("\n"))
				)
					return this.show(
						"Continue the unfinished request or use /new first.",
					);
				this.editor.take();
				if (!text.trim()) return;
				if (!pasted && text.startsWith("/") && !text.includes("\n")) {
					const name = text.split(/\s/, 1)[0];
					const action = this.actions.find((item) => item.name === name);
					if (action)
						return this.invoke((signal) =>
							action.run(this, text.slice(name.length).trim(), signal),
						);
					else this.notice = "Unknown command. See /help.";
				} else return this.send(text);
			} else {
				this.scroll = 0;
				this.notice = "";
				this.pastedPath =
					key === "Paste" &&
					!this.editor.pasted &&
					/^\/attach\s+$/.test(this.editor.text) &&
					this.editor.caret === this.editor.text.length
						? this.editor.text + text
						: undefined;
				if (text) this.editor.insert(text, key === "Paste");
				else
					this.editor.edit(key, Math.max(1, (this.output.columns || 80) - 2));
			}
		}
		this.draw();
	}

	close() {
		this.active?.abort();
		this.screen.close();
		this.session?.close();
	}
}

function settings(args: string[], resume: boolean) {
	try {
		const { values, positionals, tokens } = parseArgs({
			args,
			options: {
				host: { type: "string" },
				model: { type: "string" },
				project: { type: "string" },
			},
			allowPositionals: resume,
			tokens: true,
		});
		const flags = tokens.filter((t) => t.kind === "option");
		if (
			new Set(flags.map((t) => t.name)).size !== flags.length ||
			positionals.length > 1 ||
			[...positionals, ...Object.values(values)].some((value) => !value.trim())
		)
			return;
		return { options: values, query: positionals[0] };
	} catch {
		return;
	}
}

export async function terminal(args: string[], resume: boolean) {
	const { stdin, stdout } = process;
	const parsed = settings(args, resume);
	if (!parsed) {
		console.error("Check the command and options. See theseus --help.");
		return exitStatus.invalid;
	}
	if (!stdin.isTTY || !stdout.isTTY) {
		console.error("Open a terminal to chat. For pipes, use theseus run.");
		return exitStatus.invalid;
	}
	const raw = stdin.isRaw;
	let diagnostic: string | undefined;
	const finished = Promise.withResolvers<number>();
	let stopped = false;
	const shell = new Terminal(parsed.options, stdout, (code) => {
		stopped = true;
		finished.resolve(code);
	});
	let task: Promise<void> | undefined;
	function key(name: string, text?: string) {
		if (stopped) return;
		try {
			const request = shell.key(name, text);
			if (request) task = request.catch(finished.reject);
		} catch (error) {
			finished.reject(error);
		}
	}
	const interrupt = () => key("Ctrl+C");
	const exit = () => {
		interrupt();
		stopped = true;
		finished.resolve(exitStatus.cancelled);
	};
	const resize = () => shell.draw(true);
	let release: (() => void) | undefined;
	try {
		if (resume) shell.choose(parsed.query);
		else shell.open();
		stdin.setRawMode(true);
		release = readKeys(stdin, key);
		stdin.on("end", exit);
		stdin.on("error", exit);
		stdout.on("resize", resize);
		stdout.on("error", exit);
		process.on("SIGINT", interrupt);
		process.on("SIGTERM", exit);
		process.on("SIGHUP", exit);
		shell.draw();
		stdin.resume();
		return await finished.promise;
	} catch (error) {
		diagnostic = error instanceof SetupError ? error.message : unavailable;
		return exitStatus.configuration;
	} finally {
		stopped = true;
		release?.();
		stdin.off("end", exit);
		stdin.off("error", exit);
		stdout.off("resize", resize);
		stdout.off("error", exit);
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", exit);
		process.off("SIGHUP", exit);
		stdin.pause();
		stdin.setRawMode(raw);
		await task;
		shell.close();
		if (diagnostic) console.error(diagnostic);
	}
}
