import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

function readJSON(path: string) {
	return JSON.parse(readFileSync(path, "utf8"));
}

test("a clean consumer installs the licensed release by name", (t) => {
	const npm = process.env.npm_execpath;
	assert.ok(npm, "Run this test with npm test");
	const consumer = mkdtempSync(join(tmpdir(), "theseus consumer "));
	t.after(() => rmSync(consumer, { recursive: true, force: true }));

	const source = readJSON("package.json");
	assert.equal(source.private, true);
	assert.equal(source.name, "@acuo/theseus");
	assert.equal(source.license, "Apache-2.0");
	const lock = readJSON("package-lock.json");
	for (const field of ["name", "version", "license"]) {
		assert.equal(lock.packages[""][field], source[field]);
	}

	const packed = execFileSync(process.execPath, ["scripts/pack.ts", consumer], {
		encoding: "utf8",
	});
	const [release] = JSON.parse(packed);
	assert.equal(release.name, source.name);
	assert.equal(release.version, source.version);
	assert.deepEqual(
		release.files.map(({ path }: { path: string }) => path).sort(),
		[
			".build/dsh.d.ts",
			".build/dsh.js",
			".build/index.d.ts",
			".build/index.js",
			".build/mcp.d.ts",
			".build/mcp.js",
			".build/recovery.d.ts",
			".build/recovery.js",
			".build/tools.d.ts",
			".build/tools.js",
			"LICENSE",
			"README.md",
			"THIRD-PARTY-NOTICES.md",
			"package.json",
		],
	);
	const archive = join(consumer, release.filename);
	const digest = createHash("sha512")
		.update(readFileSync(archive))
		.digest("base64");
	assert.equal(release.integrity, `sha512-${digest}`);
	const devDependencies = {
		"@types/node": source.devDependencies["@types/node"],
	};
	const packages = Object.fromEntries(
		Object.entries(lock.packages).filter(
			([path, entry]) =>
				path &&
				(!(entry as { dev?: boolean }).dev ||
					path === "node_modules/@types/node" ||
					path === "node_modules/undici-types"),
		),
	);
	writeFileSync(
		join(consumer, "package-lock.json"),
		JSON.stringify({
			lockfileVersion: lock.lockfileVersion,
			packages: { "": { devDependencies }, ...packages },
		}),
	);
	writeFileSync(
		join(consumer, "package.json"),
		JSON.stringify({ private: true, devDependencies }),
	);
	execFileSync(
		process.execPath,
		[
			npm,
			"install",
			"--offline",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			archive,
		],
		{ cwd: consumer },
	);

	const installed = join(consumer, "node_modules", source.name);
	const manifest = readJSON(join(installed, "package.json"));
	const entry = readJSON(join(consumer, "package-lock.json")).packages[
		`node_modules/${source.name}`
	];
	assert.equal(entry.integrity, release.integrity);
	for (const field of ["name", "version", "license"]) {
		assert.equal(manifest[field], source[field]);
	}
	assert.equal(entry.version, source.version);
	assert.equal(entry.license, source.license);
	assert.deepEqual(manifest.dependencies, source.dependencies);
	assert.deepEqual(entry.dependencies, source.dependencies);
	assert.deepEqual(manifest.exports, source.exports);
	for (const file of source.files) {
		assert.deepEqual(readFileSync(join(installed, file)), readFileSync(file));
	}
	assert.equal(manifest.scripts, undefined);
	assert.equal(manifest.devDependencies, undefined);
	assert.equal(manifest.private, undefined);
	assert.deepEqual(
		readFileSync(join(installed, "LICENSE")),
		readFileSync("LICENSE"),
	);
	assert.match(
		readFileSync("LICENSE", "utf8"),
		/Apache License\s+Version 2\.0, January 2004/,
	);

	copyFileSync("examples/collect.mjs", join(consumer, "collect.mjs"));
	const output = execFileSync(process.execPath, ["collect.mjs"], {
		cwd: consumer,
		encoding: "utf8",
	});
	assert.equal(output.trimEnd(), "red kite");
	for (const file of [
		"examples/calculator.mjs",
		"examples/dispatch.mjs",
		"examples/dsh.mjs",
		"examples/recovery.mjs",
		"test/recovery-host.mjs",
		"test/restart.mjs",
		"test/engine.mjs",
		"test/mcp.mjs",
		"test/placement.mjs",
		"test/tool-host.mjs",
		"test/worker.mjs",
		"test/host.mjs",
	]) {
		copyFileSync(file, join(consumer, file.split("/")[1]));
	}
	assert.equal(
		execFileSync(process.execPath, ["calculator.mjs"], {
			cwd: consumer,
			encoding: "utf8",
		}).trim(),
		"12",
	);
	assert.equal(
		execFileSync(process.execPath, ["dispatch.mjs"], {
			cwd: consumer,
			encoding: "utf8",
		}).trim(),
		"12",
	);
	assert.equal(
		execFileSync(process.execPath, ["dsh.mjs"], {
			cwd: consumer,
			encoding: "utf8",
		}).trim(),
		"12",
	);
	execFileSync(process.execPath, ["engine.mjs"], { cwd: consumer });
	assert.equal(
		execFileSync(process.execPath, ["recovery.mjs"], {
			cwd: consumer,
			encoding: "utf8",
		}).trim(),
		"Iris and Moss. 2 writes.",
	);
	execFileSync(process.execPath, ["restart.mjs"], {
		cwd: consumer,
		stdio: "inherit",
	});
	execFileSync(
		process.execPath,
		["mcp.mjs", join(process.cwd(), "test", "mcp-server.mjs")],
		{ cwd: consumer, stdio: "inherit" },
	);
	execFileSync(process.execPath, ["host.mjs"], { cwd: consumer });
	execFileSync(process.execPath, ["placement.mjs"], { cwd: consumer });
	writeFileSync(
		join(consumer, "host.mts"),
		`
import {createHarness, protocolVersion, type Command, type Event, type RunState} from "@acuo/theseus";
import {createDispatcher, createRecoverableDispatcher, type RecoveryJournal, type RecoveryReport, type PendingEvent, type DispatchReport, type ToolHandler} from "@acuo/theseus/tools";
import {connectMcpTool, type McpToolOptions} from "@acuo/theseus/mcp";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {createDshEngine, type DshOptions} from "@acuo/theseus/dsh";
const options:DshOptions={contextTokens:8192,outputTokens:1024};
const engine=createDshEngine(options);
let saved:RunState|undefined;
const handler: ToolHandler={
tool:{name:"add",description:"Add two numbers",schema:{type:"object"}},
authorize:(_request,signal)=>signal,
execute(request,{signal,progress}){
signal.throwIfAborted();
progress();
return {...request,outcome:{kind:"value",value:12}};
}};
const dispatcher=createDispatcher({store:{load:()=>saved},handlers:()=>[handler]});
async function recover(journal:RecoveryJournal,event:PendingEvent){
const owner=createRecoverableDispatcher({
store:{load:()=>saved},handlers:()=>[handler],journal,
read:()=>undefined,verifyResult:()=>false
});
const report:RecoveryReport=await owner.dispatch(event);
if(report.unresolved)await owner.confirm(event,{...report.unresolved,occurred:true});
return owner.retryDelivery(event);
}
async function connect(){
const transport:McpToolOptions["transport"]=new StdioClientTransport({command:"node"});
const connection=await connectMcpTool({
transport,server:"studio",tool:"stamp",authorize:handler.authorize,
readResult:reply=>({kind:"value",value:reply.content.length})
});
if(!connection)return;
const remote:ToolHandler=connection.handler;
await connection.close();
}
const harness=createHarness({
engine,
store:{load:()=>saved,commit(next,expected){
if((saved?.revision??0)!==expected)return false;
saved=next;
return true;
}},
async *model(turn,signal){
if(!signal.aborted)yield {kind:"candidate",text:turn.input};
},
verifyResult:()=>false
});
const command:Command={version:protocolVersion,runId:"run",kind:"start",input:"Ready",instructions:"",tools:[]};
const events:Event[]=[];
for await(const event of harness.run(command)){
events.push(event);
if(event.kind==="calls"){
const report:DispatchReport=await dispatcher.dispatch(event);
if(report.status==="complete"){
const next:Command={...event,kind:"results",results:report.results};
}
}
}
`,
	);
	execFileSync(
		process.execPath,
		[
			join(process.cwd(), "node_modules", "typescript", "bin", "tsc"),
			"--ignoreConfig",
			"--noEmit",
			"--strict",
			"--types",
			"node",
			"--target",
			"ES2024",
			"--module",
			"NodeNext",
			"host.mts",
		],
		{ cwd: consumer, stdio: "inherit" },
	);
});
