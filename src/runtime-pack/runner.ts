import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { pinnedLinker } from "#driver/linker";
import { macosSdk, sdkLinkArguments } from "../apple-sdk.ts";
import { touchCacheEntry } from "../cache-management.ts";
import { maligatorCacheDirectory } from "../cache-root.ts";
import { HELPERS, RUNTIME_HALVES, Value } from "../compiler/abi.ts";
import { ENTRY_SYMBOL } from "../compiler/graph.ts";
import { Op, OPERAND_SHAPE, OperandColumn } from "../compiler/ir.ts";
import { numberLayouts } from "../compiler/layout-symbols.ts";
import { NODE_HOST_MODULES } from "../compiler/node-host.ts";
import {
	portableImageHeader,
	PORTABLE_IMAGE_VERSION,
	PortableRoot,
	PortableEngineFlag,
} from "../compiler/portable.ts";
import { pathsOf, RUNTIME } from "../compiler/runtime-operations.ts";
import { INSTALLERS } from "../driver/image/installers.ts";
import {
	ALL_INTL_SERVICES,
	INTL_DATA_SYMBOL,
	intlDataTable,
	resolveIntlData,
} from "../driver/intl-data.ts";
import { constantObject, layoutObject } from "../driver/link.ts";
import { intactLinker } from "../driver/linker.ts";
import { readPack } from "../driver/pack.ts";
import type { RuntimePack } from "../driver/pack.ts";
import { runtimeTarget, ZIG_CC_FLAGS } from "../runtime-target.ts";
import { sha256 } from "../store/store.ts";
import { pinnedZigDownload } from "../toolchain-fetch.ts";
import { runtimeCases, runtimeEnumerator } from "./compiler-abi.ts";

const sourceDirectory = path.resolve(import.meta.dirname, "../../runtime/pack");
const runnerSource = path.join(sourceDirectory, "runner.c");
const executorSource = path.join(sourceDirectory, "portable_executor.c");
const fullRunnerName = "runner-full";

const deferredInstallers = new Set([
	...INSTALLERS.filter(({ deferredInPortableRunner }) => deferredInPortableRunner).map(
		({ name }) => name,
	),
	...NODE_HOST_MODULES.filter((module) => module.deferredInPortableRunner).map(
		({ installer }) => installer,
	),
]);

export interface PreparedRunner {
	readonly runner: string;
	/** Executable with every pack installer linked, suitable for distribution as one file. */
	readonly fullRunner: string;
	readonly hit: boolean;
	readonly mutablePrimordials: boolean;
	readonly realms: boolean;
}

/**
 * Prepares the pack's portable runners together. Keep the two executables beside
 * each other for selective startup, or distribute the full runner on its own.
 * Image builds only write an image. Their installer table decides which runner
 * starts the VM. A fixture entry gets a single full runner so every image
 * launches through the same custom entry.
 */
