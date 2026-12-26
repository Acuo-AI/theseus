import { readFileSync } from "node:fs";

export function readme(target: "package" | "preview") {
	const preview = target === "preview";
	const instructions = preview
		? "After [verifying this folder](#try-the-standalone-preview), run the examples here."
		: "The examples and tests come with the [standalone preview](#try-the-standalone-preview). Run these commands in that folder after verification.";
	const examples = [
		"collect",
		"calculator",
		"dispatch",
		"engine",
		"recovery",
	].map((name) => `node ${name}.mjs`);
	return readFileSync("README.md", "utf8")
		.replace(/^<h1>.*?<\/h1>/s, "# Theseus by Acuo")
		.replace(
			/^## Run the examples\n.*?```sh\n.*?```/ms,
			[
				"## Run the examples",
				"",
				instructions,
				"",
				"```sh",
				...examples,
				"```",
			].join("\n"),
		)
		.replace(
			"Run `mise exec -- node examples/orders.mjs` after building.",
			"In the standalone preview folder, run `node orders.mjs`.",
		)
		.replace(
			"during `mise run test`",
			"during [preview verification](#try-the-standalone-preview)",
		)
		.replace(/^## Prepare a package\n.*?(?=^## License$)/ms, "")
		.replaceAll(
			/\[([^\]\n]+)\]\((?:examples|test)\/([^/)\n]+)\)/g,
			(_, label, file) => {
				if (preview) return `[${label}](${file})`;
				const name = `\`${file}\``;
				return file === label ? name : `${label} (${name})`;
			},
		);
}
