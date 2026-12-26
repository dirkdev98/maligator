import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { NODE_SURFACE } from "../../contracts/runtime/node-surface.generated.ts";
import {
	nodeSurface,
	nodeSurfaceNames,
	nodeSurfaceStatus,
} from "../../contracts/runtime/node-surface.ts";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { readPackManifest } from "../../src/driver/pack.ts";
import {
	buildNativeBinary,
	buildNativeBinaryResult,
	runToStdout,
} from "../../src/test-harness.ts";

const config = resolveBuildConfig({ engine: { primordials: "locked" } });

function runSurfaceProgram(main: string, commonjs = ""): string {
	const directory = mkdtempSync(join(tmpdir(), "mal-node-surface-"));
	try {
		const fixture = join(directory, "main.mjs");
		writeFileSync(fixture, main);
		writeFileSync(join(directory, "builtins.cjs"), commonjs);
		return runToStdout(
			buildNativeBinary({ fixture, outDir: directory, name: "surface", config }),
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

test("every catalogued named export loads alongside the namespace and CommonJS object", () => {
	const imports = [
		'import assert from "node:assert/strict";',
		'import modules from "./builtins.cjs";',
	];
	const checks: Array<string> = [];
	const requires: Array<string> = [];
	for (const [moduleIndex, id] of Object.keys(NODE_SURFACE).entries()) {
		const specifier = JSON.stringify(id);
		const namespace = `ns${moduleIndex}`;
		const members = ["default", ...nodeSurfaceNames(id, process.platform)];
		const bindings = members.map(
			(name, index) => `${JSON.stringify(name)} as b${moduleIndex}_${index}`,
		);
		imports.push(`import * as ${namespace} from ${specifier};`);
		imports.push(`import {${bindings.join(", ")}} from ${specifier};`);
		requires.push(`require(${specifier})`);
		checks.push(
			`assert.strictEqual(modules[${moduleIndex}], ${namespace}.default, ${specifier});`,
		);
		checks.push(
			`assert.deepStrictEqual(Object.keys(${namespace}).sort(), ${JSON.stringify(members.sort())}, ${specifier});`,
		);
		checks.push(`for (const name of ${JSON.stringify(members.filter((name) => name !== "default"))}) {
	const property = Object.getOwnPropertyDescriptor(modules[${moduleIndex}], name);
	if (property && Object.hasOwn(property, "value")) {
		assert(Object.is(property.value, ${namespace}[name]), ${specifier} + " " + name);
	}
}`);
		for (const [index, binding] of bindings.entries()) {
			const name = binding.slice(0, binding.indexOf(" as "));
			checks.push(
				`assert(Object.is(${namespace}[${name}], b${moduleIndex}_${index}), ${specifier} + " " + ${name});`,
			);
		}
	}
	expect(
		runSurfaceProgram(
			[...imports, ...checks, 'console.log("all modules loaded");'].join("\n"),
			`module.exports = [${requires.join(", ")}];`,
		),
	).toBe("all modules loaded\n");
});

/** Node's flags and arity of every export, from the program's own reflection. */
const describeExports = `
const flags = ({ get, writable, enumerable, configurable }) => ({
	enumerable, configurable, ...(get ? {} : { writable }),
});
console.log(JSON.stringify(Object.fromEntries(Object.entries(modules).map(([id, exports]) => [
	id,
	Object.fromEntries(Object.getOwnPropertyNames(exports).map((name) => {
		const property = Object.getOwnPropertyDescriptor(exports, name);
		const { value } = property;
		return [name, { ...flags(property), ...(typeof value === "function" ? { length: value.length } : {}) }];
	})),
]))));
`;

test("gives every export the property flags and function length it has in Node", () => {
	const ids = Object.keys(NODE_SURFACE);
	const program = [
		...ids.map((id, index) => `import module${index} from ${JSON.stringify(id)};`),
		`const modules = { console, ${ids.map((id, index) => `${JSON.stringify(id)}: module${index}`).join(", ")} };`,
		describeExports,
	].join("\n");
	type Exports = Record<string, Record<string, Record<string, unknown>>>;
	const node = JSON.parse(
		execFileSync(
			process.execPath,
			["--no-warnings", "--input-type=module", "--eval", program],
			{ encoding: "utf8" },
		),
	) as Exports;
	const actual = JSON.parse(runSurfaceProgram(program)) as Exports;
	const differences: Array<string> = [];
	for (const [id, expected] of Object.entries(node)) {
		const members = new Map(
			nodeSurface(id)
				.filter(([parts]) => parts[0] === "commonjs" && parts.length === 2)
				.map((member) => [member[0][1], member] as const),
		);
		for (const [name, property] of Object.entries(expected)) {
			const member = members.get(name);
			const shape =
				member &&
				(process.platform === "linux" && member[3] !== undefined ? member[3] : member[1]);
			const comparable =
				member !== undefined &&
				shape !== null &&
				shape !== undefined &&
				shape[0] !== "undefined" &&
				nodeSurfaceStatus(id, member) !== "absent";
			const own = actual[id]?.[name];
			if (comparable && !Object.hasOwn(actual[id] ?? {}, name)) {
				differences.push(`${id} ${name}: missing own export`);
				continue;
			}
			for (const key of Object.keys(property)) {
				// Lazy accessors have neither a writable data property nor function arity.
				if (shape?.[0] === "accessor" && (key === "writable" || key === "length"))
					continue;
				if (
					(comparable || (own !== undefined && Object.hasOwn(own, key))) &&
					own?.[key] !== property[key]
				)
					differences.push(`${id} ${name}: ${key} ${String(own?.[key])}`);
			}
		}
	}
	expect(differences).toEqual([]);
});

test("spreads, assigns and enumerates built-in modules and the console", () => {
	expect(
		runSurfaceProgram(
			`
import modules from "./builtins.cjs";
const [os, http] = modules;
const logger = Object.assign({}, console);
console.log(typeof { ...os }.platform, typeof { ...http }.setMaxIdleHTTPParsers, typeof { ...console }.log, typeof logger.log);
const names = [];
for (const name in os) names.push(name);
console.log(names.includes("cpus"), Object.keys(process).includes("cwd"));
`,
			'module.exports = [require("node:os"), require("node:http")];',
		),
	).toBe("function function function function\ntrue true\n");
});

test("detects a v8 serialization stub as a function without calling it", () => {
	expect(
		runSurfaceProgram(
			`
import v8, { serialize, Serializer } from "node:v8";
import * as namespace from "node:v8";
import commonjs from "./builtins.cjs";
console.log(typeof serialize, serialize.name, serialize.length);
console.log(serialize === v8.serialize, serialize === namespace.serialize, serialize === commonjs.serialize);
console.log(typeof Serializer.prototype.writeValue, Object.hasOwn(v8, "promiseHooks"), typeof namespace.promiseHooks);
`,
			'module.exports = require("node:v8");',
		),
	).toBe("function serialize 1\ntrue true true\nundefined false undefined\n");
});

test("throws the Node method error when a stub is called or constructed", () => {
	expect(
		runSurfaceProgram(`
import { serialize, Serializer } from "node:v8";
class Derived extends Serializer {}
for (const [method, call] of [
	["v8.serialize", () => serialize(1)],
	["v8.serialize", () => new serialize()],
	["v8.Serializer", () => new Derived()],
]) {
	try { call(); } catch (error) {
		console.log(error instanceof Error, error.code, error.message.includes(method));
	}
}
`),
	).toBe("true ERR_METHOD_NOT_IMPLEMENTED true\n".repeat(3));
});

test("uses the generated method error for unsupported built-in methods", () => {
	const methods = [
		"cluster.fork",
		"domain.create",
		"domain.createDomain",
		"inspector.Session",
		"inspector.open",
		"module._resolveFilename",
		"process.binding",
		"process.dlopen",
		"test.only",
		"test.describe.only",
	];
	expect(
		runSurfaceProgram(`
import cluster from "node:cluster";
import domain from "node:domain";
import inspector from "node:inspector";
import module from "node:module";
import process from "node:process";
import test, { only } from "node:test";
if (test.only !== only) throw new Error("Different node:test only exports");
for (const [method, call] of [${methods.map((method) => `["${method}", () => ${method}()]`).join(", ")}]) {
	try { call(); } catch (error) {
		console.log(error.code, method, error.message.includes(method));
	}
}
`),
	).toBe(methods.map((method) => `ERR_METHOD_NOT_IMPLEMENTED ${method} true\n`).join(""));
});

test("uses real constants, constructor aliases and cursor methods through require", () => {
	expect(
		runSurfaceProgram(
			`
import { EventEmitter } from "node:events";
import { EAGAIN } from "node:constants";
import { constants as osConstants } from "node:os";
import { getFips } from "node:crypto";
import { WriteStream } from "node:tty";
import { Socket, Stream } from "node:net";
import modules from "./builtins.cjs";
const [zlib, stream] = modules;
console.log(zlib.Z_SYNC_FLUSH, zlib.Z_SYNC_FLUSH === zlib.constants.Z_SYNC_FLUSH, zlib.Z_MAX_CHUNK);
console.log(typeof zlib.ZipEntry.create);
console.log(stream.EventEmitter === EventEmitter, Stream === Socket, getFips());
console.log(typeof EAGAIN, EAGAIN === osConstants.errno.EAGAIN);
const port = { write(text) { console.log(JSON.stringify(text)); return true; } };
console.log(WriteStream.prototype.cursorTo.call(port, 4, 2));
`,
			'module.exports = [require("node:zlib"), require("node:stream")];',
		),
	).toBe('2 true Infinity\nfunction\ntrue true 0\nnumber true\n"\\u001b[3;5H"\ntrue\n');
});

test("writes a string using the encoding argument when there is no position", () => {
	expect(
		runSurfaceProgram(`
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const directory = mkdtempSync(join(tmpdir(), "mal-node-write-"));
try {
	const file = join(directory, "input");
	const fd = openSync(file, "w");
	try {
		console.log(writeSync(fd, "é", "latin1"));
		console.log(writeSync(fd, "é", undefined, "latin1"));
	} finally { closeSync(fd); }
	console.log([...readFileSync(file)].join(","));
} finally { rmSync(directory, { recursive: true, force: true }); }
`),
	).toBe("2\n1\n195,169,233\n");
});

test("rejects a named export that Node only provides on the other platform", () => {
	const name = process.platform === "darwin" ? "O_DIRECT" : "O_SYMLINK";
	expect(() => runSurfaceProgram(`import { ${name} } from "node:constants";`)).toThrow(
		`unsupported host export "${name}"`,
	);
});

test("require loads source built-ins from a CommonJS entry before any ESM import", () => {
	expect(
		runSurfaceProgram(
			`
import builtin from "./builtins.cjs";
console.log(typeof builtin.test, builtin.test === builtin.test.test, typeof builtin.http2.createServer);
`,
			'module.exports = { test: require("node:test"), http2: require("http2") };',
		),
	).toBe("function true function\n");
});

test("spawn ignores the buffered exec options when streaming output", () => {
	expect(
		runSurfaceProgram(`
import { spawn } from "node:child_process";
const child = spawn("/bin/echo", ["ok"], { get maxBuffer() { throw new Error("buffer option read"); } });
let output = "";
for await (const chunk of child.stdout) output += chunk;
process.stdout.write(output);
`),
	).toBe("ok\n");
});

test("a child's exit destroys its unfinished stdin with the exit status available", () => {
	expect(
		runSurfaceProgram(`
import { spawn } from "node:child_process";
import { once } from "node:events";
import { finished } from "node:stream/promises";
const child = spawn("/bin/sh", ["-c", "exit 0"]);
const destroy = child.stdin._destroy;
let statusAtDestroy;
child.stdin._destroy = function (...args) {
  statusAtDestroy = child.exitCode;
  return destroy.apply(this, args);
};
const closed = finished(child.stdin).catch(error => error.code);
const [status] = await once(child, "exit");
console.log(status, statusAtDestroy, child.stdin.destroyed, await closed);
`),
	).toBe("0 0 true ERR_STREAM_PREMATURE_CLOSE\n");
});

test("rejects a pack with stale Node import slots before publishing an executable", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-stale-node-slots-"));
	try {
		const pack = join(directory, "pack.json");
		const fixture = join(directory, "main.mjs");
		const output = join(directory, "application");
		writeFileSync(
			fixture,
			'import { serialize } from "node:v8"; console.log(typeof serialize);',
		);
		const built = buildNativeBinaryResult({
			fixture,
			outDir: directory,
			name: "valid",
			config,
		});
		const manifest = readPackManifest(built.pack);
		writeFileSync(pack, JSON.stringify({ ...manifest, hostImportSlots: "0".repeat(64) }));
		const result = spawnSync(
			process.execPath,
			["src/driver/cli.ts", "build", fixture, "--pack", pack, "-o", output],
			{
				encoding: "utf8",
			},
		);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(
			"built for another set of Node.js imports than this compiler uses",
		);
		expect(existsSync(output)).toBe(false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
