import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ResolvedBuildConfig } from "../src/build-config.ts";
import { CompilerUnavailableError } from "../src/compiler-unavailable.ts";
import { primordialInventoryDigest } from "./primordial-catalog-data.ts";
import type { PrimordialInventoryMetadata } from "./primordial-inventory-audit.ts";
import {
	primordialInventoryConfig,
	primordialInventoryModes,
} from "./primordial-inventory-config.ts";
import { normalizePrimordialInventory } from "./primordial-inventory-data.ts";
import type { InventoryHostInstall } from "./primordial-inventory-data.ts";
import { captureVerificationSource } from "./verification-source.ts";
import type { VerificationSource } from "./verification-source.ts";

/**
 * A native program that links `runtime/primordial_inventory_test_main.c` with an
 * image whose install table retains every installer the mode allows, unstripped so
 * native callbacks resolve to symbols.
 */
interface PrimordialInventoryProgram {
	readonly binary: string;
	readonly hostInstalls: ReadonlyArray<InventoryHostInstall>;
}

/**
 * Building the inventory program compiles a fixture that reaches every global and
 * module. Without an application compiler a capture stops here, and the tracked
 * captures under `contracts/primordials/` stay the generators' input.
 */
function buildPrimordialInventoryProgram(mode: string): PrimordialInventoryProgram {
	throw new CompilerUnavailableError(`the ${mode} primordial inventory capture`);
}

/** Runs a built inventory program and records its capture for one mode. */
function recordPrimordialInventory({
	mode,
	outDir,
	config,
	program,
	source,
}: {
	readonly mode: string;
	readonly outDir: string;
	readonly config: ResolvedBuildConfig;
	readonly program: PrimordialInventoryProgram;
	/** The sources the program was built from, which must not change until recorded. */
	readonly source: VerificationSource;
}) {
	execFileSync(program.binary, ["--check-no-getter"], {
		stdio: "ignore",
		timeout: 60_000,
	});
	const jsonl = execFileSync(program.binary, {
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
		const symbols = execFileSync("nm", ["-n", program.binary], {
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
		const native = normalizePrimordialInventory(jsonl, program.hostInstalls, callbacks);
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
	const phases = normalizePrimordialInventory(jsonl, program.hostInstalls);
	writeFileSync(
		path.join(outDir, `inventory-${mode}.json`),
		`${JSON.stringify(phases, null, 2)}\n`,
	);
	writeFileSync(
		path.join(outDir, `inventory-${mode}-config.json`),
		`${JSON.stringify(
			{ config, binary: program.binary, hostInstalls: program.hostInstalls },
			null,
			2,
		)}\n`,
	);
	if (!isDeepStrictEqual(source, captureVerificationSource(process.cwd())))
		throw new Error("Source changed during primordial inventory capture");
	const metadata: PrimordialInventoryMetadata = {
		schemaVersion: 2,
		platform: process.platform,
		arch: process.arch,
		mode,
		config,
		source,
		phaseDigest: primordialInventoryDigest(phases),
	};
	writeFileSync(
		path.join(outDir, `inventory-${mode}-metadata.json`),
		`${JSON.stringify(metadata, null, 2)}\n`,
	);
	return { phases, config, metadata };
}

function capturePrimordialInventory(mode: string, outDir: string) {
	mkdirSync(outDir, { recursive: true });
	// A failed recapture must not retain an earlier completion certificate.
	rmSync(path.join(outDir, `inventory-${mode}-metadata.json`), { force: true });
	const source = captureVerificationSource(process.cwd());
	return recordPrimordialInventory({
		mode,
		outDir,
		config: primordialInventoryConfig(mode),
		program: buildPrimordialInventoryProgram(mode),
		source,
	});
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
