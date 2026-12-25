import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import type { Entry } from "@napi-rs/keyring";

const require = createRequire(import.meta.url);
const active = new Map<string, string>();

type Reference = { provider: string; url: string; keyId: string };

function account(ref: Reference) {
	return createHash("sha256")
		.update(JSON.stringify([ref.provider, ref.url, ref.keyId]))
		.digest("hex");
}

function entry(ref: Reference): Entry {
	const native: typeof import("@napi-rs/keyring") = require("@napi-rs/keyring");
	return new native.Entry("Acuo Theseus", account(ref));
}

export function readKey(ref: Reference) {
	const id = account(ref);
	const key = entry(ref).getPassword();
	if (!key) throw new Error();
	active.set(id, key);
	return key;
}

export function knownKeys() {
	return active.values();
}

export function saveKey(ref: Reference, value: string) {
	const target = entry(ref);
	target.setPassword(value);
	return () => {
		active.delete(account(ref));
		target.deletePassword();
	};
}
