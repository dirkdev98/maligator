import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { requirementsForCommand } from "./command-requirements.ts";
import type { CommandKind, CommandRequirements } from "./command-requirements.ts";
import { testStagePacks } from "./test-stage-packs.ts";
import {
	DRIVER_ALLOCATION_TEST,
	DRIVER_VITEST_CONFIG,
} from "./test-suite-driver-cases.ts";

export type Tier = "smoke" | "check" | "full";
export type Policy = "bail" | "complete";
export type Lane =
	| "quality"
	| "native"
	| "sanitizer"
	| "standards"
	| "compiler"
	| "rust"
	| "driver"
	| "slow-units"
	| "remainder";
export const lanes: ReadonlyArray<Lane> = [
	"quality",
	"native",
	"sanitizer",
	"standards",
	"compiler",
	"rust",
	"driver",
	"slow-units",
	"remainder",
];

export interface Command {
	kind: CommandKind;
	name: string;
	command: string;
	args: Array<string>;
	requirements: CommandRequirements;
	/** The lane, when it is not the one the command's kind implies. */
	lane?: Lane;
	env?: NodeJS.ProcessEnv;
	/** Canonical stage whose selection this shard stage partitions. */
	parent?: string;
}

const root = path.resolve(import.meta.dirname, "..");

function readManifest(file: string): Array<string> {
	const entries = readFileSync(path.join(root, file), "utf8")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"));
	if (new Set(entries).size !== entries.length) {
		throw new Error(`${file} contains duplicate entries`);
	}
	if (entries.length === 0) throw new Error(`${file} must contain at least one entry`);
	return entries;
}

function assertDisjoint(label: string, left: Array<string>, right: Array<string>) {
	const leftSet = new Set(left);
	const overlap = right.filter((entry) => leftSet.has(entry));
	if (overlap.length > 0) {
		throw new Error(`${label} selections overlap: ${overlap.join(", ")}`);
	}
}

export function assertCompleteSelection(
	label: string,
	available: Array<string>,
	selected: Array<string>,
) {
	const availableSet = new Set(available);
	const selectedSet = new Set(selected);
	const unknown = selected.filter((entry) => !availableSet.has(entry));
	const missing = available.filter((entry) => !selectedSet.has(entry));
	if (unknown.length > 0 || missing.length > 0) {
		const unknownMessage = unknown.length > 0 ? `; unknown: ${unknown.join(", ")}` : "";
		const missingMessage =
			missing.length > 0 ? `; unregistered: ${missing.join(", ")}` : "";
		throw new Error(`${label} selection mismatch${unknownMessage}${missingMessage}`);
	}
}

function npm(
	name: string,
	script: string,
	args: Array<string> = [],
	kind: CommandKind = npmCommandKind(script),
): Command {
	return {
		kind,
		name,
		command: "npm",
		args: ["run", script, ...(args.length > 0 ? ["--", ...args] : [])],
		requirements: requirementsForCommand(kind),
	};
}

function npmCommandKind(script: string): CommandKind {
	if (script === "type-check" || script === "lint:ci") return "quality";
	if (script === "test:unit" || script === "test:unit:full-only") return "unit";
	if (script === "test:rust") return "rust";
	if (script === "test:wpt") return "standards";
	return "native";
}

function selectionArgs(entries: Array<string>, option: string): Array<string> {
	return entries.flatMap((entry) => [option, entry]);
}

