import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { maligatorBuildDirectory } from "../../src/cache-root.ts";
import { PACK_ABI_VERSION } from "../../src/compiler/abi.ts";
import { PACK_MANIFEST_SCHEMA, readPack } from "../../src/driver/pack.ts";
import { Arm64Rela, relocateArm64 } from "../../src/driver/standalone/arm64-elf.ts";
import {
	ElfType,
	EM_AARCH64,
	EM_X86_64,
	SegmentType,
	readElfFile,
} from "../../src/driver/standalone/elf.ts";
import {
	fixedImports,
	prepareStandaloneTemplate,
	standaloneTemplateRoot,
} from "../../src/driver/standalone/template.ts";
import type { ToolLaunch } from "../../src/driver/trace.ts";
import { prepareLinuxPack } from "../../src/runtime-pack/prepare.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import { ProgramHarness, preparedPack } from "../compiler/program.ts";
import { canLinkLinuxPack, removeProjects, scratchRoot } from "./support.ts";

const root = path.resolve(import.meta.dirname, "../..");
const cli = path.join(root, "src/driver/cli.ts");
const target = "aarch64-unknown-linux-gnu";
const twoFunction = "bench/poc/fixtures/two-function/main.js";
const builtins = "tests/fixtures/native/linux-arm64-builtins.mjs";
const bitwise = "tests/fixtures/native/arm64-to-int32.mjs";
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

function run(
	command: string,
	args: ReadonlyArray<string>,
	env = process.env,
	cwd?: string,
) {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		timeout: 30_000,
		env,
		cwd,
	});
	if (result.error !== undefined) throw result.error;
	return result;
}

describe.skipIf(!runnable || !canLinkLinuxPack(target))(
	"ARM64 Linux portable runner",
	() => {
		let scratch: string;
		let packJson: string;
		let runners: ReturnType<typeof prepareRunner>;

		beforeAll(() => {
			scratch = realpathSync(scratchRoot());
			packJson = prepareLinuxPack({ target }).packJson;
			runners = prepareRunner(packJson);
			for (const executable of new Set([runners.runner, runners.fullRunner]))
				cpSync(executable, path.join(scratch, path.basename(executable)));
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
				const runner = path.basename(runnerForImage(runners, readFileSync(portable)));

				for (const args of inputs) {
					const expected = run(process.execPath, [source, ...args]);
					expect(expected.status, expected.stderr).toBe(exitCode);
					for (const { label, image } of platforms) {
						const actual = runIn(
							scratch,
							image,
							runner,
							[`/work/${output}`, ...args],
							[portable, ...args],
						);
						expect(
							{ stdout: actual.stdout, status: actual.status },
							`${label} with ${JSON.stringify(args)}: ${actual.stderr}`,
						).toEqual({ stdout: expected.stdout, status: expected.status });
						if (error !== undefined) expect(actual.stderr).toContain(error);
					}
				}
			},
		);
	},
);

function runIn(
	scratch: string,
	image: string | undefined,
	output: string,
	containerArgs: ReadonlyArray<string>,
	hostArgs = containerArgs,
) {
	return image === undefined
		? run(path.join(scratch, output), hostArgs)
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
				`/work/${output}`,
				...containerArgs,
			]);
}

interface NativeTrace {
	readonly details: { readonly installers: ReadonlyArray<string> };
	readonly launches: ReadonlyArray<ToolLaunch>;
}

