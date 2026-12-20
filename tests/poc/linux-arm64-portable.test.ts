import { spawnSync } from "node:child_process";
import { cpSync, realpathSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { prepareLinuxPack } from "../../bench/poc/pack/prepare.ts";
import { prepareRunner } from "../../bench/poc/runner/prepare.ts";
import { PACK_ABI_VERSION } from "../../src/compiler/abi.ts";
import { PACK_MANIFEST_SCHEMA, readPack } from "../../src/driver/pack.ts";
import { canLinkLinuxPack, removeProjects, scratchRoot } from "./support.ts";

const root = path.resolve(import.meta.dirname, "../..");
const cli = path.join(root, "src/driver/cli.ts");
const target = "aarch64-unknown-linux-gnu";
const twoFunction = "bench/poc/fixtures/two-function/main.js";
const fixtures = [
	{ entry: twoFunction, inputs: [["7"], ["1.5"], ["abc"], []] },
	{ entry: "tests/local/portable-exact-array-length.js", inputs: [[]] },
	{ entry: "tests/local/typeof-switch.js", inputs: [[]] },
	{ entry: "tests/local/dispatched-getter-reads.mjs", inputs: [[]] },
	{
		entry: "tests/fixtures/portable/linux-exit.mjs",
		inputs: [[]],
		exitCode: 1,
		error: "uncaught portable fixture",
	},
];

const onArm64Linux = process.platform === "linux" && process.arch === "arm64";
const onArm64Mac = process.platform === "darwin" && process.arch === "arm64";
const dockerArchitecture = onArm64Mac
	? spawnSync("docker", ["info", "--format", "{{.Architecture}}"], {
			encoding: "utf8",
			timeout: 5000,
		}).stdout?.trim()
	: undefined;
const platforms = onArm64Linux
	? [{ label: "host", image: undefined }]
	: ["20.04", "24.04"].map((version) => ({
			label: `Ubuntu ${version}`,
			image: `ubuntu:${version}`,
		}));
const runnable =
	onArm64Linux || dockerArchitecture === "aarch64" || dockerArchitecture === "arm64";

afterAll(removeProjects);

test.each([
	{ target, glibc: "2.34", cpu: "generic", required: "glibc 2.31 and CPU generic" },
	{ target, glibc: "2.31", cpu: "x86-64", required: "glibc 2.31 and CPU generic" },
	{
		target: "x86_64-unknown-linux-gnu",
		glibc: "2.31",
		cpu: "generic",
		required: "glibc 2.31 and CPU x86-64",
	},
])(
	"rejects a $target pack declaring glibc $glibc and CPU $cpu",
	({ target, glibc, cpu, required }) => {
		const manifest = path.join(scratchRoot(), "pack.json");
		writeFileSync(
			manifest,
			JSON.stringify({
				schema: PACK_MANIFEST_SCHEMA,
				abiVersion: PACK_ABI_VERSION,
				target,
				glibc,
				cpu,
				identity: "0".repeat(64),
				linkInputs: [],
				linkArgs: [],
				installers: [],
				files: [],
			}),
		);
		expect(() => readPack(manifest)).toThrow(`${target} requires ${required}`);
	},
);

function run(command: string, args: ReadonlyArray<string>) {
	const result = spawnSync(command, args, { encoding: "utf8", timeout: 30_000 });
	if (result.error !== undefined) throw result.error;
	return result;
}

describe.skipIf(!runnable || !canLinkLinuxPack(target))(
	"ARM64 Linux portable runner",
	() => {
		let scratch: string;
		let packJson: string;
		let runner: string;

		beforeAll(() => {
			scratch = realpathSync(scratchRoot());
			packJson = prepareLinuxPack({ target }).packJson;
			runner = path.join(scratch, "runner");
			cpSync(prepareRunner(packJson).runner, runner);
		}, 20 * 60_000);

		test.each(fixtures)(
			"runs $entry with the same stdout and exit status as Node",
			({ entry, inputs, exitCode = 0, error }) => {
				const source = path.join(root, entry);
				const output = `${path.basename(entry)}.image`;
				const portable = path.join(scratch, output);
				const built = run(process.execPath, [
					cli,
					"build",
					source,
					"-o",
					portable,
					"--product",
					"portable",
					"--store",
					path.join(scratch, "store"),
				]);
				expect(built.status, built.stderr).toBe(0);

				for (const args of inputs) {
					const expected = run(process.execPath, [source, ...args]);
					expect(expected.status, expected.stderr).toBe(exitCode);
					for (const { label, image } of platforms) {
						const actual =
							image === undefined
								? run(runner, [portable, ...args])
								: run("docker", [
										"run",
										"--rm",
										"--pull=never",
										"--network",
										"none",
										"--platform",
										"linux/arm64",
										"--mount",
										`type=bind,source=${scratch},target=/work,readonly`,
										image,
										"/work/runner",
										`/work/${output}`,
										...args,
									]);
						expect(
							{ stdout: actual.stdout, status: actual.status },
							`${label} with ${JSON.stringify(args)}: ${actual.stderr}`,
						).toEqual({ stdout: expected.stdout, status: expected.status });
						if (error !== undefined) expect(actual.stderr).toContain(error);
					}
				}
			},
		);

		test("rejects native emission for the pack's ARM64 Linux target", () => {
			expectNativeRejection(scratch, ["--pack", packJson]);
		});
	},
);

test("rejects an explicit ARM64 Linux native target before requiring a pack", () => {
	expectNativeRejection(scratchRoot(), ["--target", target]);
});

function expectNativeRejection(scratch: string, args: ReadonlyArray<string>): void {
	const result = run(process.execPath, [
		cli,
		"build",
		path.join(root, twoFunction),
		"-o",
		path.join(scratch, "native"),
		"--store",
		path.join(scratch, "store"),
		...args,
	]);
	expect(result.status, result.stderr).toBe(1);
	expect(result.stderr).toContain(
		`native emission for ${target} is not available yet; use --product portable and run the image with the Linux ARM64 runner`,
	);
}
