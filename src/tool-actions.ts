import type { ToolChoice } from "./permissions.js";
import type { Preference } from "./tool-settings.js";

type Shell = {
	options?: { host?: string; tools?: unknown };
	present(
		title: string,
		choices: string[],
		choose: (index?: number) => void,
		options?: { preview(index: number): string },
	): void;
	show(message: string): void;
};

const labels = {
	allowed: "Can run now",
	ask: "Needs approval",
	denied: "Denied by the host",
	revoked: "Access revoked",
	managed: "Decided by the host",
};

function configure(
	shell: Shell,
	tool: ToolChoice,
	permissions: boolean,
	signal: AbortSignal,
) {
	const { title, change, visible, status } = tool;
	if (!change) return shell.show(`Managed by the host  ${title}`);
	const save = (patch: Partial<Preference>, message: string) => {
		try {
			change(patch);
			shell.show(message);
		} catch {
			shell.show(
				"Couldn't save this choice. Reopen the menu and check your permissions.",
			);
		}
	};
	if (!permissions)
		return save(
			{ visible: !visible },
			visible
				? `“${title}” is hidden from the next request.`
				: `“${title}” is available for the next request.`,
		);
	if (status === "denied") return shell.show(`Denied by the host  ${title}`);
	const choices: [string, Preference["mode"]][] = [];
	if (status !== "revoked") choices.push(["Revoke access", "revoke"]);
	if (status !== "ask") choices.push(["Ask every time", "ask"]);
	if (tool.policy === "allowed" && status !== "allowed")
		choices.push([
			shell.options && !shell.options.host && !shell.options.tools
				? "Allow in this project"
				: "Use the host's permission",
			"default",
		]);
	shell.present(
		`${labels[status]}  ${title}`,
		choices.map(([label]) => label),
		(index) => {
			if (index === undefined || signal.aborted) return;
			const mode = choices[index][1];
			const next =
				mode === "default"
					? tool.policy
					: mode === "revoke"
						? "revoked"
						: "ask";
			if (next) save({ mode }, `${labels[next]}  ${title}`);
		},
		{
			preview: (index) => [choices[index][0], title, labels[status]].join("\n"),
		},
	);
}

export function toolActions<T extends Shell>(
	inventory: (
		shell: T,
		signal: AbortSignal,
	) => ToolChoice[] | Promise<ToolChoice[]>,
) {
	return ["/tools", "/permissions"].map((name) => {
		const permissions = name === "/permissions";
		return {
			name,
			help: permissions
				? "Review or revoke tool access."
				: "Choose the tools available to the model.",
			async run(shell: T, _argument: string, signal: AbortSignal) {
				let tools: ToolChoice[];
				try {
					tools = await inventory(shell, signal);
				} catch {
					if (!signal.aborted)
						shell.show(
							"Couldn't list the tools. Check your host and saved permissions.",
						);
					return;
				}
				if (signal.aborted) return;
				if (!tools.length) return shell.show("No tools are available.");
				const rows = tools.map(({ title, visible, status }) => {
					const state =
						permissions && visible
							? labels[status]
							: visible
								? "Shown"
								: "Hidden";
					return `${state}  ${title}`;
				});
				shell.present(
					permissions ? "Tool permissions" : "Choose a tool to show or hide",
					rows,
					(index) => {
						if (index !== undefined && !signal.aborted)
							configure(shell, tools[index], permissions, signal);
					},
					{ preview: (index) => rows[index] },
				);
			},
		};
	});
}
