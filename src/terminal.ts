import { inspectionActions } from "./inspection-command.ts";
import { checkHost } from "./project-check.ts";
import { parseArgs } from "node:util";
import {
	hostModels,
	mcpAuthority,
	summaryHost,
	toolInventory,
	ConnectionError,
	openConversation,
	inspectInput,
	scope,
	SetupError,
	type ClientOptions,
	type Conversation,
} from "./client.ts";
import { mcpAction } from "./mcp-actions.ts";
import type { QueuedRequest } from "./queue.js";
import { foreground, queueAction } from "./terminal-work.ts";
import { compactAction } from "./compaction.ts";
import { choices, projects, startup, moved } from "./first-launch.ts";
import { openModels, type ModelForm } from "./model-picker.ts";
import { connections, modelAction } from "./connections.ts";
import {
	attachmentContext,
	selectAttachment,
	type Attachment,
} from "./attachments.ts";
import { FileError } from "./file-paths.ts";
import { toolActions } from "./tool-actions.ts";
import { outputLine } from "./process-child.ts";
import {
	commandReports,
	reviewTarget,
	exitStatus,
	messages,
	publicText,
	actionText,
	unconfirmedText,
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

const compact = compactAction<Terminal>(summaryHost);

const commands: Action[] = [
	modelAction(undefined, hostModels),
	compact,
	...toolActions<Terminal>(toolInventory),
	...inspectionActions,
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

function outcomeText(turn: PublicTurn, compact = false, hideAnswer = false) {
	const lines: string[] = [];
	const action = publicText(turn.approval?.description ?? "").replace(
		/\s+/g,
		" ",
	);
	const details = publicText(turn.approval?.details.join(", ") ?? "");
	if (turn.answer !== undefined) {
		if (!hideAnswer) lines.push(publicText(turn.answer));
	} else if (turn.stopped)
		lines.push(compact ? "Stopped." : messages.cancelled);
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
	private paused?: Menu;
	private operation?: ReturnType<typeof foreground>;
	private compactAfter = false;
	private summarizing = false;
	private submitted?: string;
	private leavingApproval = false;
	private waiting: QueuedRequest[] = [];
	private transcript: string[] = [];
	private readonly commandLog = new Map<number, string[]>();
	private attachments: Attachment[] = [];
	private pastedPath?: string;
	private work: string[] = [];
	private notice = "";
	private pending = false;
	private replaceable = false;
	private active?: AbortController;
	private readonly finishing = new Map<string, AbortController>();
	demo = false;
	private setup?: "project" | "model";
	private form?: ModelForm & { editor: Editor };
	private stopDiscovery?: () => void;
	private filter?: (key: string, text?: string) => boolean;
	private closed = false;
	private pickingModel = false;
	private replaceProject = false;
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

	start(resume: boolean, query?: string) {
		const setup = startup(
			this.options,
			resume,
			() => connections().list().length > 0,
		);
		if (resume) {
			if (setup?.problem) throw new SetupError(setup.problem);
			return this.choose(query);
		}
		if (setup) {
			this.replaceProject = setup.problem === moved;
			this.welcome(setup.problem);
		} else this.open();
	}

	private welcome(problem = "") {
		this.endPicker();
		this.pickingModel = false;
		this.setup = undefined;
		this.editor.take();
		this.session?.close();
		this.session = undefined;
		this.notice = "";
		this.scroll = 0;
		this.menu = {
			brand: true,
			title: problem,
			choices,
			index: 0,
			choose: (index) => {
				if (index === undefined) return this.exit(0);
				if (index === 0) {
					this.demo = true;
					return this.exit(0);
				}
				if (index === 1) {
					try {
						this.open();
					} catch {
						this.welcome(
							"I can't open a conversation. Check storage with theseus doctor.",
						);
						return;
					}
					this.setup = "model";
					this.openModels(connections());
				} else {
					this.setup = "project";
					this.notice =
						"Enter the path to a trusted host file. Opening it runs the project's code.";
				}
			},
		};
	}

	private endPicker() {
		this.stopDiscovery?.();
		this.stopDiscovery = undefined;
		this.filter = undefined;
		this.form?.editor.take();
		this.form = undefined;
	}

	openModels(profiles: ReturnType<typeof connections>) {
		try {
			profiles.list();
		} catch {
			const text =
				"Check the model settings and permissions in ~/.theseus. Run theseus doctor for details.";
			if (this.setup === "model") this.welcome(text);
			else this.show(text);
			return;
		}
		this.pickingModel = true;
		this.endPicker();
		this.notice = "";
		openModels(
			{
				watch: (stop) => {
					if (this.closed) stop();
					else this.stopDiscovery = stop;
				},
				progress: (text) => this.show(text),
				ask: (form) => {
					this.endPicker();
					this.notice = "";
					this.form = { ...form, editor: new Editor() };
					this.draw();
				},
				menu: (title, items, pick, search) => {
					if (this.closed) return () => {};
					this.endPicker();
					this.notice = "";
					let indices = items.map((_, i) => i);
					this.present(title, items, (index, signal) => {
						this.endPicker();
						return pick(
							index === undefined ? undefined : indices[index],
							signal,
						);
					});
					const menu = this.menu;
					if (search && menu) {
						const filter = new Editor();
						this.filter = (key, text) => {
							if (key === "Backspace")
								filter.edit(key, Math.max(1, this.output.columns));
							else if (text)
								filter.insert(publicText(text).replace(/\s+/g, " "));
							else return false;
							const term = filter.text.trim().toLowerCase();
							indices = items.flatMap((item, i) =>
								item.toLowerCase().includes(term) ? [i] : [],
							);
							menu.title = term
								? "Filter  " +
									publicText(filter.text) +
									(indices.length ? "" : "   No matches")
								: title;
							menu.choices = indices.map((i) => publicText(items[i]));
							menu.index = 0;
							this.scroll = 0;
							this.draw();
							return true;
						};
					}
					return (updated) => {
						if (this.closed || !menu || this.menu !== menu) return;
						menu.choices = updated.map(publicText);
						indices = updated.map((_, i) => i);
						this.draw();
					};
				},
				done: (selection) => {
					this.pickingModel = false;
					this.endPicker();
					if (!selection) {
						if (this.setup === "model") this.welcome();
						else this.show("");
						return;
					}
					this.options.selection?.discard?.();
					this.options.selection = selection;
					this.options.model = selection.connection.name;
					this.modelReady(
						selection.confirm
							? "The server doesn't list models. I'll save this connection after a successful reply."
							: "The next request will use " + selection.connection.name + ".",
					);
				},
			},
			profiles,
		);
	}

	private modelReady(message: string) {
		const selected = this.options.selection;
		if (!selected) return this.show(message);
		this.setup = undefined;
		if (this.replaceProject) {
			const { useModel } = projects();
			const confirm = selected.confirm;
			if (confirm)
				selected.confirm = () => {
					confirm();
					useModel();
				};
			else {
				try {
					useModel();
				} catch {
					return this.show(
						"The model is ready. I couldn't change the saved project. Check access to ~/.theseus/projects.",
					);
				}
			}
		}
		this.show(message);
	}

	private async submitSetup(text: string, signal: AbortSignal) {
		if (this.setup === "model") {
			await modelAction().run(
				{
					options: this.options,
					present: this.present.bind(this),
					openModels: this.openModels.bind(this),
					show: (message) => this.modelReady(message),
				},
				text.replace(/^\/model(?:\s+|$)/, ""),
				signal,
			);
			return;
		}
		this.notice = "";
		try {
			const saved = projects();
			const project = saved.select(text);
			await checkHost(project, signal);
			const session = openConversation(project);
			try {
				signal.throwIfAborted();
				saved.save(project.host);
			} catch (error) {
				session.close();
				throw error;
			}
			Object.assign(this.options, project);
			this.session = session;
			this.setup = undefined;
			this.notice = "";
		} catch {
			this.notice = signal.aborted
				? "Stopped. Choose a host file or press Esc."
				: "I couldn't open that project. Check the host file, its createHost export and your storage.";
		}
	}

	draw(resize = false) {
		const running = this.active;
		if (this.form) {
			let editor = this.form.editor;
			if (this.form.hidden) {
				const masked = new Editor();
				if (editor.text) masked.insert("********");
				editor = masked;
			}
			this.screen.draw(
				{
					editor,
					transcript: [this.form.title],
					footer: "Enter to continue. Esc to go back.",
					scroll: 0,
				},
				resize,
			);
			return;
		}
		const footer = this.menu?.brand
			? "Up/down. Enter opens. Esc exits."
			: this.menu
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
						: this.summarizing
							? "Enter to send instead. Ctrl+C to stop."
							: this.operation?.editable()
								? "Enter to correct. Ctrl+Q to queue. Ctrl+C to stop."
								: this.operation
									? "Ctrl+Q to queue. Ctrl+C to stop."
									: "Ctrl+C to stop."
					: this.setup
						? "Enter to continue. Esc to go back."
						: this.pending
							? this.replaceable
								? "Enter to continue. Type a new request to replace this one."
								: "Enter to continue. Ctrl+D to leave it saved."
							: this.waiting.length
								? "Enter to start the next request. Ctrl+D to leave it saved."
								: "/help for keys. Ctrl+D to exit.";
		const frame = this.screen.draw(
			{
				menu: this.menu,
				editor:
					running && !this.operation && !this.summarizing
						? undefined
						: this.editor,
				transcript: [
					...this.transcript,
					...this.work,
					...(this.attachments.length
						? [
								`Attached ${this.attachments.map((file) => publicText(file.name)).join(", ")}`,
							]
						: []),
					...this.waiting.map((item) => `Waiting  ${publicText(item.input)}`),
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
				...[...this.actions, queueAction].map((action) =>
					[action.name, action.key, action.help].filter(Boolean).join("  "),
				),
				"Enter  Send or correct a request.",
				"Enter on a blank line  Continue.",
				"Ctrl+C  Stop work or clear your draft and attachments.",
				"Ctrl+D  Exit and keep saved work.",
				"Ctrl+J  Add a line.",
				"Arrows, Home, End  Move within your message.",
				"Page Up, Page Down  Read the transcript or approval details.",
				"Tab  Preview a conversation before opening it.",
			].join("\n"),
			[],
			() => {},
		);
	}

	private restore(session: Conversation, hide?: "turn" | "answer") {
		const last = session.lastTurn();
		this.waiting = session.requests.waiting();
		const turns = session.transcript();
		if (hide === "turn") turns.pop();
		this.transcript = turns.flatMap((turn, index) =>
			[
				`> ${publicText(turn.input)}`,
				...(this.commandLog.get(index) ?? []),
				outcomeText(
					turn,
					false,
					hide === "answer" && index === turns.length - 1,
				),
			].filter(Boolean),
		);
		this.pending =
			!!last && last.status !== "answered" && last.status !== "cancelled";
		this.replaceable = this.pending && session.canReplacePrompt();
	}

	attach(path: string) {
		if (
			this.pending &&
			!this.operation &&
			!this.replaceable &&
			!this.session?.requests.current()
		)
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
				if (this.paused?.choose === choose) this.paused = undefined;
				resolve(undefined);
			};
			const choose = (index?: number) => {
				signal.removeEventListener("abort", dismiss);
				resolve(index === undefined ? undefined : index === 1);
			};
			if (signal.aborted) return dismiss();
			signal.addEventListener("abort", dismiss, { once: true });
			if (this.editor.text || this.menu) {
				this.paused = {
					title: publicText(label.description || "Allow this action?"),
					choices: ["Decline", "Allow once"],
					index: 0,
					choose,
					details: label.details,
				};
				this.draw();
				return;
			}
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

	private async summarize(signal: AbortSignal) {
		this.summarizing = true;
		this.draw();
		try {
			await compact.run(this, "", signal);
		} finally {
			this.summarizing = false;
		}
	}

	private resumeInput(): Promise<void> | void {
		const key = this.submitted;
		this.submitted = undefined;
		if (key) return this.key(key);
	}

	private async send(input?: string, queued?: QueuedRequest, change?: string) {
		const session = this.session;
		if (!session) return;
		let withheld = false;
		let controller = new AbortController();
		const attachments = queued ? [] : this.attachments;
		if (!queued) this.attachments = [];
		try {
			for (;;) {
				this.active = controller;
				const { signal } = controller;
				const pendingMaintenance: Promise<unknown>[] = [];
				this.notice = "";
				this.scroll = 0;
				if (this.pending) this.restore(session, "turn");
				const current = (prompt: string) => {
					this.work = [`> ${publicText(prompt)}`, "In progress"];
					this.waiting = session.requests
						.waiting()
						.filter((item) => item.id !== queued?.id);
					this.draw();
				};
				const context = queued
					? queued.context
					: attachmentContext(attachments, undefined, signal);
				const operation = foreground({
					options: this.options,
					pendingMaintenance,
					context: change ? undefined : context,
					attachments: change || queued ? undefined : attachments,
					finished: (evidence) => {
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
					},
					restore: (input) => this.editor.insert(input, true),
					session,
					signal,
					current,
					answered: () => {
						if (this.operation !== operation) return;
						this.work = [];
						this.restore(session);
						this.draw();
					},
					progress: (text) => {
						if (this.operation !== operation) return;
						this.work.push(text);
						this.draw();
					},
					onCompaction: (message) => {
						if (this.operation === operation && !signal.aborted)
							this.show(message);
					},
					replacePrompt: this.replaceable && input !== undefined,
					approve: (label, access) =>
						this.operation === operation && !access.aborted
							? this.approval(label, access)
							: Promise.resolve(undefined),
				});
				this.operation = operation;
				current(input ?? session.lastTurn()?.input ?? "");
				const result = operation.run(input, queued);
				if (change) operation.correct(change, context, attachments);
				const response = await result;
				this.trackMaintenance(session.id, controller, pendingMaintenance);
				if (
					response.outcome === "unresolved" &&
					response.completed?.kind === "pending"
				)
					this.notice = messages.unresolved;
				else if (
					response.outcome === "failed" &&
					response.completed?.kind === "pending"
				)
					this.notice = messages.failed;
				this.work = [];
				this.restore(session);
				if (this.compactAfter && !signal.aborted) {
					this.compactAfter = false;
					this.operation = undefined;
					await this.summarize(signal);
				}
				if (
					signal.aborted ||
					this.pending ||
					session.lastTurn()?.status !== "answered" ||
					!this.waiting.length
				)
					break;
				queued = this.waiting[0];
				input = queued.input;
				change = undefined;
				controller = new AbortController();
			}
		} catch (error) {
			const { signal } = controller;
			withheld = this.operation?.awaitingDelivery() ?? false;
			if (error instanceof FileError && input && !queued)
				this.editor.insert(input, true);
			if (
				error instanceof ConnectionError &&
				error.code === "context" &&
				input &&
				!queued &&
				(!session.pendingSettings() || session.canReplacePrompt())
			) {
				this.editor.insert(input, true);
				this.attachments = attachments;
			}
			this.notice = withheld
				? "The request failed. Use Tab in /sessions to check the saved reply."
				: error instanceof SetupError ||
						error instanceof ConnectionError ||
						error instanceof FileError
					? error.message
					: signal.aborted
						? error === signal.reason
							? messages.cancelled
							: "Check the saved request before trying again."
						: messages.failed;
		} finally {
			this.active = undefined;
			this.operation = undefined;
			this.leavingApproval = false;
			this.compactAfter = false;
			this.menu = undefined;
			this.paused = undefined;
			this.work = [];
			this.restore(session, withheld ? "answer" : undefined);
			this.draw();
		}
		return this.resumeInput();
	}

	private trackMaintenance(
		session: string,
		controller: AbortController,
		work: Promise<unknown>[],
	) {
		this.finishing.delete(session);
		if (!work.length) return;
		this.finishing.set(session, controller);
		void Promise.allSettled(work).then(() => {
			if (this.finishing.get(session) === controller)
				this.finishing.delete(session);
		});
	}

	private enqueue(input: string) {
		const session = this.session;
		if (!session) return;
		if (!input.trim())
			return this.show("Type a separate request, then press Ctrl+Q.");
		if (!this.operation && !this.pending && !this.waiting.length) {
			this.editor.take();
			return this.send(input);
		}
		try {
			inspectInput(this.options, input);
			const context = attachmentContext(this.attachments);
			if (context) inspectInput(this.options, context);
			const item = session.requests.add(input, context, (runId) => {
				if (!this.options.host && !this.options.tools)
					for (const file of this.attachments) file.remember(runId);
			});
			this.attachments = [];
			this.pastedPath = undefined;
			this.waiting.push(item);
			this.editor.take();
			this.menu = this.paused;
			this.paused = undefined;
			this.notice = "";
			this.draw();
		} catch (error) {
			if (
				error instanceof ConnectionError ||
				error instanceof SetupError ||
				error instanceof FileError
			)
				return this.show(error.message);
			this.show("Couldn't save the request. Check storage and try again.");
		}
	}

	private edit(key: string, text?: string) {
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
		else this.editor.edit(key, Math.max(1, (this.output.columns || 80) - 2));
	}

	key(key: string, text?: string) {
		if (this.form) {
			const { editor, submit } = this.form;
			if (key === "Ctrl+D") {
				this.endPicker();
				return this.exit(0);
			}
			if (key === "Escape" || key === "Ctrl+C" || key === "Enter") {
				const value = editor.take();
				this.form = undefined;
				return this.invoke((s) =>
					submit(key === "Enter" ? value.text : undefined, s),
				);
			}
			if (text) editor.insert(text, key === "Paste");
			else editor.edit(key, Math.max(1, (this.output.columns || 80) - 2));
			this.draw();
			return;
		}
		if (this.menu && this.setup === "model" && text === "/" && !this.filter) {
			this.endPicker();
			this.pickingModel = false;
			this.menu = undefined;
			this.editor.insert(text);
			this.draw();
			return;
		}
		if (this.leavingApproval) {
			this.submitted = undefined;
			if (
				key === "Ctrl+D" ||
				(key === "Enter" &&
					!this.editor.pasted &&
					this.editor.text.startsWith("/"))
			) {
				this.submitted = key;
				return;
			}
		}
		if (
			this.operation &&
			this.menu?.choices.length &&
			(text || key === queueAction.key || key === "F1")
		) {
			this.paused = this.menu;
			this.menu = undefined;
		}
		if (
			(key === "Ctrl+C" ||
				(key === "Escape" && (this.setup || this.pickingModel))) &&
			this.active
		) {
			this.submitted = undefined;
			this.active.abort();
		} else if (this.menu) {
			const menu = this.menu;
			if (this.filter?.(key, text)) return;
			if (this.filter && key === "Enter" && !menu.choices.length) return;
			if (key === "Ctrl+D" && !this.active) return this.exit(0);
			if (key === "Escape" || key === "Ctrl+C" || key === "Enter") {
				if (key === "Escape" && menu.details && this.operation)
					this.leavingApproval = true;
				this.menu = this.paused;
				this.paused = undefined;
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
		} else if (this.summarizing && this.active && !this.active.signal.aborted) {
			if (key === "Enter" || key === queueAction.key) {
				if (!this.editor.text.trim()) return;
				this.submitted = key;
				this.active.abort();
			} else this.edit(key, text);
		} else if (
			!this.active ||
			(this.operation && !this.active.signal.aborted)
		) {
			if (!this.active && key === "Ctrl+D") return this.exit(0);
			if (this.setup) {
				if (key === "Escape" || key === "Ctrl+C") {
					this.welcome();
					this.draw();
					return;
				}
				if (key === "Enter") {
					const { text } = this.editor.take();
					if (text.trim())
						return this.invoke((signal) => this.submitSetup(text, signal));
				} else if (text) this.editor.insert(text, key === "Paste");
				else
					this.editor.edit(key, Math.max(1, (this.output.columns || 80) - 2));
				this.draw();
				return;
			}
			if (key === "Escape" && this.paused) {
				this.menu = this.paused;
				this.paused = undefined;
				this.editor.take();
			} else if (key === "F1") this.help();
			else if (key === queueAction.key) return this.enqueue(this.editor.text);
			else if (key === "Enter") {
				const { text } = this.editor;
				const pasted = this.editor.pasted && this.pastedPath !== text;
				this.pastedPath = undefined;
				if (!text.trim()) {
					if (this.active || this.attachments.length) return;
					if (this.pending) return this.send();
					const next = this.waiting[0];
					if (next) return this.send(next.input, next);
					return;
				}
				if (!pasted && text.startsWith("/") && !text.includes("\n")) {
					const name = text.split(/\s/, 1)[0];
					const argument = text.slice(name.length).trim();
					if (name === queueAction.name) return this.enqueue(argument);
					if (this.operation && name === compact.name && !argument) {
						this.editor.take();
						this.compactAfter = true;
						this.menu = this.paused;
						this.paused = undefined;
						return this.show("I'll summarize after this request.");
					}
					if (this.operation && name !== "/help" && name !== "/attach")
						return this.show("Finish or stop this request first.");
					this.editor.take();
					const action = this.actions.find((item) => item.name === name);
					if (action === compact && !argument)
						return this.invoke((signal) => this.summarize(signal))?.then(() =>
							this.resumeInput(),
						);
					if (action)
						return this.invoke((signal) => action.run(this, argument, signal));
					this.notice = "Unknown command. See /help.";
				} else if (this.operation) {
					try {
						inspectInput(this.options, text);
						const context = attachmentContext(this.attachments);
						if (!this.operation.correct(text, context, this.attachments))
							return this.show(
								"Use Ctrl+Q to queue a separate request with this host.",
							);
						this.editor.take();
						this.attachments = [];
					} catch (error) {
						this.show(
							error instanceof ConnectionError ||
								error instanceof SetupError ||
								error instanceof FileError
								? error.message
								: messages.failed,
						);
					}
				} else if (this.pending && !this.replaceable) {
					const status = this.session?.requests.current()?.current.status;
					if (status !== "waiting" && status !== "suspended")
						return this.show(
							"Continue the unfinished request or use /new first.",
						);
					this.editor.take();
					return this.send(undefined, undefined, text);
				} else {
					this.editor.take();
					return this.send(text);
				}
			} else {
				const action =
					!this.active && this.actions.find((item) => item.key === key);
				if (action)
					return this.invoke((signal) => action.run(this, "", signal));
				if (key === "Ctrl+C") {
					if (this.session && !this.editor.text && !this.attachments.length)
						this.finishing.get(this.session.id)?.abort();
					this.editor.take();
					this.attachments = [];
					this.pastedPath = undefined;
					this.notice = "";
				} else this.edit(key, text);
			}
		}
		this.draw();
	}

	close() {
		this.closed = true;
		this.endPicker();
		this.active?.abort();
		for (const controller of this.finishing.values()) controller.abort();
		this.screen.close();
		this.session?.close();
		this.options.selection?.discard?.();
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
		stdin.setRawMode(true);
		release = readKeys(stdin, key);
		stdin.on("end", exit);
		stdin.on("error", exit);
		stdout.on("resize", resize);
		stdout.on("error", exit);
		process.on("SIGINT", interrupt);
		process.on("SIGTERM", exit);
		process.on("SIGHUP", exit);
		shell.start(resume, parsed.query);
		shell.draw();
		stdin.resume();
		const code = await finished.promise;
		if (!shell.demo || code) return code;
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
	return (await import("./notebook-command.ts")).notebook([]);
}