export function testSuiteCatalog({
	policy,
	driverCaseLines,
	test262Baseline,
}: {
	policy: Policy;
	driverCaseLines?: Array<number>;
	test262Baseline?: string;
}) {
	function node(
		name: string,
		script: string,
		args: Array<string> = [],
		kind: CommandKind = script.includes("test262") ? "standards" : "compiler",
	): Command {
		return {
			kind,
			name,
			command: process.execPath,
			args: [
				script,
				...args,
				...(script === "scripts/test262.ts" && test262Baseline !== undefined
					? ["--baseline", test262Baseline]
					: []),
			],
			requirements: requirementsForCommand(kind),
		};
	}

	// Packages keep their tests beside their sources so each can be published on its own;
	// `packages/<name>/tests/native/` holds their native tests.
	const packageTestDirectories = readdirSync(path.join(root, "packages"), {
		withFileTypes: true,
	})
		.filter(
			(entry) =>
				entry.isDirectory() &&
				existsSync(path.join(root, "packages", entry.name, "tests")),
		)
		.map((entry) => `packages/${entry.name}/tests`);

	function isNativeTest(file: string): boolean {
		return (
			file.startsWith("tests/native/") ||
			packageTestDirectories.some((directory) => file.startsWith(`${directory}/native/`))
		);
	}

	function listFilesRecursively(
		directory: string,
		include: (file: string) => boolean,
	): Array<string> {
		return readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap(
			(entry) => {
				const file = path.posix.join(directory, entry.name);
				if (entry.isDirectory()) return listFilesRecursively(file, include);
				return entry.isFile() && include(file) ? [file] : [];
			},
		);
	}

	const fullOnlyUnit = readManifest("tests/test-suite-unit-full-only.txt");
	const unitSmoke = readManifest("tests/test-suite-unit-smoke.txt");
	const nativeSmoke = readManifest("tests/test-suite-native-smoke.txt");
	const nativeCheck = readManifest("tests/test-suite-native-check.txt");
	const nativeSanitizer = readManifest("tests/test-suite-native-sanitizer.txt");
	const test262Smoke = readManifest("tests/test-suite-test262-smoke.txt");
	const test262Check = readManifest("tests/test-suite-test262-check.txt");
	const test262Gc = readManifest("tests/test-suite-test262-gc.txt");
	const test262GcSloppy = readManifest("tests/test-suite-test262-gc-sloppy.txt");
	const wptSmoke = readManifest("tests/test-suite-wpt-smoke.txt");
	const wptCheck = readManifest("tests/test-suite-wpt-check.txt");
	assertDisjoint("native smoke/check", nativeSmoke, nativeCheck);
	assertDisjoint("Test262 smoke/check", test262Smoke, test262Check);
	assertDisjoint("Test262 GC strict/sloppy", test262Gc, test262GcSloppy);
	assertDisjoint("WPT smoke/check", wptSmoke, wptCheck);

	const curatedWpt = JSON.parse(
		readFileSync(path.join(root, "tests/wpt/curated.json"), "utf8"),
	) as { tests: Array<{ path: string }> };
	const curatedWptPaths = curatedWpt.tests.map((entry) => entry.path);
	assertCompleteSelection("WPT smoke/check", curatedWptPaths, [...wptSmoke, ...wptCheck]);

	const allUnit = ["tests", ...packageTestDirectories]
		.flatMap((directory) =>
			listFilesRecursively(
				directory,
				(file) =>
					file.endsWith(".test.ts") &&
					!file.startsWith("tests/fixtures/") &&
					!isNativeTest(file),
			),
		)
		.sort();
	for (const entry of fullOnlyUnit) {
		if (!allUnit.includes(entry))
			throw new Error(`unknown full-only unit test: ${entry}`);
	}
	const fullOnlyUnitSet = new Set(fullOnlyUnit);
	// Patterns rather than paths, so a full-only test added beside the others joins the
	// lane without a second registration.
	const driverPatterns = readManifest("tests/test-suite-unit-driver.txt");
	for (const pattern of driverPatterns) {
		if (!fullOnlyUnit.some((entry) => path.matchesGlob(entry, pattern)))
			throw new Error(`driver pattern matches no full-only unit test: ${pattern}`);
	}
	const driverUnit = fullOnlyUnit.filter((entry) =>
		driverPatterns.some((pattern) => path.matchesGlob(entry, pattern)),
	);
	const driverUnitSet = new Set(driverUnit);
	const regularUnit = allUnit.filter((entry) => !fullOnlyUnitSet.has(entry));
	assertDisjoint("unit smoke/full-only", unitSmoke, fullOnlyUnit);
	for (const entry of unitSmoke) {
		if (!regularUnit.includes(entry))
			throw new Error(`unknown smoke unit test: ${entry}`);
	}
	const unitSmokeSet = new Set(unitSmoke);
	const unitCheck = regularUnit.filter((entry) => !unitSmokeSet.has(entry));
	assertCompleteSelection("unit smoke/check", regularUnit, [...unitSmoke, ...unitCheck]);
	const allNative = [
		"tests/native",
		...packageTestDirectories.map((directory) => `${directory}/native`),
	]
		.filter((directory) => existsSync(path.join(root, directory)))
		.flatMap((directory) =>
			listFilesRecursively(directory, (file) => file.endsWith(".test.ts")),
		)
		.sort();
	const leakNative = "tests/native/leak.test.ts";
	const reservedNative = new Set([...nativeSmoke, ...nativeCheck, leakNative]);
	for (const entry of reservedNative) {
		if (!allNative.includes(entry)) throw new Error(`unknown native selection: ${entry}`);
	}
	const nativeFull = allNative.filter((entry) => !reservedNative.has(entry));
	const runnableNative = allNative.filter((entry) => entry !== leakNative);
	for (const entry of nativeSanitizer) {
		if (!runnableNative.includes(entry)) {
			throw new Error(`unknown sanitizer native test: ${entry}`);
		}
	}
	const nativeSanitizerSet = new Set(nativeSanitizer);
	const nativeNormal = runnableNative.filter((entry) => !nativeSanitizerSet.has(entry));
	assertCompleteSelection("native normal/sanitizer dimensions", runnableNative, [
		...nativeNormal,
		...nativeSanitizer,
	]);
	const runnerPolicy = ["--policy", policy];
	const vitestPolicy = policy === "bail" ? ["--bail=1"] : [];

	function nativeDimensionCommands(
		label: string,
		entries: Array<string>,
	): Array<Command> {
		const normal = entries.filter((entry) => !nativeSanitizerSet.has(entry));
		const sanitizer = entries.filter((entry) => nativeSanitizerSet.has(entry));
		return [
			...(normal.length === 0
				? []
				: [npm(`${label}: native normal`, "test:native", [...vitestPolicy, ...normal])]),
			...(sanitizer.length === 0
				? []
				: [
						npm(`${label}: native sanitizer-primary`, "test:sanitize", [
							...vitestPolicy,
							...sanitizer,
						]),
					]),
		];
	}

	const allSmokeCommands: Array<Command> = [
		npm("smoke: TypeScript", "type-check"),
		npm("smoke: fast unit suite", "test:unit", [
			"--run",
			...vitestPolicy,
			"--sequence.seed=1",
			...unitSmoke,
		]),
		...nativeDimensionCommands("smoke", nativeSmoke).map((command) => ({
			...command,
			env: { ...command.env, MAL_NATIVE_PREWARM: "0" },
		})),
		node("smoke: Test262 cross-section", "scripts/test262.ts", [
			"--canonical",
			"--backend",
			"compiled",
			"--mode",
			"normal",
			"--manifest",
			"tests/test-suite-test262-smoke.txt",
			"--check",
			...runnerPolicy,
		]),
		npm("smoke: WPT cross-section", "test:wpt", [
			"--canonical",
			...selectionArgs(wptSmoke, "--test"),
			"--mode",
			"normal",
			"--backend",
			"interpreted",
			...runnerPolicy,
		]),
	];

	const qualityCommands: Array<Command> = [npm("check: lint and format", "lint:ci")];

	const checkMatrixCommands: Array<Command> = [
		npm("check: unit complement", "test:unit", [
			"--run",
			...vitestPolicy,
			"--sequence.seed=1",
			...unitCheck,
		]),
		...nativeDimensionCommands("check", nativeCheck),
		node("check: Test262 regression complement", "scripts/test262.ts", [
			"--canonical",
			"--backend",
			"compiled",
			"--mode",
			"normal",
			"--manifest",
			"tests/test-suite-test262-check.txt",
			"--check",
			...runnerPolicy,
		]),
		npm("check: WPT complement", "test:wpt", [
			"--canonical",
			...selectionArgs(wptCheck, "--test"),
			"--mode",
			"normal",
			"--backend",
			"interpreted",
			...runnerPolicy,
		]),
	];

	const selfHostedScript = "scripts/selfhost-cli-check.ts";
	assertCompleteSelection(
		"self-hosted checks",
		listFilesRecursively("scripts", (file) => /\/selfhost-.*-check\.ts$/.test(file)),
		[selfHostedScript],
	);

	const fullOnlyUnitCommand: Command = {
		...npm("full: full-only unit suite", "test:unit:full-only", [
			"--run",
			...vitestPolicy,
			"--sequence.seed=1",
			...fullOnlyUnit.filter((entry) => !driverUnitSet.has(entry)),
		]),
		lane: "slow-units",
	};
	// Driver tests build executables against a prepared runtime pack, so they run as a
	// lane of their own on each host a pack targets.
	if (driverCaseLines !== undefined && !driverUnitSet.has(DRIVER_ALLOCATION_TEST)) {
		throw new Error(
			`driver case selection requires ${DRIVER_ALLOCATION_TEST} in the driver lane`,
		);
	}
	const driverCommand: Command = {
		...npm("full: driver acceptance", "test:unit:full-only", [
			"--run",
			...vitestPolicy,
			"--sequence.seed=1",
			...(driverCaseLines === undefined
				? driverUnit
				: [
						`--config=${DRIVER_VITEST_CONFIG}`,
						...driverUnit.filter((file) => file !== DRIVER_ALLOCATION_TEST),
						...driverCaseLines.map((line) => `${DRIVER_ALLOCATION_TEST}:${line}`),
					]),
		]),
		lane: "driver",
	};

	const test262FullMatrix: Array<Command> = [
		node("full: Test262 compiled normal corpus", "scripts/test262.ts", [
			"--canonical",
			"--backend",
			"compiled",
			"--mode",
			"normal",
			"--check",
			...runnerPolicy,
		]),
		node("full: Test262 GC high-risk spine", "scripts/test262.ts", [
			"--canonical",
			"--backend",
			"compiled",
			"--mode",
			"gc-stress",
			"--manifest",
			"tests/test-suite-test262-gc.txt",
			"--variant",
			"strict",
			"--check",
			...runnerPolicy,
		]),
		node("full: Test262 GC sloppy-risk spine", "scripts/test262.ts", [
			"--canonical",
			"--backend",
			"compiled",
			"--mode",
			"gc-stress",
			"--manifest",
			"tests/test-suite-test262-gc-sloppy.txt",
			"--variant",
			"sloppy",
			"--check",
			...runnerPolicy,
		]),
	];

	const remainingNativeCommands = nativeDimensionCommands("full: remaining", nativeFull);
	const leakCommands =
		process.platform === "darwin"
			? [npm("full: leak audit", "test:leak", vitestPolicy)]
			: [];

	const fullCommands: Array<Command> = [
		node("full: self-hosted CLI", selfHostedScript),
		...checkMatrixCommands,
		fullOnlyUnitCommand,
		driverCommand,
		npm("full: Rust runtime unit suite", "test:rust"),
		...leakCommands,
		...remainingNativeCommands,
		npm("full: WPT compiled normal", "test:wpt", [
			"--canonical",
			"--mode",
			"normal",
			"--backend",
			"compiled",
			...runnerPolicy,
		]),
		npm("full: WPT focused GC verification", "test:wpt", [
			"--canonical",
			...selectionArgs(wptSmoke, "--test"),
			"--mode",
			"gc-stress",
			"--backend",
			"interpreted",
			...runnerPolicy,
		]),
		...test262FullMatrix,
	];

	return {
		allSmokeCommands,
		check: [...qualityCommands, ...checkMatrixCommands],
		full: [...qualityCommands, ...fullCommands],
		remainder: [...remainingNativeCommands, ...leakCommands],
		fullOnlyUnitCommand,
		driverUnitSet,
		driverCommand,
	};
}

