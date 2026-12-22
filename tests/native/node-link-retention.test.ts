import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { expectMissingOptimization } from "../helpers/missing-optimization.ts";
import { matchingNativeSymbols } from "../helpers/native-symbols.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const BUILTIN_REGISTRY_LOOKUP = "mal_node_module_get_builtin";

function runSelectedHostFixture(file: string, env: NodeJS.ProcessEnv = {}): string {
	const directory = mkdtempSync(path.join(os.tmpdir(), "mal-node-selected-exports-"));
	const fixture = `tests/local/${file}`;
	try {
		const binary = buildNativeBinary({
			fixture,
			name: path.parse(file).name,
			outDir: directory,
			mainFile: HOST_MAIN,
			toolchainBridge: false,
			config: resolveBuildConfig({}),
		});
		return runToStdout(binary, { env: { ...STRESS_ENV, ...env } });
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

it.each([
	["selected exports", "node-selected-host-exports.cjs"],
	["alias identity and reflected exports", "node-selected-host-alias.mjs"],
	["the complete module for a destructured loader", "node-selected-host-loader.cjs"],
	["the public URL export order", "node-selected-host-url-order.cjs"],
	[
		"the complete modules a computed lookup names",
		"node-selected-host-runtime-lookup.cjs",
	],
])("preserves %s under native host installation", (_label, file) => {
	const env = { MAL_HOST_LOADER_KEY: "getBuiltinModule" };
	const stdout = nodeReferenceOutput([`tests/local/${file}`], {
		env: { ...process.env, ...env, NODE_NO_WARNINGS: "1" },
	});
	expect(runSelectedHostFixture(file, env)).toBe(stdout);
});

/** The Node modules among the installers, without language components and output hooks. */
function nodeModules(installers: ReadonlyArray<string>): Array<string> {
	return installers.filter(
		(symbol) => symbol.startsWith("mal_host_install_node_") && !symbol.endsWith("_hooks"),
	);
}

describe("node host installer link retention", () => {
	let hostMainInstallers: Array<string>;
	let pathInstallers: Array<string>;
	let processInstallers: Array<string>;
	let literalBuiltinInstallers: Array<string>;
	let deadPathInstallers: Array<string>;
	let bufferInstallers: Array<string>;
	let deadBufferInstallers: Array<string>;
	let literalCjsInstallers: Array<string>;

	async function installers(fixture: string, name: string): Promise<Array<string>> {
		const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-link-retention-"));
		try {
			return await matchingNativeSymbols(
				buildNativeBinary({
					fixture,
					name,
					mainFile: HOST_MAIN,
					outDir,
					// Production builds disable eval. Runtime eval keeps every global group
					// and builtin that code compiled at run time could name.
					evalEnabled: false,
				}),
				(symbol, type) =>
					type === "T" &&
					(symbol.startsWith("mal_host_install_") || symbol === BUILTIN_REGISTRY_LOOKUP),
			);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	}

	beforeAll(async () => {
		hostMainInstallers = await installers(
			"tests/local/node-link-empty.mjs",
			"node-link-empty",
		);
		pathInstallers = await installers("tests/local/node-link-path.mjs", "node-link-path");
		processInstallers = await installers(
			"tests/local/node-link-process.mjs",
			"node-link-process",
		);
		literalBuiltinInstallers = await installers(
			"tests/local/node-link-builtin-literal.mjs",
			"node-link-builtin-literal",
		);
		deadPathInstallers = await installers(
			"tests/local/node-link-dead-path.mjs",
			"node-link-dead-path",
		);
		bufferInstallers = await installers(
			"tests/local/node-link-buffer.mjs",
			"node-link-buffer",
		);
		deadBufferInstallers = await installers(
			"tests/local/node-link-dead-buffer.mjs",
			"node-link-dead-buffer",
		);
		literalCjsInstallers = await installers(
			"tests/local/node-link-cjs-path.cjs",
			"node-link-cjs-path",
		);
	}, 1_200_000);

	it("omits optional installers from an empty Node program", () => {
		expect(hostMainInstallers).not.toContain("mal_host_install_node_path");
	});

	it("links no builtin a process-only program cannot load", () => {
		expect(processInstallers).toContain("mal_host_install_process");
		expect(processInstallers).not.toContain("mal_host_install_node_os");
		expect(processInstallers).not.toContain("mal_host_install_node_sqlite");
		expect(processInstallers).not.toContain(BUILTIN_REGISTRY_LOOKUP);
	});

	it("links only the module a literal getBuiltinModule call names", () => {
		expect(nodeModules(literalBuiltinInstallers)).toEqual(
			[...nodeModules(processInstallers), "mal_host_install_node_os"].sort(),
		);
	});

	it("keeps literal CommonJS builtin loading selective", () => {
		expect(nodeModules(literalCjsInstallers)).toEqual(nodeModules(pathInstallers));
	});

	it("links no Node host when the path import's only read is optimized away", () => {
		expectMissingOptimization("link only the Node exports a program reads", () =>
			expect(deadPathInstallers).toEqual(hostMainInstallers),
		);
	});

	it.runIf(process.platform === "darwin")(
		"links EventEmitter without Node streams for a named file watcher",
		async () => {
			const watchInstallers = await installers(
				"tests/local/node-fs-watch-exhausted.mjs",
				"node-link-fs-watch",
			);
			expect(watchInstallers).toContain("mal_host_install_node_events");
			expectMissingOptimization("link only the Node exports a program reads", () =>
				expect(watchInstallers).not.toContain("mal_host_install_node_stream"),
			);
		},
	);

	it("links the Buffer global without installing the node:buffer module", () => {
		expect(bufferInstallers).not.toContain(BUILTIN_REGISTRY_LOOKUP);
	});

	it("links no Node host when the Buffer import's only read is optimized away", () => {
		expectMissingOptimization("link only the Node exports a program reads", () =>
			expect(deadBufferInstallers).toEqual(hostMainInstallers),
		);
	});
});
