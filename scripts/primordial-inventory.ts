import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { canonicalEmbedDeclaration } from "../src/asset-producers.ts";
import type { EmbedRequest } from "../src/asset-producers.ts";
import { NODE_HOST_MODULES, PROCESS_HOST_MODULE } from "../src/compiler/node-host.ts";
import { PLATFORM_MODULES } from "../src/platform/catalog.ts";
import { buildNativeBinary } from "../src/test-harness.ts";
import { writePrimordialInventoryDriver } from "../tests/helpers/primordial-inventory.ts";
import { primordialInventoryDigest } from "./primordial-catalog-data.ts";
import type { PrimordialInventoryMetadata } from "./primordial-inventory-audit.ts";
import {
	primordialInventoryConfig,
	primordialInventoryModes,
} from "./primordial-inventory-config.ts";
import { normalizePrimordialInventory } from "./primordial-inventory-data.ts";
import { captureVerificationSource } from "./verification-source.ts";

/** What a program embeds, by the name of its inventory root. */
const EMBEDDED = {
	EmbeddedFile: { kind: "file", specifier: "./sample.txt" },
	EmbeddedDirectory: { kind: "directory", specifier: "./assets" },
} as const satisfies Record<string, EmbedRequest>;

/**
 * A program that imports every module `mode` allows. It names no globals: a program with
 * a C entry gets every global its configuration allows.
 */
function inventorySource(mode: string): string {
	if (mode === "minimal") return "";
	const modules =
		mode === "web"
			? ["maligator:http"]
			: [
					...[PROCESS_HOST_MODULE, ...NODE_HOST_MODULES].map(
						({ specifier }) => specifier,
					),
					// Reading the public modules keeps the internal ones they import.
					...PLATFORM_MODULES.filter(
						({ id, internal }) =>
							!internal && id !== "maligator:test" && id !== "maligator:assets",
					).map(({ id }) => id),
				];
	const lines = modules.map(
		(id, index) =>
			`import * as module${index} from ${JSON.stringify(id)};\nglobalThis.module${index} = module${index};`,
	);
	if (mode !== "web")
		lines.push(
			'import { embedDirectory, embedFile } from "maligator:assets";',
			`globalThis.file = embedFile(${JSON.stringify(EMBEDDED.EmbeddedFile.specifier)});`,
			`globalThis.directory = embedDirectory(${JSON.stringify(EMBEDDED.EmbeddedDirectory.specifier)});`,
		);
	return lines.join("\n");
}

/**
 * Links the runtime's inventory driver with an image whose install table keeps every
 * installer `mode` allows, unstripped so native callbacks resolve to symbols.
 */
function buildInventoryProgram(mode: string, directory: string): string {
	const fixture = path.join(directory, "inventory.mjs");
	writeFileSync(path.join(directory, "package.json"), '{ "type": "module" }\n');
	writeFileSync(path.join(directory, EMBEDDED.EmbeddedFile.specifier), "inventory\n");
	mkdirSync(path.join(directory, EMBEDDED.EmbeddedDirectory.specifier));
	writeFileSync(
		path.join(directory, EMBEDDED.EmbeddedDirectory.specifier, "sample.txt"),
		"inventory\n",
	);
	writeFileSync(fixture, inventorySource(mode));
	const declare = (request: EmbedRequest) =>
		canonicalEmbedDeclaration(
			request,
			path.join(directory, request.specifier),
			() => directory,
			path.normalize(request.specifier),
		);
	return buildNativeBinary({
		fixture,
		name: `inventory-${mode}`,
		mainFile: writePrimordialInventoryDriver(
			directory,
			mode === "minimal" || mode === "web"
				? {}
				: {
						EmbeddedFile: declare(EMBEDDED.EmbeddedFile),
						EmbeddedDirectory: declare(EMBEDDED.EmbeddedDirectory),
					},
		),
		outDir: directory,
		config: primordialInventoryConfig(mode),
		production: true,
		profileEnabled: mode === "diagnostic",
		environment: { ...process.env, MAL_PERF_STATS: mode === "diagnostic" ? "1" : "0" },
	});
}

