import { createToolAccess } from "../src/permissions.ts";
import { processTool } from "../src/processes.ts";
import { createToolSettings } from "../src/tool-settings.ts";

const { scope, request } = JSON.parse(process.argv[2]);
const command = processTool({
	...scope,
	lookupChange() {
		process.exit(23);
	},
});
const access = createToolAccess({
	store: { load: () => undefined, commit: () => false },
	journal: { load: () => undefined, commit: () => false },
	settings: createToolSettings(scope),
	tools: () => [command],
	approve: () => true,
});
const [handler] = access.handlers();
const signal = await handler.authorize(request, new AbortController().signal);
if (signal instanceof AbortSignal)
	await handler.execute(request, { signal, progress() {} });
