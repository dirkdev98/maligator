import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
	captureRunManifest,
	parsePower,
	readResult,
	repositoryRoot,
	validateRunManifest,
	withPortablePaths,
} from "../bench/poc/manifest.ts";
import { linkedObjects } from "../bench/poc/selfhost/link-provenance.ts";
import {
	generationIdentity,
	interval,
	ratioSummary,
	treeIdentity,
} from "../bench/poc/selfhost/matrix.ts";
import { maligatorCacheBaseDirectory } from "../src/cache-root.ts";
import { encodeSegment } from "../src/store/store.ts";

const root = mkdtempSync(path.join(tmpdir(), "mal-poc-manifest-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function writeJson(name: string, value: unknown): string {
	const file = path.join(root, name);
	writeFileSync(file, JSON.stringify(value));
	return file;
}

describe("PoC run manifest", () => {
	const packBytes = JSON.stringify({
		abiVersion: 99,
		identity: "fictional-pack",
		minimumOs: "15.0",
		sdk: { version: "15.4", path: "/fictional/sdk" },
		linkInputs: [],
	});
	const pack = path.join(root, "pack.json");
	writeFileSync(pack, packBytes);
	const manifest = captureRunManifest("manifest-test", { size: 3 }, { pack });

	test("a captured manifest pins the pack it links against", () => {
		expect(manifest.toolchain.pack).toEqual({
			path: pack,
			sha256: createHash("sha256").update(packBytes).digest("hex"),
			identity: "fictional-pack",
			abiVersion: 99,
			minimumOs: "15.0",
			sdkVersion: "15.4",
		});
	});

	test("a Linux pack is pinned by its glibc", () => {
		const file = writeJson("linux-pack.json", {
			abiVersion: 99,
			identity: "fictional-linux-pack",
			glibc: "2.31",
			linkInputs: [],
		});
		const captured = captureRunManifest("manifest-test", {}, { pack: file });
		expect(validateRunManifest(captured).toolchain.pack).toMatchObject({
			identity: "fictional-linux-pack",
			glibc: "2.31",
		});
	});

	test("a result file round-trips through validation", () => {
		const file = writeJson("current.json", { manifest, data: { checksum: 42 } });
		expect(readResult(file)).toEqual({ manifest, data: { checksum: 42 } });
	});

	test("a result from an older manifest version is rejected", () => {
		const { schema: _schema, toolchain: _toolchain, power: _power, ...older } = manifest;
		const file = writeJson("older.json", { manifest: older, data: {} });
		expect(() => readResult(file)).toThrow(/manifest\.schema/);
	});

	test("validation reports every invalid field at once", () => {
		const broken = {
			...manifest,
			host: { ...manifest.host, cores: "eleven" },
			power: { context: "mains" },
		};
		expect(() => validateRunManifest(broken)).toThrow(
			/(?=[\s\S]*manifest\.host\.cores)(?=[\s\S]*manifest\.power\.context)/,
		);
	});
});

describe("committed result paths", () => {
	test("local directories are named by role in values and keys", () => {
		const result = withPortablePaths({
			command: [path.join(repositoryRoot, "bench/poc/run.ts")],
			pack: path.join(maligatorCacheBaseDirectory(), "v1/pack.json"),
			[path.join(tmpdir(), "out")]: `linked ${path.join(homedir(), "tool")} into ${root}`,
		});
		expect(result).toEqual({
			command: ["<repo>/bench/poc/run.ts"],
			pack: "<cache>/v1/pack.json",
			"<tmp>/out": `linked ~/tool into <tmp>/${path.basename(root)}`,
		});
	});

	test("a sibling directory that shares a prefix keeps its path", () => {
		const sibling = `${homedir()}-other/data`;
		expect(withPortablePaths(sibling)).toBe(sibling);
	});

	test("a directory whose path ends like a local root keeps its name", () => {
		expect(withPortablePaths(`${repositoryRoot}/.cache/tmp/run`)).toBe(
			"<repo>/.cache/tmp/run",
		);
	});
});

describe("power state", () => {
	test.each([
		{
			name: "AC adapter, charged",
			battery:
				"Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true",
			expected: { context: "ac", batteryPercent: 100, batteryState: "charged" },
		},
		{
			name: "battery",
			battery:
				"Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t64%; discharging; 3:12 remaining present: true",
			expected: { context: "battery", batteryPercent: 64, batteryState: "discharging" },
		},
		{
			name: "weak adapter that still discharges",
			battery:
				"Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t80%; discharging; (no estimate) present: true",
			expected: { context: "battery", batteryPercent: 80, batteryState: "discharging" },
		},
		{ name: "no battery report", battery: "", expected: { context: "unknown" } },
	])("$name", ({ battery, expected }) => {
		expect(parsePower(battery, "")).toEqual(expected);
	});

	test("low power mode is recorded when pmset reports it", () => {
		expect(parsePower("", " lowpowermode         1\n").lowPowerMode).toBe(true);
		expect(parsePower("", " lowpowermode         0\n").lowPowerMode).toBe(false);
	});
});

describe("self-host matrix", () => {
	test("an exported compiler input pins its revision and TypeScript bytes", () => {
		const directory = path.join(root, "compiler-input");
		mkdirSync(path.join(directory, "src"), { recursive: true });
		writeFileSync(path.join(directory, ".maligator-revision"), "fictional-revision\n");
		const file = path.join(directory, "src", "entry.ts");
		writeFileSync(file, "export const example: number = 1;");
		const before = treeIdentity(directory, undefined, true);
		writeFileSync(file, "export const example: number = 2;");
		expect(before).toMatchObject({ revision: "fictional-revision", files: 1 });
		expect(treeIdentity(directory, undefined, true).sha256).not.toBe(before.sha256);
	});

	test("the Node control comparison takes the median of matched ratios", () => {
		const { ratio } = ratioSummary([1, 200, 300], [1, 100, 100]);
		expect(ratio?.median).toBe(2);
	});

	test("a repeatable slowdown below five percent can clear identical-run noise", () => {
		const noise = interval([0.998, 1, 1, 1.001, 1.002]);
		expect(
			ratioSummary([102, 102, 102, 102, 102], [100, 100, 100, 100, 100], [noise]),
		).toMatchObject({ slower: true, outsideNoise: true });
	});

	test("a slowdown inside the identical-run envelope stays within noise", () => {
		const noise = interval([0.98, 1, 1, 1.03, 1.05]);
		expect(
			ratioSummary([102, 102, 102, 102, 102], [100, 100, 100, 100, 100], [noise]),
		).toMatchObject({ slower: true, outsideNoise: false });
	});

	test.runIf(process.platform === "darwin" && process.arch === "arm64")(
		"the plan counts the selected three-arm matrix without starting a driver",
		() => {
			const directory = path.join(root, "plan-input");
			mkdirSync(path.join(directory, "src", "driver"), { recursive: true });
			writeFileSync(path.join(directory, "package.json"), "{}");
			writeFileSync(path.join(directory, "package-lock.json"), "{}");
			writeFileSync(
				path.join(directory, "src", "driver", "cli.ts"),
				"throw new Error('plan executed a build');",
			);
			const planFor = (pairs: number) => {
				const result = spawnSync(
					process.execPath,
					[
						path.join(repositoryRoot, "bench/poc/selfhost/hosts.ts"),
						"--plan=json",
						"--pairs",
						String(pairs),
						"--workloads",
						"compiler",
						"--cases",
						"off",
						"--slots",
						"1",
						"--compiler-input",
						directory,
						"--compiler-input-revision",
						"fictional-input",
						"--node-control",
						directory,
						"--node-control-revision",
						"fictional-control",
					],
					{ encoding: "utf8" },
				);
				expect(result.status, result.stderr).toBe(0);
				return JSON.parse(result.stdout) as { duration: { minSeconds: number } };
			};
			const plan = planFor(1);
			expect(plan).toMatchObject({
				arms: ["node", "native", "control"],
				compilerInput: { mode: "fixed", revision: "fictional-input" },
				nodeControl: { revision: "fictional-control" },
				duration: {
					cells: [{ workload: "compiler", case: "off", slot: 1 }],
				},
			});
			expect(plan.duration.minSeconds).toBeGreaterThan(0);
			expect(planFor(2).duration.minSeconds).toBeGreaterThan(plan.duration.minSeconds);
		},
	);

	const sha256 = "a".repeat(64);
	const denial = { status: 71, stderr: "Operation not permitted" };
	const verdicts = {
		allBuilt: true,
		producersArePreviousOutputs: true,
		executablesIdentical: true,
		recordsIdentical: true,
		callTargetsResolved: true,
		nativeStagesReachNoNodeOrCompiler: true,
		nativeStagesRunOnlyTheLinker: true,
		declaredInputsIdentical: true,
		traceModulesIdentical: true,
		linkedObjectsAttributed: true,
		nativeHelpersSuppliedGeneratedObjects: true,
	};
	const chains = ["one-participant", "native-helpers"].map((name) => ({
		configuration: { name },
		stages: ["A", "B", "C"].map((generation) => ({
			generation,
			status: 0,
			executable: { sha256 },
		})),
		verdicts: verdicts as Record<string, boolean>,
	}));
	function driverGeneration(
		name: string,
		arms: ReadonlyArray<
			Omit<(typeof chains)[number], "stages"> & {
				stages: ReadonlyArray<{
					generation: string;
					status: number;
					executable: { sha256?: string };
				}>;
			}
		> = chains,
		diagnosticsIdentical = true,
	) {
		return writeJson(name, {
			data: {
				source: { sha256 },
				pack: { sha256 },
				controls: { node: denial, nodeThroughPath: denial, clang: denial },
				entries: [
					{
						entry: "driver",
						configurationsAgree: true,
						behaviour: {
							help: { identical: true },
							invalidInput: { rejectedByEveryProducer: true, diagnosticsIdentical },
							application: { everyBuildMatchesNode: true, executablesIdentical: true },
						},
						chains: arms,
					},
				],
			},
		});
	}

	test("complete driver-only generation evidence pins the native C executable", () => {
		const file = driverGeneration("complete-generations.json");
		expect(generationIdentity(file).expected).toBe(sha256);
	});

	test("generation evidence requires an executable digest even when all stages agree", () => {
		const file = driverGeneration(
			"missing-digests.json",
			chains.map((chain) => ({
				...chain,
				stages: chain.stages.map((stage) => ({ ...stage, executable: {} })),
			})),
		);
		expect(() => generationIdentity(file)).toThrow(/lacks a verified driver C/);
	});

	test("a generation digest pin rejects an override that differs from verified C", () => {
		const file = driverGeneration("override-generations.json");
		expect(() => generationIdentity(file, "b".repeat(64))).toThrow(
			/differs from generation C/,
		);
	});

	const partialVerdicts: Array<Record<string, boolean>> = [
		{},
		{ allBuilt: true },
		{ ...verdicts, allBuilt: false },
	];
	test.each(partialVerdicts)(
		"a generation digest pin rejects incomplete or failed verdicts %j",
		(incomplete) => {
			const file = driverGeneration("incomplete-verdicts.json", [
				chains[0]!,
				{ ...chains[1]!, verdicts: incomplete },
			]);
			expect(() => generationIdentity(file)).toThrow(/lacks a verified driver C/);
		},
	);

	test("a generation digest pin requires the one-participant comparison", () => {
		const file = driverGeneration("one-arm.json", [chains[1]!]);
		expect(() => generationIdentity(file)).toThrow(/lacks a verified driver C/);
	});

	test("a generation digest pin rejects differing diagnostics", () => {
		const file = driverGeneration("different-diagnostics.json", chains, false);
		expect(() => generationIdentity(file)).toThrow(/lacks a verified driver C/);
	});

	test("link evidence attributes an archive member to the helper that emitted it", () => {
		const bytes = Buffer.from("fictional object bytes");
		const archive = encodeSegment([bytes]);
		const object = archive.entries[0]!.digest;
		const relative = "segments/fictional/archive";
		const file = path.join(root, relative);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, archive.bytes);
		const trace = {
			families: [
				{
					kind: "native",
					id: "app.ts#main",
					object,
					objectSize: bytes.length,
					worker: 2,
				},
			],
			jobs: [{ type: "emit", job: 17, module: "app.ts", receivedMs: 1, participant: 2 }],
			launches: [{ purpose: "link", status: 0, argv: ["ld", file] }],
		} satisfies Parameters<typeof linkedObjects>[0];
		expect(linkedObjects(trace, root, "/fictional/pack.json").generated).toEqual([
			{
				archive: relative,
				family: "app.ts#main",
				object,
				participant: 2,
				supplier: "helper",
				job: 17,
				objectVerified: true,
			},
		]);
	});
});
