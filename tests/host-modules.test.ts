import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	generateNodeBuiltinModulesInclude,
	generateNodeBuiltinInstallersInclude,
} from "../scripts/generate-node-builtin-modules.ts";
import { resolveBuildConfig } from "../src/build-config.ts";
import { INTRINSIC_INSTALLERS } from "../src/compiler/frontend/engine-components.ts";
import {
	BUFFER_INSTALLER_SYMBOL,
	HOST_GLOBAL_INSTALLERS,
	HOST_MODULES,
	HOST_PERSONALITY_INSTALLERS,
	NODE_BUILTIN_LOADER_INSTALLER,
	NODE_ERROR_HOOKS_INSTALLER,
	NODE_FS_PROMISES_CORE_INSTALLER,
	NODE_FS_PROMISES_INSTALLER,
	PROCESS_INSTALLER_SYMBOL,
	REGEXP_INSTALLER,
	WEB_FETCH_STREAMS_INSTALLER,
} from "../src/compiler/frontend/host-modules.ts";
import { loadEntrypointAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-program.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { compileEntrypoint } from "../src/compiler/pipeline/compile-program.ts";
import { compilerProgramFactsFromConfig } from "../src/compiler/shared/compiler-facts.ts";
import {
	deserializeCompilerArtifact,
	serializeCompilerArtifact,
} from "../src/compiler/target/compiler-artifact-codec.ts";
import { emitProgramImage } from "../src/compiler/target/emit-program-image.ts";
import type { ProgramImage } from "../src/compiler/target/program-image.ts";

/**
 * End-to-end coverage of the `node:*` host-built-in / `process` install manifest:
 * from a module graph through IR, lowering, and C emission. The
 * central invariant is that host-module exports become ordinary VM global slots,
 * while process remains an ordinary global-object property installed by a
 * slot-free manifest entry.
 */

const defaultConfig = resolveBuildConfig({});
const roots: Array<string> = [];

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

/** Run the full compile pipeline for one entry module and return its definition. */
function compile(
	source: string,
	options: { node?: boolean; mutablePrimordials?: boolean } = {},
): ProgramImage {
	const root = mkdtempSync(path.join(tmpdir(), "maligator-host-"));
	roots.push(root);
	const entry = path.join(root, "main.mjs");
	writeFileSync(entry, source);
	const buildConfig = options.mutablePrimordials
		? resolveBuildConfig({ engine: { primordials: "mutable" } })
		: options.node
			? defaultConfig
			: resolveBuildConfig({});
	const program = loadEntrypointAndRunSemanticAnalysis(entry, { buildConfig });
	const image = compileSemanticProgramToProgramImage(program, {
		facts: compilerProgramFactsFromConfig(buildConfig),
	});
	// Isolate module-export bindings from installers for the realm's global surface.
	return {
		...image,
		runtime: {
			...image.runtime,
			hostInstalls: image.runtime.hostInstalls.filter(
				(install) => !SURFACE_INSTALLERS.has(install.installer),
			),
		},
	};
}

const SURFACE_INSTALLERS = new Set([
	...INTRINSIC_INSTALLERS,
	...HOST_PERSONALITY_INSTALLERS,
	NODE_ERROR_HOOKS_INSTALLER,
	REGEXP_INSTALLER,
	WEB_FETCH_STREAMS_INSTALLER,
]);

/** Every LOAD_GLOBAL slot index read anywhere in the program. */
function loadGlobalSlots(def: ProgramImage): Set<number> {
	const slots = new Set<number>();
	for (const fn of def.runtime.functions) {
		for (const instruction of fn.instructions) {
			if (instruction.opcode === "LOAD_GLOBAL") {
				slots.add(instruction.index);
			}
		}
	}
	return slots;
}

describe("host-install manifest", () => {
	it("keeps the runtime builtin-name table generated from the compiler registry", () => {
		expect(readFileSync("runtime/src/generated/node_builtin_modules.inc", "utf8")).toBe(
			generateNodeBuiltinModulesInclude(),
		);
		expect(
			readFileSync("runtime/src/generated/node_builtin_installers.inc", "utf8"),
		).toBe(generateNodeBuiltinInstallersInclude());
	});
	it("compiles a used host import to a LOAD_GLOBAL slot", () => {
		const def = compile(
			`import { join } from "node:path";\nglobalThis.sink = join("a", "b");\n`,
			{ node: true },
		);

		expect(def.runtime.hostInstalls).toHaveLength(1);
		const install = def.runtime.hostInstalls[0]!;
		expect(install.installer).toBe("mal_host_install_node_path");
		expect(install.exports.map((e) => e.name)).toEqual(["join"]);
		expect(loadGlobalSlots(def).has(install.exports[0]!.slot)).toBe(true);
	});

	it("drops an imported-but-unused host export from the manifest (DCE)", () => {
		const def = compile(
			`import { join, resolve } from "node:path";\nglobalThis.sink = join("a");\n`,
			{ node: true },
		);
		expect(def.runtime.hostInstalls).toHaveLength(1);
		expect(def.runtime.hostInstalls[0]!.exports.map((e) => e.name)).toEqual(["join"]);
	});

	it("drops a host export whose final LOAD_GLOBAL is optimized away", () => {
		const def = compile(`import { join } from "node:path";\njoin;\n`, { node: true });
		expect(def.runtime.hostInstalls).toEqual([]);
	});

	it("drops a side-effect-only host import", () => {
		const def = compile(`import "node:path";\nglobalThis.sink = 1;\n`, { node: true });
		expect(def.runtime.hostInstalls).toEqual([]);
	});

	it("retains host exports read by a surviving namespace", () => {
		const def = compile(`import * as path from "node:path";\nglobalThis.sink = path;\n`, {
			node: true,
		});
		const namespace = def.runtime.functions
			.flatMap((fn) => fn.instructions)
			.find((instruction) => instruction.opcode === "CREATE_MODULE_NAMESPACE");
		expect(namespace).toBeDefined();
		if (namespace?.opcode !== "CREATE_MODULE_NAMESPACE") {
			throw new Error("Expected a module namespace instruction");
		}
		expect(def.runtime.hostInstalls).toHaveLength(1);
		expect(def.runtime.hostInstalls[0]!.exports.map((entry) => entry.name)).toEqual([
			...HOST_MODULES.get("node:path")!.named,
			"default",
		]);
		expect(
			new Set(def.runtime.hostInstalls[0]!.exports.map((entry) => entry.slot)),
		).toEqual(new Set(namespace.slots));
	});

	it("binds a host default import through the manifest", () => {
		const def = compile(`import p from "node:path";\nglobalThis.sink = p;\n`, {
			node: true,
		});
		expect(def.runtime.hostInstalls[0]!.exports.map((e) => e.name)).toEqual(["default"]);
	});

	it("binds promise-based filesystem exports through their submodule installer", () => {
		const def = compile(
			`import fsPromises, { readdir } from "node:fs/promises";\nglobalThis.sink = [fsPromises, readdir];\n`,
			{ node: true },
		);
		expect(def.runtime.hostInstalls).toEqual([
			expect.objectContaining({
				installer: "mal_host_install_node_fs_promises",
				exports: [
					expect.objectContaining({ name: "readdir" }),
					expect.objectContaining({ name: "default" }),
				],
			}),
		]);
	});

	it.each([
		["await handle.stat()", NODE_FS_PROMISES_CORE_INSTALLER],
		["handle.readableWebStream()", NODE_FS_PROMISES_INSTALLER],
		['handle["createReadStream"]()', NODE_FS_PROMISES_INSTALLER],
	])(
		"links FileHandle stream methods only for a program that names them: %s",
		(use, expected) => {
			const root = mkdtempSync(path.join(tmpdir(), "maligator-host-"));
			roots.push(root);
			const entry = path.join(root, "main.mjs");
			writeFileSync(
				entry,
				`import { open } from "node:fs/promises";\nconst handle = await open("data");\nexport const sink = ${use};\n`,
			);
			const image = compileEntrypoint(entry, {
				buildConfig: resolveBuildConfig({
					engine: { primordials: "locked", eval: false, realms: false },
				}),
			});
			expect(
				image.runtime.hostInstalls
					.map(({ installer }) => installer)
					.filter((installer) => installer.startsWith(NODE_FS_PROMISES_INSTALLER)),
			).toEqual([expected]);
		},
	);

	it("binds descriptor operations without the complete node:fs module", () => {
		const def = compile(
			`import { accessSync, closeSync, constants, fstatSync, fsyncSync, ftruncateSync, openSync, readSync } from "node:fs";\n` +
				`globalThis.sink = [accessSync, constants, openSync, readSync, fstatSync, fsyncSync, ftruncateSync, closeSync];\n`,
			{ node: true },
		);
		expect(def.runtime.hostInstalls).toEqual([
			expect.objectContaining({
				installer: "mal_host_install_node_fs_named",
				exports: [
					expect.objectContaining({ name: "accessSync" }),
					expect.objectContaining({ name: "closeSync" }),
					expect.objectContaining({ name: "constants" }),
					expect.objectContaining({ name: "fstatSync" }),
					expect.objectContaining({ name: "fsyncSync" }),
					expect.objectContaining({ name: "ftruncateSync" }),
					expect.objectContaining({ name: "openSync" }),
					expect.objectContaining({ name: "readSync" }),
				],
			}),
		]);
	});

	it("binds node:events default and named constructor exports through one installer", () => {
		const def = compile(
			`import Events, { EventEmitter } from "node:events";\nglobalThis.sink = [Events, EventEmitter];\n`,
			{ node: true },
		);
		expect(def.runtime.hostInstalls).toEqual([
			expect.objectContaining({
				installer: "mal_host_install_node_events",
				exports: [
					expect.objectContaining({ name: "EventEmitter" }),
					expect.objectContaining({ name: "default" }),
				],
			}),
		]);
	});

	it("coalesces free Buffer and node:buffer exports into one installer", () => {
		const def = compile(
			`import buffer, { Buffer as ImportedBuffer } from "node:buffer";\nglobalThis.sink = [buffer, ImportedBuffer, Buffer];\n`,
			{ node: true },
		);
		expect(def.runtime.hostInstalls).toEqual([
			expect.objectContaining({
				installer: "mal_host_install_node_buffer",
				exports: [
					expect.objectContaining({ name: "Buffer" }),
					expect.objectContaining({ name: "default" }),
				],
			}),
		]);
	});

	it("installs free Buffer without a module import", () => {
		const def = compile(`globalThis.sink = Buffer.from("x");\n`, { node: true });
		expect(def.runtime.hostInstalls).toEqual([
			{ installer: "mal_host_install_node_buffer_global", exports: [] },
		]);
	});

	it.each(["globalThis.process", 'globalThis["process"]', "globalThis?.process"])(
		"installs process through %s without a free process identifier",
		(expression) => {
			const def = compile(`globalThis.sink = ${expression}.argv;`, { node: true });
			expect(def.runtime.hostInstalls).toContainEqual({
				installer: "mal_host_install_process",
				exports: [],
			});
		},
	);

	it("installs Buffer through the global object while preserving shadowed globals", () => {
		const def = compile(`globalThis.sink = globalThis.Buffer.from("x");`, { node: true });
		expect(def.runtime.hostInstalls).toEqual([
			{ installer: "mal_host_install_node_buffer_global", exports: [] },
		]);
		const shadowed = compile(
			`function read(globalThis) { return globalThis.process; }
globalThis.sink = read({process: 1});`,
			{ node: true },
		);
		expect(shadowed.runtime.hostInstalls).toEqual([]);
	});

	it("retains the process installer for the free global alias", () => {
		const def = compile(`globalThis.sink = global;\n`, { node: true });
		expect(def.runtime.hostInstalls).toContainEqual({
			installer: "mal_host_install_process",
			exports: [],
		});
	});

	it("drops an unreachable free Buffer and an unused node:buffer import", () => {
		const def = compile(
			`import { Buffer as ImportedBuffer } from "node:buffer";\nfunction unused() { return [ImportedBuffer, Buffer]; }\nglobalThis.sink = 1;\n`,
			{ node: true },
		);
		expect(def.runtime.hostInstalls).toEqual([]);
	});

	it("detects and installs the free global `process`", () => {
		const def = compile(`globalThis.sink = process.argv;\n`, { node: true });
		const install = def.runtime.hostInstalls.find(
			(i) => i.installer === "mal_host_install_process",
		);
		expect(install?.exports).toEqual([]);
		expect(def.runtime.functions.flatMap((fn) => fn.instructions)).toContainEqual(
			expect.objectContaining({ opcode: "LOAD_GLOBAL_PROPERTY" }),
		);
	});

	it("stores assignment to process through the global object", () => {
		const def = compile(`process = globalThis.replacement;\n`, { node: true });
		expect(def.runtime.hostInstalls).toContainEqual({
			installer: "mal_host_install_process",
			exports: [],
		});
		expect(def.runtime.functions.flatMap((fn) => fn.instructions)).toContainEqual(
			expect.objectContaining({ opcode: "STORE_GLOBAL_PROPERTY" }),
		);
	});

	it("installs `process` when it is only read by typeof", () => {
		const def = compile(`globalThis.sink = typeof process;\n`, { node: true });
		expect(def.runtime.hostInstalls.map((i) => i.installer)).toContain(
			"mal_host_install_process",
		);
	});

	it("installs a named web global through its group while reads stay on the global object", () => {
		const def = compile(`globalThis.sink = new TextDecoder();\n`, { node: true });
		expect(def.runtime.hostInstalls).toEqual([
			{ installer: "mal_host_install_web_encoding", exports: [] },
		]);
		expect(def.runtime.functions.flatMap((fn) => fn.instructions)).toContainEqual(
			expect.objectContaining({ opcode: "LOAD_GLOBAL_PROPERTY" }),
		);
	});

	it("drops process used only by an unreachable function", () => {
		const def = compile(`function unused() { return process; }\nglobalThis.sink = 1;\n`, {
			node: true,
		});
		expect(def.runtime.hostInstalls).toEqual([]);
	});

	it("emits a direct installer reference for a reached host module", () => {
		const def = compile(
			`import { join } from "node:path";\nglobalThis.sink = join("a");\n`,
			{ node: true },
		);
		const c = emitProgramImage(def, { compiled: false });
		expect(c).toContain(
			"extern void mal_host_install_node_path(MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);",
		);
		expect(c).toContain(".installer = mal_host_install_node_path");
		expect(c).toContain('{ .name = "join", .slot =');
		expect(c).toContain(".host_install_count = 1,");
	});

	it("emits no host symbol for an ordinary program", () => {
		const def = compile(`globalThis.sink = 1 + 1;\n`, { node: false });
		const c = emitProgramImage(def, { compiled: false });
		expect(c).not.toContain("mal_host_install_");
		expect(c).toContain(".host_install_count = 0,");
		expect(c).toContain(".host_installs = nullptr,");
	});

	it("round-trips a compiled host program through the portable wire format", () => {
		const def = compile(
			`import { join } from "node:path";\nglobalThis.sink = [join("a"), process.pid];\n`,
			{ node: true },
		);
		expect(def.runtime.hostInstalls.length).toBeGreaterThan(0);
		const restored = deserializeCompilerArtifact(serializeCompilerArtifact(def));
		expect(restored.runtime.hostInstalls).toEqual(def.runtime.hostInstalls);
	});
});

describe("lazy source builtin providers", () => {
	it.each([
		["global identity comparison", "globalThis.sink = global === globalThis;"],
		["literal process membership test", 'globalThis.sink = "env" in process;'],
	])("keeps the host object selective for a %s", (_use, source) => {
		const image = compile(source);
		const installers = image.runtime.hostInstalls.map(({ installer }) => installer);
		expect(installers).toContain(PROCESS_INSTALLER_SYMBOL);
		expect(installers).not.toContain(NODE_BUILTIN_LOADER_INSTALLER);
	});

	it("retains only the named host global for a locked Reflect.get read", () => {
		const image = compile('globalThis.sink = Reflect.get(globalThis, "Buffer");');
		const hostGlobals = new Set([
			BUFFER_INSTALLER_SYMBOL,
			PROCESS_INSTALLER_SYMBOL,
			...HOST_GLOBAL_INSTALLERS.map(({ installer }) => installer),
		]);
		expect(
			image.runtime.hostInstalls
				.map(({ installer }) => installer)
				.filter((installer) => hostGlobals.has(installer)),
		).toEqual([BUFFER_INSTALLER_SYMBOL]);
		expect(image.runtime.sourceBuiltinProviders).toEqual([]);
	});

	it("publishes canonical state for a statically evaluated source builtin", () => {
		const image = compile('import test from "node:test"; globalThis.test = test;', {
			node: true,
		});
		const provider = image.runtime.sourceBuiltinProviders.find(
			(entry) => entry.id === "node:test",
		);
		const names = provider?.state.map((entry) => entry.name) ?? [];
		expect(names.length).toBeGreaterThan(0);
		expect(names).toEqual([...names].sort());
	});
	it("keeps provider-only native import slots out of startup installation", () => {
		const image = compile(
			'import { createRequire } from "node:module"; globalThis.load = createRequire(import.meta.url);',
			{
				node: true,
			},
		);
		const provider = image.runtime.sourceBuiltinProviders.find(
			(entry) => entry.id === "node:test",
		)!;
		expect(provider).toBeDefined();
		expect(image.runtime.functions[provider.functionIndex]).toBeDefined();
		const startupSlots = new Set(
			image.runtime.hostInstalls.flatMap((install) =>
				install.exports.map((entry) => entry.slot),
			),
		);
		expect(provider.imports.length).toBeGreaterThan(0);
		expect(provider.imports.every((entry) => !startupSlots.has(entry.slot))).toBe(true);
		expect(
			deserializeCompilerArtifact(serializeCompilerArtifact(image)).runtime
				.sourceBuiltinProviders,
		).toEqual(image.runtime.sourceBuiltinProviders);
	});
	it("does not retain provider functions for a literal native import", () => {
		const image = compile(
			'import {join} from "node:path"; globalThis.result=join("a","b");',
			{ node: true },
		);
		expect(image.runtime.sourceBuiltinProviders).toEqual([]);
	});
});
