import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const mode = process.argv[2];
const identity = { name: "studio", version: "1.0.0" };
const server = new Server(identity, {
	capabilities: { tools: { listChanged: true } },
});
const stamps = [];
let callId;

function record(entry) {
	process.stderr.write(`${JSON.stringify(entry)}\n`);
}

class StudioTransport extends StdioServerTransport {
	async send(message) {
		if (callId !== undefined && message.id === callId) {
			if (mode === "wrong-id") message = { ...message, id: "other" };
			record({ reply: message });
		}
		await super.send(message);
		if (mode === "wrong-id" && message.id === "other") await this.close();
	}
}
const transport = new StudioTransport();
transport.onmessage = ({ method, id, params }) => {
	if (method === "tools/call") callId = id;
	record({ method, id, params });
};
server.oninitialized = () =>
	record({
		server: identity,
		client: server.getClientVersion(),
		protocol: server.getNegotiatedProtocolVersion(),
	});
server.onclose = () => record({ closed: true });

const tool = {
	name: "stamp",
	description: "Stamp a color on the canvas.",
	inputSchema: {
		type: "object",
		properties: { color: { type: "string" } },
		required: ["color"],
		unevaluatedProperties: false,
	},
	outputSchema: {
		type: "object",
		properties: { color: { type: "string" }, mark: { type: "string" } },
		required: ["color", "mark"],
	},
};
let changed = false;
server.setRequestHandler("tools/list", async ({ params }) => {
	if (mode === "listing-error") throw new Error("Private discovery error");
	if (params?.cursor === "next") {
		if (changed)
			return { tools: [{ ...tool, inputSchema: { type: "object" } }] };
		if (mode === "changed") {
			changed = true;
			await server.notification({ method: "notifications/tools/list_changed" });
		}
		return { tools: [tool] };
	}
	return { tools: [{ ...tool, name: "other" }], nextCursor: "next" };
});
server.setRequestHandler("tools/call", async ({ params }, { mcpReq }) => {
	if (params.name !== tool.name || mode === "protocol")
		throw new Error("Private error");
	if (mode === "reject")
		return {
			isError: true,
			content: [{ type: "text", text: "Private error" }],
		};
	if (mode === "disconnect") {
		await transport.close();
		return;
	}
	if (mode === "cancel" || mode === "revoke") {
		await mcpReq.notify({
			method: "notifications/progress",
			params: {
				progressToken: mcpReq._meta.progressToken,
				progress: 1,
				message: "Private progress",
			},
		});
		await new Promise((resolve) =>
			mcpReq.signal.addEventListener("abort", resolve, { once: true }),
		);
		return;
	}
	const { color } = params.arguments;
	const mark = randomUUID();
	if (mode === "success") {
		stamps.push({ color, mark });
		record({ stamps, callId });
	}
	const result = {
		color: mode === "wrong-color" ? "gold" : color,
		mark: mode === "invalid-output" ? 0 : mark,
	};
	return {
		content: [{ type: "text", text: JSON.stringify(result) }],
		structuredContent: result,
	};
});
await server.connect(transport);
