import { stripVTControlCharacters } from "node:util";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { z } from "zod";

export const webErrors = {
	denied: "Permission to open this destination was denied.",
	approval:
		"Following the redirect needs approval. Continue in an interactive session.",
	address: "Check the address and try an HTTP or HTTPS page.",
	connection: "Check your search connection and enable JSON results.",
	search:
		"Couldn't search the web. Check your search connection and try again.",
	page: "Couldn't open the page. Check the address and your access.",
	empty: "I couldn't find readable text on that page.",
	redirect: "Couldn't follow the redirect. Check the destination address.",
};

export class WebError extends Error {
	constructor(code: keyof typeof webErrors) {
		super(webErrors[code]);
	}
}

export function address(value: string, base?: URL) {
	const target = URL.parse(value, base);
	if (
		!target ||
		!["http:", "https:"].includes(target.protocol) ||
		target.username ||
		target.password
	)
		throw new WebError(base ? "redirect" : "address");
	return target;
}

function clean(value: string) {
	return stripVTControlCharacters(value)
		.replace(/\r\n?/g, "\n")
		.replace(/\p{Cc}/gu, (c) => (c === "\n" || c === "\t" ? c : ""))
		.trim();
}

const hit = z.object({
	url: z.string(),
	title: z.string().nullish(),
	content: z.string().nullish(),
	snippet: z.string().nullish(),
});

export function searchResults(payload: unknown) {
	const response = z
		.object({ results: z.array(z.unknown()) })
		.safeParse(payload);
	if (!response.success) throw new WebError("connection");
	const results = [];
	for (const item of response.data.results) {
		const parsed = hit.safeParse(item);
		if (!parsed.success) continue;
		const { url, title, content, snippet } = parsed.data;
		try {
			results.push({
				url: address(url).href,
				title: clean(title ?? ""),
				snippet: clean(content ?? snippet ?? ""),
			});
		} catch {}
	}
	if (!results.length && response.data.results.length)
		throw new WebError("connection");
	return { kind: "search" as const, results };
}

const skip = new Set(["script", "style", "template", "iframe"]);
const block = new Set([
	"address",
	"article",
	"aside",
	"blockquote",
	"br",
	"caption",
	"dd",
	"details",
	"div",
	"dl",
	"dt",
	"fieldset",
	"figcaption",
	"figure",
	"footer",
	"form",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"header",
	"hr",
	"li",
	"main",
	"nav",
	"ol",
	"p",
	"pre",
	"section",
	"table",
	"td",
	"th",
	"tr",
	"ul",
]);

function html(source: string) {
	const pending: (DefaultTreeAdapterTypes.Node | string)[] = [parse(source)];
	const content: string[] = [];
	let title = "";
	while (pending.length) {
		const node = pending.pop();
		if (!node) continue;
		if (typeof node === "string") {
			content.push(node);
			continue;
		}
		if ("value" in node) content.push(node.value.replace(/\s+/g, " "));
		if (!("childNodes" in node)) continue;
		if ("tagName" in node) {
			if (
				skip.has(node.tagName) ||
				node.attrs.some(({ name }) => name === "hidden")
			)
				continue;
			if (node.tagName === "title") {
				const text = node.childNodes[0];
				if (text && "value" in text) title ||= clean(text.value);
				continue;
			}
			if (block.has(node.tagName)) {
				content.push("\n");
				pending.push("\n");
			}
		}
		for (let i = node.childNodes.length - 1; i >= 0; i--)
			pending.push(node.childNodes[i]);
	}
	const text = content
		.join("")
		.split("\n")
		.map(clean)
		.filter(Boolean)
		.join("\n");
	return { ...(title ? { title } : {}), text };
}

export async function pageContent(response: Response, target: URL) {
	const type = response.headers.get("content-type")?.toLowerCase() ?? "";
	const mime = type.split(";")[0].trim();
	if (
		mime &&
		!mime.startsWith("text/") &&
		!["application/xhtml+xml", "application/json", "application/xml"].includes(
			mime,
		)
	)
		throw new WebError("empty");
	const charset = type.match(/charset\s*=\s*["']?([^\s;"']+)/)?.[1];
	const source = new TextDecoder(charset).decode(await response.arrayBuffer());
	const page =
		mime === "text/html" ||
		mime === "application/xhtml+xml" ||
		(!mime && /^\s*<(?:!doctype html|html|head|body)\b/i.test(source))
			? html(source)
			: { text: clean(source) };
	if (!page.text) throw new WebError("empty");
	return { kind: "page" as const, url: target.href, ...page };
}
