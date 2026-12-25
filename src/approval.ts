import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import { stripVTControlCharacters } from "node:util";
import type { Json, Tool } from "./index.js";

type Schema = Tool["schema"];

function object(value: Json | undefined): value is Schema {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function words(value: string) {
	return stripVTControlCharacters(value)
		.replace(/[\p{Cc}\p{Cf}]/gu, "")
		.replace(/([a-z\d])([A-Z])/g, "$1 $2")
		.replace(/[_-]/g, " ");
}

function sensitive(value: string) {
	return /secret|credential|pass ?(?:word|phrase|code|wd)|token|authorization|cookie|private|sensitive|(?:api|signing|access|auth) ?key|\b(?:auth|bearer|pin|otp|key|signature|session|nonce|cvv|cvc|(?:job|run|call|tool|trace) ?id)\b/i.test(
		words(value),
	);
}

function schemaLookup(root: Schema) {
	const locations = new Map<Schema, { base: string; path: string }>();
	const resources = new Map<string, Schema>();
	function index(node: Json, parent: string, path: string) {
		if (!object(node) || locations.has(node)) return;
		const base =
			typeof node.$id === "string" ? new URL(node.$id, parent).href : parent;
		if (!path || node.$id) resources.set(base.replace(/#$/, ""), node);
		for (const anchor of [node.$anchor, node.$dynamicAnchor])
			if (typeof anchor === "string")
				resources.set(new URL(`#${anchor}`, base).href, node);
		locations.set(node, { base, path });
		for (const key of [
			"properties",
			"patternProperties",
			"definitions",
			"$defs",
			"dependencies",
			"dependentSchemas",
		]) {
			const map = node[key];
			if (object(map))
				for (const [name, child] of Object.entries(map)) {
					const token = encodeURIComponent(
						name.replaceAll("~", "~0").replaceAll("/", "~1"),
					);
					index(child, base, `${path}/${key}/${token}`);
				}
		}
		for (const key of [
			"if",
			"then",
			"else",
			"not",
			"additionalProperties",
			"unevaluatedProperties",
			"propertyNames",
			"contains",
			"additionalItems",
			"unevaluatedItems",
			"items",
			"prefixItems",
			"allOf",
			"anyOf",
			"oneOf",
		]) {
			const child = node[key];
			const pointer = `${path}/${key}`;
			if (Array.isArray(child)) {
				for (const [i, item] of child.entries())
					index(item, base, `${pointer}/${i}`);
			} else index(child, base, pointer);
		}
	}
	const source = "file:///schema";
	index(root, source, "");
	function resolve(node: Schema, ref: string, dynamic?: Set<Schema>) {
		const url = new URL(ref, locations.get(node)?.base);
		const direct = resources.get(url.href.replace(/#$/, ""));
		if (direct && dynamic) {
			for (const ancestor of dynamic) {
				const location = locations.get(ancestor);
				if (!location) continue;
				const target = new URL(location.base);
				target.hash = url.hash;
				const candidate = resources.get(target.href.replace(/#$/, ""));
				if (
					candidate &&
					((direct.$dynamicAnchor &&
						candidate.$dynamicAnchor === direct.$dynamicAnchor) ||
						(direct.$recursiveAnchor && candidate.$recursiveAnchor))
				)
					return candidate;
			}
		}
		if (direct) return direct;
		const fragment = decodeURIComponent(url.hash.slice(1));
		if (!fragment.startsWith("/")) return;
		url.hash = "";
		let value: Json | undefined = resources.get(url.href);
		for (const bit of fragment.slice(1).split("/")) {
			const key = bit.replaceAll("~1", "/").replaceAll("~0", "~");
			if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
				return;
			value = Array.isArray(value) ? value[Number(key)] : value[key];
		}
		return value;
	}
	let validator: Ajv | undefined;
	function matches(node: Json, value: Json) {
		if (typeof node === "boolean") return node;
		if (!object(node)) return;
		try {
			if (!validator) {
				const Validator =
					root.$schema === "https://json-schema.org/draft/2020-12/schema"
						? Ajv2020
						: root.$schema === "https://json-schema.org/draft/2019-09/schema"
							? Ajv2019
							: Ajv;
				validator = new Validator({
					formats: fullFormats,
					ownProperties: true,
					logger: false,
					strict: false,
				});
				validator.addSchema(root, source);
			}
			const location = locations.get(node);
			if (!location) return;
			const check = validator.getSchema(`${source}#${location.path}`);
			if (check && !("$async" in check)) return check(value) === true;
		} catch {
			return;
		}
	}
	return { resolve, matches };
}

function inspector(tool: Tool) {
	const { schema } = tool;
	const { resolve, matches } = schemaLookup(schema);
	return (sources: Json[], args: Schema | Json[], key: string | number) => {
		const name = String(key);
		if (sensitive(name)) return;
		const member = Array.isArray(args) ? args[Number(key)] : args[name];
		const children: Json[] = [];
		let hidden = false;
		let declared = Array.isArray(args);
		let title = "";
		const active = new Set<Schema>();
		function child(node: Json) {
			children.push(node);
			visit(node, "value");
		}
		function visit(node: Json | undefined, field?: "name" | "value"): boolean {
			if (!object(node) || hidden) return false;
			if (active.has(node)) {
				hidden = true;
				return false;
			}
			active.add(node);
			const metadata = [
				node === schema && node.title === tool.name ? undefined : node.title,
				node.description,
				node.format,
			]
				.filter((value) => typeof value === "string")
				.join(" ");
			if (node.writeOnly || sensitive(metadata)) {
				hidden = true;
				return false;
			}
			if (field === "value" && !title && typeof node.title === "string")
				title = node.title.trim();
			const value = field === "name" ? name : field ? member : args;
			let covered = false;
			const apply = (child: Json) => {
				if (visit(child, field)) covered = true;
			};
			for (const key of ["$ref", "$dynamicRef", "$recursiveRef"]) {
				const ref = node[key];
				if (typeof ref !== "string") continue;
				const child = resolve(node, ref, key === "$ref" ? undefined : active);
				if (child === undefined) hidden = true;
				else apply(child);
			}
			if (Array.isArray(node.allOf)) node.allOf.forEach(apply);
			for (const variants of [node.anyOf, node.oneOf]) {
				if (Array.isArray(variants))
					for (const branch of variants)
						if (matches(branch, value) !== false) apply(branch);
			}
			if (node.if !== undefined) {
				const condition = matches(node.if, value);
				if (condition !== false) {
					apply(node.if);
					apply(node.then);
				}
				if (condition !== true) apply(node.else);
			}
			if (!field && Array.isArray(args)) {
				const tuple = Array.isArray(node.items) ? node.items : node.prefixItems;
				const rest = Array.isArray(node.items)
					? node.additionalItems
					: node.items;
				const item =
					(Array.isArray(tuple) ? tuple[Number(key)] : undefined) ?? rest;
				if (item !== undefined) {
					covered = true;
					child(item);
				}
				if (
					node.contains !== undefined &&
					matches(node.contains, member) !== false
				) {
					covered = true;
					child(node.contains);
				}
				if (!covered && node.unevaluatedItems !== undefined) {
					covered = true;
					child(node.unevaluatedItems);
				}
			} else if (!field) {
				visit(node.propertyNames, "name");
				for (const deps of [node.dependencies, node.dependentSchemas])
					if (object(deps))
						for (const [key, child] of Object.entries(deps))
							if (Object.hasOwn(args, key)) apply(child);
				let local = false;
				if (object(node.properties) && Object.hasOwn(node.properties, name)) {
					local = true;
					child(node.properties[name]);
				}
				if (object(node.patternProperties))
					for (const [pattern, rule] of Object.entries(
						node.patternProperties,
					)) {
						if (new RegExp(pattern, "u").test(name)) {
							local = true;
							child(rule);
						}
					}
				if (local) {
					covered = true;
					declared = true;
				} else if (node.additionalProperties !== undefined) {
					covered = true;
					child(node.additionalProperties);
				}
				if (!covered && node.unevaluatedProperties !== undefined) {
					covered = true;
					child(node.unevaluatedProperties);
				}
			}
			active.delete(node);
			return covered;
		}
		try {
			for (const source of sources) visit(source);
		} catch {
			return;
		}
		if (declared && !hidden)
			return { title: title || words(name).toLowerCase(), children };
	};
}

export function approvalFields(tool: Tool, args: Schema) {
	const inspect = inspector(tool);
	return (name: string) => inspect([tool.schema], args, name)?.title;
}

export function approvalArguments(tool: Tool, args: Schema) {
	const inspect = inspector(tool);
	function visible(value: Json, sources: Json[]): Json {
		if (!value || typeof value !== "object") return value;
		const show = (item: Json, key: string | number) => {
			const field = inspect(sources, value, key);
			return field ? visible(item, field.children) : "[private]";
		};
		if (Array.isArray(value)) return value.map(show);
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, show(item, key)]),
		);
	}
	return visible(args, [tool.schema]);
}