export function commandLane(command: Command): Lane {
	if (command.lane !== undefined) return command.lane;
	if (command.kind === "unit") return "quality";
	if (command.args.includes("test:sanitize")) return "sanitizer";
	return command.kind;
}

export function testFiles(command: Command): Array<string> {
	return command.args.filter((argument) => argument.endsWith(".test.ts"));
}

export function describeTestStage(command: Command) {
	const lane = commandLane(command);
	return {
		lane,
		name: command.name,
		files: testFiles(command),
		packs: testStagePacks(
			command.args[command.command === "npm" ? 1 : 0]!,
			lane === "driver",
		),
	};
}

export function selectTestSuiteCommands(
	{
		allSmokeCommands,
		check,
		full,
		remainder,
		fullOnlyUnitCommand,
		driverUnitSet,
	}: ReturnType<typeof testSuiteCatalog>,
	{
		tier,
		lane,
		nativeRemainder,
		excludeQuality,
	}: { tier: Tier; lane?: Lane; nativeRemainder?: boolean; excludeQuality?: boolean },
) {
	const allLaterCommands = tier === "smoke" ? [] : tier === "check" ? check : full;
	const included = (command: Command) =>
		(!excludeQuality || command.kind !== "quality") &&
		(!nativeRemainder || remainder.includes(command)) &&
		(lane === undefined || lane === "remainder" || commandLane(command) === lane);
	const laneSmokeCommands = allSmokeCommands.filter(included);
	const laneLaterCommands = allLaterCommands.filter(included).map((command) => {
		// Extended CI also exercises relocation after preparing a fresh pack in the
		// fixture itself. The driver lane relocates a copy of the prebuilt pack.
		const relocation = "tests/poc/relocatable-pack.test.ts";
		if (
			lane === "slow-units" &&
			command === fullOnlyUnitCommand &&
			driverUnitSet.has(relocation)
		)
			return { ...command, args: [...command.args, relocation] };
		return command;
	});
	const excludedStages = [...allSmokeCommands, ...allLaterCommands]
		.filter((command) => !included(command))
		.map((command) => command.name);
	return {
		allSmokeCommands,
		allLaterCommands,
		laneSmokeCommands,
		laneLaterCommands,
		excludedStages,
	};
}