describe.skipIf(!runnable || !canLinkLinuxPack(target))("ARM64 Linux native PIE", () => {
	let scratch: string;
	let packJson: string;
	let environment: NodeJS.ProcessEnv;

	beforeAll(() => {
		scratch = realpathSync(scratchRoot());
		packJson = prepareLinuxPack({ target }).packJson;
		environment = { ...process.env, MALIGATOR_CACHE_DIR: path.join(scratch, "cache") };
	}, 20 * 60_000);

	function build(
		source: string,
		output: string,
		mode: "linker" | "standalone",
		env = environment,
	) {
		return run(
			process.execPath,
			[
				cli,
				"build",
				source,
				"-o",
				output,
				"--pack",
				packJson,
				"--target",
				target,
				"--store",
				path.join(scratch, "store"),
				"--link",
				mode,
				"--trace",
				`${output}.json`,
			],
			env,
		);
	}

	test.each([
		...fixtures,
		{ entry: builtins, inputs: [[]] },
		{ entry: bitwise, inputs: [[]] },
	])("both native writers match Node for $entry", ({ entry, inputs, error }) => {
		const source = path.join(root, entry);
		const control = `${path.basename(entry)}-linked`;
		const direct = `${path.basename(entry)}-direct`;
		const controlPath = path.join(scratch, control);
		const directPath = path.join(scratch, direct);
		const linked = build(source, controlPath, "linker");
		expect(linked.status, linked.stderr).toBe(0);
		const trace = JSON.parse(readFileSync(`${controlPath}.json`, "utf8")) as NativeTrace;
		prepareStandaloneTemplate(readPack(packJson), {
			installers: trace.details.installers,
			root: standaloneTemplateRoot(environment),
		});

		const written = build(source, directPath, "standalone");
		expect(written.status, written.stderr).toBe(0);
		const directTrace = JSON.parse(
			readFileSync(`${directPath}.json`, "utf8"),
		) as NativeTrace;
		expect(directTrace.launches.map(({ purpose }) => purpose)).not.toContain("link");
		for (const executable of [controlPath, directPath]) {
			const bytes = readFileSync(executable);
			const file = readElfFile(bytes);
			const interpreter = file.segments.find(({ type }) => type === SegmentType.interp);
			expect({ type: file.type, machine: file.machine }).toEqual({
				type: ElfType.shared,
				machine: EM_AARCH64,
			});
			expect(
				interpreter &&
					bytes.toString(
						"utf8",
						interpreter.offset,
						interpreter.offset + interpreter.filesz - 1,
					),
			).toBe("/lib/ld-linux-aarch64.so.1");
		}

		for (const args of inputs) {
			const expected = run(process.execPath, [source, ...args]);
			for (const { label, image } of platforms)
				for (const executable of [control, direct]) {
					const actual = runIn(scratch, image, executable, args);
					expect(
						{ status: actual.status, stdout: actual.stdout },
						`${label}: ${executable} ${args.join(" ")}: ${actual.stderr}`,
					).toEqual({ status: expected.status, stdout: expected.stdout });
					if (error !== undefined) expect(actual.stderr).toContain(error);
				}
		}
	});

	test("rejects an import outside the prepared template before publication", () => {
		const source = path.join(root, twoFunction);
		const controlPath = path.join(scratch, "fixed-import-control");
		const linked = build(source, controlPath, "linker");
		expect(linked.status, linked.stderr).toBe(0);
		const trace = JSON.parse(readFileSync(`${controlPath}.json`, "utf8")) as NativeTrace;
		const env = { ...process.env, MALIGATOR_CACHE_DIR: path.join(scratch, "restricted") };
		const omitted = "mal_poc_frames";
		prepareStandaloneTemplate(readPack(packJson), {
			installers: trace.details.installers,
			imports: fixedImports().filter((name) => name !== omitted),
			root: standaloneTemplateRoot(env),
		});
		const output = path.join(scratch, "fixed-import-direct");
		const rejected = build(source, output, "standalone", env);
		expect({ status: rejected.status, published: existsSync(output) }).toEqual({
			status: 1,
			published: false,
		});
		expect(rejected.stderr).toContain(
			`references ${omitted}, which neither the application defines nor the runtime template exports`,
		);
	});
});

const x64Target = "x86_64-unknown-linux-gnu";
const onX64Linux = process.platform === "linux" && process.arch === "x64";

function publicOutput(scratch: string, triple: string) {
	const isHost =
		(onArm64Linux && triple === target) || (onX64Linux && triple === x64Target);
	return path.join(
		maligatorBuildDirectory(scratch),
		"production",
		...(isHost ? [] : [triple]),
		"app",
	);
}

function publicBuild(scratch: string, triple: string, pack?: string) {
	const env = { ...process.env };
	delete env.MALIGATOR_RUNTIME_PACK;
	if (pack !== undefined) env.MALIGATOR_RUNTIME_PACK = pack;
	return run(
		process.execPath,
		[
			path.join(root, "src/index.ts"),
			"build",
			"main.js",
			"--target",
			triple,
			"--name",
			"app",
		],
		env,
		scratch,
	);
}

