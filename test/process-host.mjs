import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createHarness } from "@acuo/theseus";
import { createRecoverableDispatcher } from "@acuo/theseus/tools";

export const folder = "folder with spaces";
export const words = ["one two", "", "雪", '"literal"', "a&&b", "$HOME", "c\\"];
const allowed = [
	"echo",
	"credentials",
	"stream",
	"fail",
	"partial",
	"before",
	"after",
	"tree",
	"handoff",
	"direct",
	"lost",
	"delayed",
	"missing",
];

export function commandFor(mode) {
	return {
		executable: mode === "missing" ? "unavailable-program" : "node",
		args: ["task.cjs", mode, ...(mode === "echo" ? words : [])],
		cwd: folder,
	};
}

export function createHost({
	localCommand,
	manageTools,
	modelName,
	connectModel,
}) {
	const { store, journal } = connectModel();
	const cwd = realpathSync.native(folder);
	const command = localCommand({
		access(request) {
			if (!request) return "ask";
			return allowed.some((mode) =>
				isDeepStrictEqual(request, {
					...commandFor(mode),
					cwd,
					path:
						mode === "missing"
							? undefined
							: realpathSync.native(process.execPath),
				}),
			)
				? "allowed"
				: "ask";
		},
		lookupChange(request) {
			const mode = request.call.arguments.args[1];
			if (mode === "delayed") {
				const path = resolve(cwd, "delayed.receipt");
				if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
				return;
			}
			if (
				!["after", "lost", "tree", "handoff", "direct", "partial"].includes(
					mode,
				)
			)
				return;
			const record = resolve(cwd, `${mode}.change`);
			if (existsSync(record) && readFileSync(record, "utf8") === "one\n")
				return { ...request, receipt: { value: "confirmed by owner" } };
		},
	});
	const execute = command.handler.execute;
	command.handler.execute = async (request, context) => {
		const result = await execute(request, context);
		const mode = request.call.arguments.args[1];
		if (mode === "after") process.emit("SIGINT");
		if (mode === "delayed") {
			if (readFileSync(resolve(cwd, "delayed.change"), "utf8") === "one\n")
				writeFileSync(
					resolve(cwd, "delayed.receipt"),
					JSON.stringify({
						...request,
						receipt: { value: "confirmed by owner" },
					}),
				);
			return;
		}
		if (mode !== "lost") return result;
	};
	const commit = journal.commit;
	journal.commit = async (next, previous) => {
		const ok = await commit(next, previous);
		const entry = next.entries[0];
		if (
			ok &&
			entry.kind === "started" &&
			entry.call.arguments.args[1] === "before"
		)
			process.emit("SIGINT");
		return ok;
	};
	const policy = manageTools(() => [command]);
	const model = async function* ({ input, results }) {
		if (results.length) yield { kind: "candidate", text: "Finished." };
		else {
			const args = commandFor(input.startsWith("different") ? "echo" : input);
			if (input === "different args") args.args.push("different");
			if (input === "different cwd") args.cwd = ".";
			yield {
				kind: "calls",
				calls: [{ id: "first", name: "run_command", arguments: args }],
			};
		}
	};
	return {
		store,
		journal,
		modelName,
		inventory: policy.inventory,
		harness: createHarness({ store, model, verifyResult: policy.verifyResult }),
		dispatcher: createRecoverableDispatcher({ store, journal, ...policy }),
	};
}