export function prepareRunner(
	packJson: string,
	fixtureEntry?: Uint8Array,
): PreparedRunner {
	const pack = readPack(packJson);
	const include = path.join(path.dirname(path.resolve(packJson)), "include");
	if (!existsSync(path.join(include, "mal_poc.h")))
		throw new Error(`${packJson}: the pack has no include/mal_poc.h`);
	const deferred = new Set(
		fixtureEntry === undefined
			? pack.installers.filter((name) => deferredInstallers.has(name))
			: [],
	);
	const mutablePrimordials = pack.primordials === "mutable";
	const realms = pack.realmsEnabled === true;
	const engine = { mutablePrimordials, realms };
	const installers =
		pack.runtimeCompiler === undefined ? pack.installers : [...pack.installers, "eval"];
	const header = operationsHeader(installers, deferred, engine);
	const fullHeader =
		deferred.size > 0 ? operationsHeader(installers, new Set(), engine) : undefined;
	// An image doesn't say which languages it is for, so its runner has all of them.
	const intl = pack.installers.includes("intl")
		? resolveIntlData(pack, ALL_INTL_SERVICES, "all")
		: undefined;
	const toolchain = runnerToolchain(pack);
	const linker = pinnedLinker();
	const key = sha256(
		JSON.stringify([
			pack.identity,
			pack.linkInputs,
			pack.linkArgs,
			intl?.digest,
			pack.target === "aarch64-apple-darwin" ? [pack.minimumOs, pack.sdk] : [],
			sha256(readFileSync(runnerSource)),
			sha256(readFileSync(executorSource)),
			sha256(readFileSync(import.meta.filename)),
			header,
			fullHeader,
			toolchain.version,
			linker.digest,
			...(fixtureEntry === undefined ? [] : [sha256(fixtureEntry)]),
		]),
	);
	const root = path.join(maligatorCacheDirectory(), "portable-runners");
	const directory = path.join(root, key);
	const runner = path.join(directory, "runner");
	const fullRunner =
		fullHeader === undefined ? runner : path.join(directory, fullRunnerName);
	if (existsSync(runner) && existsSync(fullRunner)) {
		touchCacheEntry(directory);
		return { runner, fullRunner, ...engine, hit: true };
	}
	mkdirSync(root, { recursive: true });
	const staging = mkdtempSync(path.join(root, `.${key}.${process.pid}.`));
	const entry = path.join(staging, "fixture-entry.o");
	const locales = path.join(staging, "locale-data.o");
	const layouts = path.join(staging, "layouts.o");
	function compile(name: string, header: string) {
		writeFileSync(path.join(staging, "portable_ops.h"), header);
		const object = path.join(staging, "runner.o");
		const executor = path.join(staging, "portable_executor.o");
		const archive = path.join(staging, "libmal_portable_executor.a");
		const sanitizerFlags =
			pack.sanitizer === "ubsan"
				? ["-fsanitize=undefined", "-fno-sanitize-recover=all"]
				: pack.sanitizer === "asan"
					? [
							"-fsanitize=undefined",
							"-fno-sanitize-recover=all",
							"-Xclang",
							"-fsanitize=address",
							"-Xclang",
							"-fsanitize-address-use-after-return=never",
						]
					: pack.sanitizer === "tsan"
						? ["-fsanitize=thread"]
						: [];
		for (const [source, output] of [
			[runnerSource, object],
			[executorSource, executor],
		] as const) {
			execFileSync(
				toolchain.cc,
				[
					...toolchain.target,
					...(fixtureEntry === undefined ? [] : ["-DMAL_RUNNER_FIXTURE"]),
					"-std=c2x",
					"-O2",
					"-Wall",
					...sanitizerFlags,
					"-Wextra",
					"-I",
					include,
					"-I",
					staging,
					"-c",
					source,
					"-o",
					output,
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
		}
		const [ar, ...archiveArguments] = toolchain.ar;
		execFileSync(ar, [...archiveArguments, "rcs", archive, executor], {
			env: { ...process.env, ZERO_AR_DATE: "1" },
		});
		execFileSync(
			intactLinker(),
			[
				"-flavor",
				pack.target === "aarch64-apple-darwin" ? "darwin" : "gnu",
				"-o",
				path.join(staging, name),
				object,
				...(fixtureEntry === undefined ? [] : [entry]),
				...(intl === undefined ? [] : [locales]),
				archive,
				...(pack.runtimeCompiler === undefined
					? []
					: [layouts, pack.runtimeCompiler.archive]),
				...pack.linkInputs,
				...pack.linkArgs,
				...(toolchain.sdk === undefined
					? []
					: sdkLinkArguments(toolchain.sdk, path.join(staging, "sdk"))),
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		rmSync(object);
		rmSync(executor);
		rmSync(archive);
		rmSync(path.join(staging, "sdk"), { recursive: true, force: true });
	}
	try {
		if (fixtureEntry !== undefined) writeFileSync(entry, fixtureEntry);
		if (intl !== undefined)
			writeFileSync(
				locales,
				constantObject(pack, INTL_DATA_SYMBOL, intlDataTable(pack.directory, intl)),
			);
		if (pack.runtimeCompiler !== undefined)
			writeFileSync(
				layouts,
				layoutObject(pack, numberLayouts([pack.runtimeCompiler.layouts])),
			);
		if (fullHeader !== undefined) compile(fullRunnerName, fullHeader);
		compile("runner", header);
		if (fixtureEntry !== undefined) rmSync(entry);
		rmSync(locales, { force: true });
		rmSync(layouts, { force: true });
		try {
			renameSync(staging, directory);
		} catch (error) {
			// A concurrent preparation published the same runner first.
			if (!existsSync(runner) || !existsSync(fullRunner)) throw error;
		}
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	return { runner, fullRunner, ...engine, hit: false };
}

/** Selects the executable before launch so an image never pays for loading both runners. */
export function runnerForImage(
	runners: Pick<
		PreparedRunner,
		"runner" | "fullRunner" | "mutablePrimordials" | "realms"
	>,
	image: Uint8Array,
): string {
	const { installers, mutablePrimordials, realms } = portableImageHeader(image);
	if (mutablePrimordials !== runners.mutablePrimordials)
		throw new Error("the image and runner have different primordials policies");
	if (realms !== runners.realms)
		throw new Error("the image and runner have different realm policies");
	return installers.some((name) => deferredInstallers.has(name))
		? runners.fullRunner
		: runners.runner;
}

/**
 * How the runner compiles for the pack's target, as the pack's own objects did: the
 * host's `cc` for arm64 macOS, and for Linux the pinned Zig for the pack's glibc and CPU
 * baseline. `version` keys the runner to the compiler.
 */
function runnerToolchain(pack: RuntimePack): {
	cc: string;
	target: ReadonlyArray<string>;
	ar: readonly [string, ...Array<string>];
	/** The SDK its objects take system libraries from, for a pack without them. */
	sdk?: string;
	version: string;
} {
	if (pack.target === "aarch64-apple-darwin")
		return {
			sdk: macosSdk(process.env).path,
			cc: "cc",
			target: ["-arch", "arm64", `-mmacosx-version-min=${pack.minimumOs}`],
			ar: ["ar"],
			version: execFileSync("cc", ["--version"], { encoding: "utf8" }),
		};
	const zig =
		process.env.ZIG ??
		pinnedZigDownload(process.platform, process.arch, maligatorCacheDirectory())
			?.executable;
	if (zig === undefined || !existsSync(zig))
		throw new Error(
			`the ${pack.target} runner compiles with Zig; set ZIG to its executable`,
		);
	const { zigTarget, zigCpu } = runtimeTarget(pack.target);
	return {
		cc: zig,
		target: ["cc", "-target", zigTarget, zigCpu, ...ZIG_CC_FLAGS],
		ar: [zig, "ar"],
		version: execFileSync(zig, ["version"], { encoding: "utf8" }),
	};
}

/**
 * The function of the pack that C may call for a helper. One that starts as machine code
 * expects what the register convention of compiled code holds, such as the VM's own register.
 */
function helperFunction(name: keyof typeof HELPERS): string {
	const startsAsMachineCode = Object.hasOwn(RUNTIME_HALVES, name);
	return (
		startsAsMachineCode
			? RUNTIME_HALVES[name as keyof typeof RUNTIME_HALVES]
			: HELPERS[name]
	).slice(1);
}

/**
 * What the executor needs of the runtime operations: how many operands each takes, a case
 * for each helper that takes them as they are, and the labels of what goes to the pack's
 * dispatcher. It has cases of its own for the others.
 */
function runtimeOperations(): Array<string> {
	const calls: Array<string> = [];
	const dispatched: Array<(typeof RUNTIME)[number]> = [];
	for (const operation of RUNTIME) {
		const [path, ...others] = pathsOf(operation, "portable");
		if (path === undefined || others.length > 0) continue;
		if (path.by === "runtime") dispatched.push(operation);
		else if (path.passes === "arguments") {
			const helper = helperFunction(path.by as keyof typeof HELPERS);
			const operands = Array.from(
				{ length: operation.operands.least },
				(_, at) => `, operand(${at})`,
			);
			calls.push(
				`case ${runtimeEnumerator(operation.name)}: result = ${helper}(vm${operands.join("")}); break;`,
			);
		}
	}
	const counts = RUNTIME.map(
		({ operands: { least, most, group } }) =>
			`{ ${least}, ${most === Infinity ? "INT32_MAX" : most}, ${group} }`,
	);
	return [
		`#define MAL_RUNNER_RUNTIME_OPERANDS { ${counts.join(", ")} }`,
		`#define MAL_RUNNER_RUNTIME_CALLS(operand) ${calls.join(" ")}`,
		`#define MAL_RUNNER_RUNTIME_DISPATCHED ${runtimeCases(dispatched)}`,
	];
}

/** The constants `runner.c` shares with the compiler, taken from the compiler's own tables. */
export function operationsHeader(
	providedInstallers: ReadonlyArray<string>,
	deferred: ReadonlySet<string>,
	{ mutablePrimordials, realms }: Pick<PreparedRunner, "mutablePrimordials" | "realms">,
): string {
	const lines = [
		"/* Generated by src/runtime-pack/runner.ts from the compiler's tables. */",
		"#pragma once",
		"",
	];
	for (const [name, code] of Object.entries(Op))
		lines.push(
			`#define MAL_OP_${name.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()} ${code}`,
		);
	for (const [name, bit] of Object.entries(OperandColumn))
		lines.push(`#define MAL_OPERAND_${name.toUpperCase()} ${bit}`);
	lines.push(`#define MAL_RUNNER_OPERAND_SHAPES { ${OPERAND_SHAPE.join(", ")} }`);
	for (const [name, code] of Object.entries(PortableRoot))
		lines.push(
			`#define MAL_ROOT_${name.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase()} ${code}`,
		);
	lines.push(`#define MAL_RUNNER_OBJECT_CLASS (((MalValue) ${Value.objectClass}) << 48)`);
	// Only names from the compiler's installer registry become C identifiers.
	const names = INSTALLERS.filter(({ name }) => providedInstallers.includes(name)).map(
		({ name }) => name,
	);
	if (providedInstallers.includes("eval")) names.push("eval");
	const installers = names.map((name) =>
		deferred.has(name) ? undefined : `mal_poc_installer_${name}`,
	);
	const linkedRows = installers.flatMap((symbol, index) =>
		symbol === undefined ? [] : [`&installer_slots[${index}]`],
	);
	lines.push(
		...installers.flatMap((symbol) =>
			symbol === undefined ? [] : [`extern const MalPocInstaller ${symbol};`],
		),
		`#define MAL_RUNNER_INSTALLER_ROWS { ${[...installers.map((symbol) => (symbol === undefined ? "nullptr" : `&${symbol}`)), "nullptr"].join(", ")} }`,
		`#define MAL_RUNNER_INSTALLER_NAMES { ${[...names.map((name) => JSON.stringify(name)), "nullptr"].join(", ")} }`,
		`#define MAL_RUNNER_INSTALLER_COUNT ${installers.length}`,
		`#define MAL_RUNNER_IMAGE_INSTALLERS { ${[...linkedRows, "nullptr"].join(", ")} }`,
		`#define MAL_RUNNER_LINKED_INSTALLER_COUNT ${linkedRows.length}`,
		...runtimeOperations(),
	);
	if (deferred.size > 0)
		lines.push(`#define MAL_RUNNER_COMPANION ${JSON.stringify(fullRunnerName)}`);
	lines.push(
		`#define MAL_RUNNER_IMAGE_VERSION ${PORTABLE_IMAGE_VERSION}`,
		`#define MAL_IMAGE_MUTABLE_PRIMORDIALS ${PortableEngineFlag.mutablePrimordials}`,
		`#define MAL_IMAGE_REALMS ${PortableEngineFlag.realms}`,
		`#define MAL_IMAGE_ASSETS ${PortableEngineFlag.assets}`,
		`#define MAL_RUNNER_ASSETS ${Number(names.includes("assets") && !deferred.has("assets"))}`,
		`#define MAL_RUNNER_MUTABLE_PRIMORDIALS ${Number(mutablePrimordials)}`,
		`#define MAL_RUNNER_REALMS ${Number(realms)}`,
		`#define MAL_RUNNER_CANONICAL_NAN ((MalValue) 0x${Value.nan.toString(16)}ull)`,
		`#define MAL_RUNNER_ENTRY_SYMBOL ${JSON.stringify(ENTRY_SYMBOL)}`,
		"",
	);
	return lines.join("\n");
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: { pack: { type: "string" }, full: { type: "boolean" } },
	});
	const pack = values.pack ?? process.env.MALIGATOR_DRIVER_PACK;
	if (pack === undefined) {
		process.stderr.write(
			"usage: node src/runtime-pack/runner.ts --pack <pack.json> [--full] (default pack: $MALIGATOR_DRIVER_PACK)\n",
		);
		process.exit(2);
	}
	const prepared = prepareRunner(pack);
	process.stdout.write(`${values.full ? prepared.fullRunner : prepared.runner}\n`);
}