function capturePrimordialInventory(mode: string, outDir: string): void {
	mkdirSync(outDir, { recursive: true });
	// A failed recapture must not retain an earlier completion certificate.
	rmSync(path.join(outDir, `inventory-${mode}-metadata.json`), { force: true });
	const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "mal-inventory-")));
	try {
		recordPrimordialInventory(mode, outDir, directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/** Builds and runs the inventory program in `directory` and records its capture. */
function recordPrimordialInventory(
	mode: string,
	outDir: string,
	directory: string,
): void {
	const source = captureVerificationSource(process.cwd());
	const binary = buildInventoryProgram(mode, directory);
	execFileSync(binary, ["--check-no-getter"], {
		stdio: "ignore",
		timeout: 60_000,
	});
	const jsonl = execFileSync(binary, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		timeout: 60_000,
		env: {
			PATH: "/usr/bin:/bin",
			LANG: "C",
			TZ: "UTC",
			...(mode === "diagnostic"
				? {
						MAL_HOST_GC: "1",
						MAL_GC_STATS: "1",
						MAL_GC_CONTROL: "1",
						MAL_ALLOC_FAIL_TEST: "1",
						MAL_PERF_STATS: "1",
						MAL_PERF_CONTROL: "1",
					}
				: {}),
		},
	});
	writeFileSync(path.join(outDir, `inventory-${mode}.jsonl`), jsonl);
	if (mode === "full") {
		const symbols = execFileSync("nm", ["-n", binary], {
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
			timeout: 60_000,
		})
			.split("\n")
			.flatMap((line) => {
				const match = /^([0-9a-fA-F]+) [tT] (.+)$/.exec(line);
				return match === null
					? []
					: [
							{
								address: BigInt(`0x${match[1]}`),
								name: match[2]!.replace(process.platform === "darwin" ? /^_/ : /^$/, ""),
							},
						];
			});
		const anchor = symbols.find(
			(symbol) => symbol.name === "inventory_forbidden_accessor",
		);
		if (anchor === undefined)
			throw new Error("Native symbol inventory requires an unstripped binary");
		const callbacks = new Map(
			symbols.map((symbol) => [
				(symbol.address - anchor.address).toString(),
				symbol.name,
			]),
		);
		const native = normalizePrimordialInventory(jsonl, callbacks);
		writeFileSync(
			path.join(outDir, "native-bindings.json"),
			`${JSON.stringify(
				native[0]!.nodes
					.filter((node) => node.locked && node.callable)
					.map((node) => {
						if (node.nativeSymbol === undefined)
							throw new Error(`Missing native symbol ${node.id}`);
						return { id: node.id, symbol: node.nativeSymbol };
					}),
				null,
				2,
			)}\n`,
		);
	}
	const phases = normalizePrimordialInventory(jsonl);
	writeFileSync(
		path.join(outDir, `inventory-${mode}.json`),
		`${JSON.stringify(phases, null, 2)}\n`,
	);
	if (!isDeepStrictEqual(source, captureVerificationSource(process.cwd())))
		throw new Error("Source changed during primordial inventory capture");
	const metadata: PrimordialInventoryMetadata = {
		schemaVersion: 2,
		platform: process.platform,
		arch: process.arch,
		mode,
		config: primordialInventoryConfig(mode),
		source,
		phaseDigest: primordialInventoryDigest(phases),
	};
	writeFileSync(
		path.join(outDir, `inventory-${mode}-metadata.json`),
		`${JSON.stringify(metadata, null, 2)}\n`,
	);
}

if (process.argv[1]?.endsWith("/primordial-inventory.ts")) {
	const selection = process.argv[2];
	const shard = /^--shard=(\d+)\/(\d+)$/.exec(selection ?? "");
	if (
		selection === undefined ||
		(selection.startsWith("--") && selection !== "--all" && shard === null)
	)
		throw new Error(
			"Usage: node scripts/primordial-inventory.ts MODE|--all|--shard=INDEX/COUNT [output-directory]",
		);
	const modes =
		selection === "--all"
			? primordialInventoryModes
			: shard === null
				? [selection]
				: primordialInventoryModes.filter(
						(_, index) => index % Number(shard[2]) === Number(shard[1]),
					);
	if (modes.length === 0) throw new Error(`No inventory modes in ${selection}`);
	const outDir = path.resolve(process.argv[3] ?? ".cache/primordial-inventory");
	// Later modes still capture after a failure so one run retains every mode's evidence.
	for (const mode of modes) {
		try {
			capturePrimordialInventory(mode, outDir);
			console.log(path.join(outDir, `inventory-${mode}.jsonl`));
		} catch (error) {
			console.error(`Capturing ${mode} failed:`, error);
			process.exitCode = 1;
		}
	}
}
