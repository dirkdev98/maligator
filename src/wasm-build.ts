import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ResolvedBuildConfig } from "./build-config.ts";
import { CompilerUnavailableError } from "./compiler-unavailable.ts";
import { toolArguments } from "./toolchain.ts";
import type { WasmToolchain } from "./toolchain.ts";

export const WASM_ABI_VERSION = 1;
export const WASM_EXPORTS = [
	"mal_wasm_abi_version",
	"mal_wasm_init",
	"mal_wasm_call",
	"mal_wasm_output_length",
	"mal_wasm_status",
	"mal_wasm_collection_count",
	"mal_wasm_release",
	"mal_wasm_dispose",
	"malloc",
	"free",
];

export interface WasmBuildOptions {
	root: string;
	entry: string;
	config: ResolvedBuildConfig;
	output: string;
	memoryBytes?: number;
}

export function assertWasmEngineConfig(config: ResolvedBuildConfig): void {
	if (
		config.engine.eval !== false ||
		config.engine.realms ||
		config.engine.temporal ||
		config.engine.intl.enabled
	) {
		throw new Error(
			"The Wasm reactor supports the synchronous engine with eval, realms, Intl and Temporal disabled",
		);
	}
}

export function validateWasmModule(bytes: Uint8Array): void {
	const module = new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>);
	const exportNames = new Set(
		WebAssembly.Module.exports(module).map((item) => item.name),
	);
	for (const name of ["memory", ...WASM_EXPORTS]) {
		if (!exportNames.has(name)) throw new Error(`Wasm reactor is missing export ${name}`);
	}
	for (const item of WebAssembly.Module.imports(module)) {
		if (item.module !== "wasi_snapshot_preview1" || item.kind !== "function")
			throw new Error(`Unexpected Wasm import: ${item.module}.${item.name}`);
	}
}

/**
 * Validate a Wasm reactor request, then reject it: the reactor links the entry's
 * compiled program, and this build has no application compiler to produce it.
 */
export function buildWasmEngine(options: WasmBuildOptions): never {
	assertWasmEngineConfig(options.config);
	const memoryBytes = options.memoryBytes ?? 256 * 1024 * 1024;
	if (
		!Number.isSafeInteger(memoryBytes) ||
		memoryBytes < 32 * 1024 * 1024 ||
		memoryBytes > 1024 * 1024 * 1024 ||
		memoryBytes % 65536 !== 0
	) {
		throw new Error("Wasm memory must be page-aligned and between 32 MiB and 1 GiB");
	}
	throw new CompilerUnavailableError("npm run wasm:build");
}

export function probeWasmToolchain(root: string, toolchain: WasmToolchain): void {
	mkdirSync(path.join(root, ".cache"), { recursive: true });
	const directory = mkdtempSync(path.join(root, ".cache/wasm-doctor-"));
	try {
		const source = path.join(directory, "probe.c");
		const output = path.join(directory, "probe.wasm");
		writeFileSync(
			source,
			"#include <stdint.h>\nstatic_assert(sizeof(void *) == 4);\nint probe(void) { return 42; }\n",
		);
		execFileSync(
			toolchain.tools.cc.path,
			[
				...toolArguments(toolchain.tools.cc, []),
				"-std=c2x",
				"-mexec-model=reactor",
				"-Wl,--export=probe",
				source,
				"-o",
				output,
			],
			{
				timeout: 60_000,
				stdio: "pipe",
				env: process.env,
			},
		);
		const module = new WebAssembly.Module(readFileSync(output));
		const instance = new WebAssembly.Instance(module, {});
		if ((instance.exports.probe as () => number)() !== 42)
			throw new Error("Wasm toolchain control failed");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