test.skipIf(!runnable || !canLinkLinuxPack(target))(
	"the public build selects the arm64 Linux pack",
	() => {
		const scratch = realpathSync(scratchRoot());
		cpSync(path.dirname(path.join(root, twoFunction)), scratch, { recursive: true });
		const pack = prepareLinuxPack({ target });
		expect(readPack(pack.packJson).target).toBe(target);
		const built = publicBuild(scratch, target);
		expect(built.status, built.stderr).toBe(0);
		const output = publicOutput(scratch, target);
		expect(readElfFile(readFileSync(output)).machine).toBe(EM_AARCH64);
		const args = ["7"];
		const expected = run(process.execPath, [path.join(scratch, "main.js"), ...args]);
		expect(expected.status, expected.stderr).toBe(0);
		for (const { label, image } of platforms) {
			const actual = runIn(scratch, image, path.relative(scratch, output), args);
			expect(
				{ status: actual.status, stdout: actual.stdout },
				`${label}: ${actual.stderr}`,
			).toEqual({
				status: expected.status,
				stdout: expected.stdout,
			});
		}
	},
);

test.skipIf(!onX64Linux || !canLinkLinuxPack(x64Target))(
	"the public build selects the x86-64 Linux pack on x86-64 Linux",
	() => {
		const scratch = scratchRoot();
		cpSync(path.dirname(path.join(root, twoFunction)), scratch, { recursive: true });
		const pack = prepareLinuxPack({ target: x64Target });
		expect(readPack(pack.packJson).target).toBe(x64Target);
		const built = publicBuild(scratch, x64Target);
		expect(built.status, built.stderr).toBe(0);
		const output = publicOutput(scratch, x64Target);
		expect(readElfFile(readFileSync(output)).machine).toBe(EM_X86_64);
		const actual = run(output, ["7"]);
		expect({ status: actual.status, stdout: actual.stdout }, actual.stderr).toEqual({
			status: 0,
			stdout: "8 14\n",
		});
	},
);

test.skipIf(!canLinkLinuxPack(x64Target))(
	"the public build refuses an x86-64 pack for an arm64 Linux executable",
	() => {
		const scratch = scratchRoot();
		writeFileSync(path.join(scratch, "main.js"), 'console.log("hello");');
		const pack = prepareLinuxPack({ target: x64Target });
		const rejected = publicBuild(scratch, target, pack.packJson);
		expect(rejected.status, rejected.stderr).toBe(1);
		expect(rejected.stderr).toContain(`runtime pack for ${x64Target}, not ${target}`);
		expect(existsSync(publicOutput(scratch, target))).toBe(false);
	},
);

test.skipIf(!onArm64Mac)("baseline arm64 Mach-O bitwise conversion matches Node", () => {
	const pack = preparedPack();
	if (pack.target !== "aarch64-apple-darwin") throw new Error("expected a Darwin pack");
	const harness = new (class extends ProgramHarness {
		override get target() {
			return {
				arch: "arm64",
				minimumOs: pack.minimumOs,
				sdk: pack.sdk.version,
				baseline: true,
			} as const;
		}
	})(pack);
	try {
		const source = path.join(root, bitwise);
		const entry = path.basename(bitwise);
		const { executable } = harness.build(
			new Map([[entry, readFileSync(source, "utf8")]]),
			entry,
		);
		const expected = run(process.execPath, [source]);
		const actual = run(executable, []);
		expect(expected.status, expected.stderr).toBe(0);
		expect({ status: actual.status, stdout: actual.stdout }, actual.stderr).toEqual({
			status: expected.status,
			stdout: expected.stdout,
		});
	} finally {
		harness.dispose();
	}
});

test("CALL26 encodes the signed range endpoints and rejects displacement overflow", () => {
	const pc = 2 ** 28;
	const reach = 2 ** 27;
	const branch = 0x94000000;
	const relocate = (delta: number) =>
		relocateArm64(branch, pc, pc + delta, Arm64Rela.branch26, "call");
	expect(relocate(-reach)).toBe(0x96000000);
	expect(relocate(reach - 4)).toBe(0x95ffffff);
	for (const delta of [-reach - 4, reach])
		expect(() => relocate(delta)).toThrow("R_AARCH64_CALL26 relocation overflow");
});
