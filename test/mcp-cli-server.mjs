import { appendFileSync } from "node:fs";

const log = process.argv[3];
process.stderr.write = (line) => {
	appendFileSync(log, line);
	return true;
};
await import("./mcp-server.mjs");
