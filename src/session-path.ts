import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionScope } from "./sessions.js";

export function sessionFolder({ directory, project, host }: SessionScope) {
	const home = directory ?? join(homedir(), ".theseus", "sessions");
	const key = createHash("sha256")
		.update(
			JSON.stringify([realpathSync(project ?? process.cwd()), host ?? null]),
		)
		.digest("hex");
	return join(home, key);
}
