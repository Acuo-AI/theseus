import type { ToolChoice } from "./permissions.js";
import type { Preference } from "./tool-settings.js";

type Shell = {
	present(
		title: string,
		choices: string[],
		choose: (index?: number) => void,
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
	if (!change) return shell.show(`${title}  Managed by the host`);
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
				? `${title} is hidden from the next request.`
				: `${title} is available for the next request.`,
		);
	if (status === "denied") return shell.show(`${title}  Denied by the host`);
	const choices: [string, Preference["mode"]][] = [];
	if (status !== "revoked") choices.push(["Revoke access", "revoke"]);
	if (status !== "ask")
		choices.push(["Ask every time", tool.policy === "ask" ? "default" : "ask"]);
	if (tool.policy === "allowed" && status !== "allowed")
		choices.push(["Use the host's permission", "default"]);
	shell.present(
		`${title}  ${labels[status]}`,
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
			if (next) save({ mode }, `${title}  ${labels[next]}`);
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
				const tools = await inventory(shell, signal);
				if (signal.aborted) return;
				if (!tools.length) return shell.show("No tools are available.");
				shell.present(
					permissions ? "Tool permissions" : "Choose a tool to show or hide",
					tools.map(
						({ title, visible, status }) =>
							`${title}  ${permissions && visible ? labels[status] : visible ? "Shown" : "Hidden"}`,
					),
					(index) => {
						if (index !== undefined && !signal.aborted)
							configure(shell, tools[index], permissions, signal);
					},
				);
			},
		};
	});
}
