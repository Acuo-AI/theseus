import assert from "node:assert/strict";
import { text } from "node:stream/consumers";

for (const entry of [
	"@acuo/theseus",
	"@acuo/theseus/assignments",
	"@acuo/theseus/tools",
	"@acuo/theseus/selection",
	"@acuo/theseus/mcp",
	"@acuo/theseus/engine",
]) {
	await import(entry);
	assert.equal(process.stdin.readableDidRead, false);
	assert.equal(process.stdin.readableFlowing, null);
}
const engine = await import("@acuo/theseus/engine");
assert.equal(typeof engine.createEngine, "function");
assert.equal(Object.hasOwn(engine, "createDshEngine"), false);
await assert.rejects(import("@acuo/theseus/dsh"), {
	code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
});
assert.equal(await text(process.stdin), "untouched input");
