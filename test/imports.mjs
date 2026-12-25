import assert from "node:assert/strict";
import { text } from "node:stream/consumers";

for (const entry of [
	"@acuo/theseus",
	"@acuo/theseus/assignments",
	"@acuo/theseus/tools",
	"@acuo/theseus/selection",
	"@acuo/theseus/mcp",
	"@acuo/theseus/engine",
	"@acuo/theseus/dsh",
]) {
	await import(entry);
	assert.equal(process.stdin.readableDidRead, false);
	assert.equal(process.stdin.readableFlowing, null);
}
assert.equal(await text(process.stdin), "untouched input");
