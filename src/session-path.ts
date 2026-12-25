import { projectRoot } from "./file-paths.ts";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionScope } from "./sessions.js";

export function sessionFolder({ directory, project, host }: SessionScope) {
	const home = directory ?? join(homedir(), ".theseus", "sessions");
	const key = createHash("sha256")
		.update(JSON.stringify([projectRoot(project), host ?? null]))
		.digest("hex");
	return join(home, key);
}
