/**
 * Compares `build --link standalone` with the linker control: the loader-facing
 * facts of both executables, the link stage's wall and CPU time, and output and
 * exit status against Node plus startup time. An x86-64 Linux pack runs in Docker
 * containers; an arm64 macOS pack runs on the host, which also verifies both
 * signatures.
 *
 *   nice -n 15 node bench/poc/standalone/compare.ts --pack <pack.json> [--runs 5] \
 *     [--image ubuntu:20.04 --image ubuntu:24.04] [--out <dir>] <entry.js>...
 *
 * Needs the pack's linker for the control and the template: ld.lld on PATH for
 * ELF, Apple ld for Mach-O; Linux also needs Docker. Every entry reads one number
 * from its first argument, like the two-function fixture. Timings are indicative;
 * on a host that is not x86-64 the containers run emulated. A Mach-O executable's
 * first launch is reported apart, since macOS scans a new file before running it.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { readPack } from "../../../src/driver/pack.ts";
import {
	DynamicTag,
	RELA_SIZE,
	SegmentType,
	content,
	cString,
	readDynamic,
	readElfFile,
	readRela,
	relocationName,
} from "../../../src/driver/standalone/elf.ts";
import { LoadCommand, readExecutable } from "../../../src/driver/standalone/macho.ts";
import { prepareStandaloneTemplate } from "../../../src/driver/standalone/template.ts";
import { median, runCommand } from "../controls/command.ts";
import { captureRunManifest, repositoryRoot } from "../manifest.ts";

const usage = `usage: node bench/poc/standalone/compare.ts --pack <pack.json> [options] <entry.js>...

  --runs <n>         builds per link mode, for the link-stage times (default 5)
  --image <image>    Docker image to run x86-64 Linux executables in; repeatable
                     (default ubuntu:20.04 and ubuntu:24.04)
  --startup <n>      runs per startup measurement (default 20)
  --out <dir>        report directory (default .cache/standalone/compare)`;

const MODES = ["linker", "standalone"] as const;
type Mode = (typeof MODES)[number];
const INPUTS: ReadonlyArray<ReadonlyArray<string>> = [
	["7"],
	["0"],
	["-1"],
	["-0"],
	["1.5"],
	["2147483647"],
	["abc"],
	[],
];
const CLI = path.join(repositoryRoot, "src/driver/cli.ts");

interface ContainerRun {
	readonly matchesNode: boolean;
	readonly mismatches: ReadonlyArray<unknown>;
	readonly startupMs: number;
}

interface Trace {
	readonly stages: ReadonlyArray<{
		name: string;
		startMs: number;
		endMs: number;
		cpuUs: number;
	}>;
	readonly launches?: ReadonlyArray<{ purpose: string; argv: Array<string> }>;
	readonly details: { readonly installers: ReadonlyArray<string> };
}

/** What the loader sees of an executable. */
function elfFacts(file: string) {
	const bytes = readFileSync(file);
	const elf = readElfFile(bytes);
	const dynamicSegment = elf.segments.find(
		(segment) => segment.type === SegmentType.dynamic,
	)!;
	const dynamic = readDynamic(
		bytes.subarray(dynamicSegment.offset, dynamicSegment.offset + dynamicSegment.filesz),
	);
	const tag = (wanted: number) => dynamic.find((entry) => entry.tag === wanted)?.value;
	const sectionAt = (address: number | undefined) =>
		address === undefined
			? undefined
			: elf.sections.find((section) => section.addr === address);
	const DT_NEEDED = 1;
	const DT_STRTAB = 5;
	const DT_FLAGS = 30;
	const DT_FLAGS_1 = 0x6ffffffb;
	const strings = sectionAt(tag(DT_STRTAB))!;
	const relocations: Record<string, number> = {};
	for (const table of [
		sectionAt(tag(DynamicTag.rela)),
		sectionAt(tag(DynamicTag.jmpRel)),
	])
		if (table !== undefined)
			for (const entry of readRela(content(bytes, table)))
				relocations[relocationName(entry.type)] =
					(relocations[relocationName(entry.type)] ?? 0) + 1;
	const interp = elf.segments.find((segment) => segment.type === SegmentType.interp);
	const permissions = (flags: number) =>
		`${flags & 4 ? "R" : "-"}${flags & 2 ? "W" : "-"}${flags & 1 ? "X" : "-"}`;
	return {
		size: bytes.length,
		interpreter: interp === undefined ? undefined : cString(bytes, interp.offset),
		needed: dynamic
			.filter((entry) => entry.tag === DT_NEEDED)
			.map((entry) => cString(bytes, strings.offset + entry.value)),
		flags: tag(DT_FLAGS),
		flags1: tag(DT_FLAGS_1),
		textRelocations: tag(DynamicTag.textRel) !== undefined,
		loads: elf.segments
			.filter((segment) => segment.type === SegmentType.load)
			.map((segment) => ({
				permissions: permissions(segment.flags),
				filesz: segment.filesz,
				memsz: segment.memsz,
			})),
		segmentTypes: elf.segments.map((segment) => segment.type),
		relocations,
		relocationBytes:
			Object.values(relocations).reduce((sum, count) => sum + count, 0) * RELA_SIZE,
	};
}

const COMMAND_NAMES = new Map<number, string>(
	Object.entries(LoadCommand).map(([name, kind]) => [kind, name]),
);

/** What dyld sees of an executable, and whether its signature verifies. */
function machOFacts(file: string) {
	const bytes = readFileSync(file);
	const executable = readExecutable(bytes);
	if (typeof executable === "string") throw new Error(`${file} ${executable}`);
	const tool = (option: string) =>
		execFileSync("dyld_info", [option, file], { encoding: "utf8", maxBuffer: 1 << 28 })
			.split("\n")
			.slice(1)
			.map((line) => line.trim())
			.filter((line) => line !== "");
	const fixups: Record<string, number> = {};
	for (const line of tool("-fixups")) {
		const [segment, , , kind] = line.split(/\s+/);
		if (kind === "rebase" || kind === "bind")
			fixups[`${segment} ${kind}`] = (fixups[`${segment} ${kind}`] ?? 0) + 1;
	}
	const commands: Record<string, number> = {};
	for (const { kind } of executable.commands) {
		const name = COMMAND_NAMES.get(kind) ?? `0x${kind.toString(16)}`;
		commands[name] = (commands[name] ?? 0) + 1;
	}
	const permissions = (protection: number) =>
		`${protection & 1 ? "r" : "-"}${protection & 2 ? "w" : "-"}${protection & 4 ? "x" : "-"}`;
	const verified = spawnSync("codesign", ["--verify", "--strict", file], {
		encoding: "utf8",
	});
	return {
		size: bytes.length,
		signatureVerifies: verified.status === 0,
		commands,
		segments: executable.segments.map((segment) => ({
			name: segment.name,
			permissions: permissions(segment.initialProtection),
			vmSize: segment.vmSize,
			fileSize: segment.fileSize,
		})),
		dependents: tool("-dependents"),
		imports: tool("-imports")
			.map((line) => line.replace(/^0x[0-9A-Fa-f]+\s+/, ""))
			.sort(),
		fixups,
		exports: tool("-exports").length,
	};
}

interface Outcome {
	readonly stdout: string;
	readonly stderr: string;
	readonly status: number | null;
}

function outcome(command: string, args: ReadonlyArray<string>): Outcome {
	const ran = spawnSync(command, args, { encoding: "utf8" });
	return {
		stdout: ran.stdout.replace(/\n+$/, ""),
		stderr: ran.stderr,
		status: ran.status,
	};
}

/**
 * Output and status for every input on the host, then the first launch and the
 * median of `startupRuns` more launches of each executable, interleaved.
 */
function runOnHost(executables: Readonly<Record<Mode, string>>, startupRuns: number) {
	const launch = (file: string) => {
		const started = performance.now();
		const ran = spawnSync(file, ["7"], { stdio: "ignore" });
		if (ran.status !== 0) throw new Error(`${file} 7 exited with ${ran.status}`);
		return performance.now() - started;
	};
	const firstLaunchMs = Object.fromEntries(
		MODES.map((mode) => [mode, launch(executables[mode])]),
	) as Record<Mode, number>;
	const launches: Record<Mode, Array<number>> = { linker: [], standalone: [] };
	for (let run = 0; run < startupRuns; run++)
		for (const mode of MODES) launches[mode].push(launch(executables[mode]));
	return Object.fromEntries(
		MODES.map((mode) => [
			mode,
			{
				results: INPUTS.map((args) => outcome(executables[mode], args)),
				firstLaunchMs: firstLaunchMs[mode],
				startupMs: median(launches[mode]),
			},
		]),
	) as Record<
		Mode,
		{
			results: Array<Outcome>;
			firstLaunchMs: number;
			startupMs: number;
		}
	>;
}

/** User plus system CPU of `argv` and its children, from the shell's `times`. */
function childCpuMs(argv: ReadonlyArray<string>): { wallMs: number; cpuMs: number } {
	const ran = runCommand(
		"relink",
		["/bin/sh", "-c", '"$@" >/dev/null && times', "sh", ...argv],
		{
			nice: true,
		},
	);
	if (ran.status !== 0) throw new Error(`relinking failed:\n${ran.stderr}`);
	const children = ran.stdout.trim().split("\n").at(-1)!;
	const seconds = [...children.matchAll(/(\d+)m([\d.]+)s/g)].map(
		([, minutes, rest]) => Number(minutes) * 60 + Number(rest),
	);
	return { wallMs: ran.wallMs, cpuMs: (seconds[0]! + seconds[1]!) * 1000 };
}

/** Output and status for every input, and the mean wall time of a run, in a container. */
function runInContainer(
	image: string,
	directory: string,
	executable: string,
	startupRuns: number,
) {
	const lines = INPUTS.map(
		(args, index) =>
			`out=$("$1" ${args.join(" ")} 2>/dev/null); echo "@@ ${index} $?"; printf '%s\\n' "$out"`,
	);
	const script = [
		...lines,
		"start=$(date +%s%N); i=0",
		`while [ $i -lt ${startupRuns} ]; do "$1" 7 >/dev/null 2>&1; i=$((i + 1)); done`,
		`echo "@@ startup $(( ($(date +%s%N) - start) / ${startupRuns} ))"`,
	].join("\n");
	writeFileSync(path.join(directory, "run.sh"), `${script}\n`);
	const ran = spawnSync(
		"docker",
		[
			"run",
			"--rm",
			"--platform",
			"linux/amd64",
			"-v",
			`${directory}:/w:ro`,
			image,
			"sh",
			"/w/run.sh",
			`/w/${executable}`,
		],
		{ encoding: "utf8" },
	);
	if (ran.status !== 0) throw new Error(`docker run ${image} failed:\n${ran.stderr}`);
	const results: Array<{ stdout: string; status: number }> = [];
	let startupMs = Number.NaN;
	for (const block of ran.stdout.split(/^@@ /m).slice(1)) {
		const [head = "", ...body] = block.split("\n");
		const [key, value] = head.split(" ");
		if (key === "startup") startupMs = Number(value) / 1e6;
		else
			results[Number(key)] = {
				stdout: body.join("\n").replace(/\n+$/, ""),
				status: Number(value),
			};
	}
	return { results, startupMs };
}

function main(): number {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			pack: { type: "string" },
			runs: { type: "string", default: "5" },
			image: { type: "string", multiple: true },
			startup: { type: "string", default: "20" },
			out: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	const runs = Number(values.runs);
	const startupRuns = Number(values.startup);
	if (
		values.help ||
		values.pack === undefined ||
		positionals.length === 0 ||
		!(runs >= 1) ||
		!(startupRuns >= 1)
	) {
		process.stdout.write(`${usage}\n`);
		return values.help ? 0 : 2;
	}
	const packJson = path.resolve(values.pack);
	const pack = readPack(packJson);
	const darwin = pack.target === "aarch64-apple-darwin";
	const images = darwin ? [] : (values.image ?? ["ubuntu:20.04", "ubuntu:24.04"]);
	const outDirectory = path.resolve(
		values.out ?? path.join(repositoryRoot, ".cache/standalone/compare"),
	);
	const scratch = mkdtempSync(path.join(os.tmpdir(), "mal-standalone-compare-"));
	const fixtures = [];
	try {
		for (const [index, entry] of positionals.entries()) {
			const directory = path.join(scratch, String(index));
			mkdirSync(directory);
			const store = path.join(directory, "store");
			const link: Record<Mode, { wallMs: Array<number>; cpuMs: Array<number> }> = {
				linker: { wallMs: [], cpuMs: [] },
				standalone: { wallMs: [], cpuMs: [] },
			};
			let template: ReturnType<typeof prepareStandaloneTemplate> | undefined;
			// Interleaved, so drift on a shared machine affects both modes alike. The first
			// build emits the records both modes then link from, and names the installers
			// the template has to link.
			for (let run = 0; run < runs; run++)
				for (const mode of MODES) {
					const output = path.join(directory, `${mode}-${run}`);
					const built = runCommand(
						`build ${mode}`,
						[
							process.execPath,
							CLI,
							"build",
							path.resolve(entry),
							"-o",
							output,
							"--pack",
							packJson,
						].concat(["--store", store, "--link", mode, "--trace", `${output}.json`]),
						{ nice: true },
					);
					if (built.status !== 0)
						throw new Error(`${entry}: the ${mode} build failed:\n${built.stderr}`);
					const trace = JSON.parse(readFileSync(`${output}.json`, "utf8")) as Trace;
					template ??= prepareStandaloneTemplate(pack, {
						installers: trace.details.installers,
					});
					const stage = trace.stages.find((candidate) => candidate.name === "link")!;
					link[mode].wallMs.push(stage.endMs - stage.startMs);
					let cpuMs = stage.cpuUs / 1000;
					if (mode === "linker") {
						// The trace counts the coordinator's CPU; the linker's own comes from a rerun.
						const argv = trace.launches!.find(
							(launch) => launch.purpose === "link",
						)!.argv;
						argv[argv.indexOf("-o") + 1] = path.join(directory, "relink");
						cpuMs += childCpuMs(argv).cpuMs;
					}
					link[mode].cpuMs.push(cpuMs);
				}
			const expected = INPUTS.map((args) => outcome(process.execPath, [entry, ...args]));
			// Containers drop stderr; the host compares it too.
			const mismatchesOf = (
				results: ReadonlyArray<{
					stdout: string;
					stderr?: string;
					status: number | null;
				}>,
				reference: ReadonlyArray<Outcome> = expected,
			) =>
				results.flatMap((result, input) =>
					result.stdout === reference[input]!.stdout &&
					result.status === reference[input]!.status &&
					(result.stderr === undefined || result.stderr === reference[input]!.stderr)
						? []
						: [{ input: INPUTS[input], expected: reference[input], got: result }],
				);
			const hostRuns = darwin
				? runOnHost(
						{
							linker: path.join(directory, "linker-0"),
							standalone: path.join(directory, "standalone-0"),
						},
						startupRuns,
					)
				: undefined;
			const host = MODES.flatMap((mode) => {
				const run = hostRuns?.[mode];
				if (run === undefined) return [];
				const mismatches = mismatchesOf(run.results);
				return [
					{
						mode,
						matchesNode: mismatches.length === 0,
						mismatches,
						matchesControl:
							mismatchesOf(run.results, hostRuns!.linker.results).length === 0,
						firstLaunchMs: run.firstLaunchMs,
						startupMs: run.startupMs,
					},
				];
			});
			const containers = images.map((image) => {
				const modes = Object.fromEntries(
					MODES.map((mode): [Mode, ContainerRun] => {
						const { results, startupMs } = runInContainer(
							image,
							directory,
							`${mode}-0`,
							startupRuns,
						);
						const mismatches = mismatchesOf(results);
						return [
							mode,
							{ matchesNode: mismatches.length === 0, mismatches, startupMs },
						];
					}),
				) as Record<Mode, ContainerRun>;
				return { image, modes };
			});
			fixtures.push({
				entry: path.relative(repositoryRoot, path.resolve(entry)),
				template: {
					id: template!.record.id,
					linker: template!.record.linker,
					...(template!.record.format === "elf"
						? { capacities: template!.record.capacities }
						: {}),
					installers: Object.keys(template!.record.installers),
				},
				facts: Object.fromEntries(
					MODES.map((mode) => {
						const file = path.join(directory, `${mode}-0`);
						return [mode, darwin ? machOFacts(file) : elfFacts(file)];
					}),
				),
				link: Object.fromEntries(
					MODES.map((mode) => [
						mode,
						{
							...link[mode],
							medianWallMs: median(link[mode].wallMs),
							medianCpuMs: median(link[mode].cpuMs),
						},
					]),
				),
				containers,
				host,
			});
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}

	const manifest = captureRunManifest("standalone-compare", {
		runs,
		startupRuns,
		images,
		pack: { path: packJson, identity: pack.identity, target: pack.target },
	});
	mkdirSync(outDirectory, { recursive: true });
	const stamp = manifest.startedAt.replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
	const report = path.join(outDirectory, `${stamp}.json`);
	writeFileSync(
		report,
		`${JSON.stringify({ manifest, data: { fixtures } }, null, "\t")}\n`,
	);
	for (const fixture of fixtures) {
		process.stdout.write(`${fixture.entry}\n`);
		for (const mode of MODES) {
			const facts = fixture.facts[mode]!;
			const timing = fixture.link[mode]!;
			const shape =
				"loads" in facts
					? `${facts.loads.length} loads, ${facts.relocationBytes / RELA_SIZE} dynamic relocations`
					: `${facts.segments.length} segments, ${facts.imports.length} imports, ${Object.values(facts.fixups).reduce((sum, count) => sum + count, 0)} fixups, ${facts.exports} exports, signature ${facts.signatureVerifies ? "verifies" : "FAILS"}`;
			process.stdout.write(
				`  ${mode}: ${facts.size} bytes, ${shape}, link ${timing.medianWallMs.toFixed(1)} ms wall / ${timing.medianCpuMs.toFixed(1)} ms CPU\n`,
			);
		}
		for (const run of fixture.host)
			process.stdout.write(
				`  host ${run.mode}: ${run.matchesNode ? "matches Node" : "DIFFERS from Node"}${run.matchesControl ? "" : ", DIFFERS from the control"}, first launch ${run.firstLaunchMs.toFixed(2)} ms, startup ${run.startupMs.toFixed(2)} ms\n`,
			);
		for (const container of fixture.containers)
			for (const mode of MODES) {
				const result = container.modes[mode];
				process.stdout.write(
					`  ${container.image} ${mode}: ${result.matchesNode ? "matches Node" : "DIFFERS from Node"}, startup ${result.startupMs.toFixed(2)} ms\n`,
				);
			}
	}
	process.stdout.write(`report: ${path.relative(repositoryRoot, report)}\n`);
	const failed = fixtures.some(
		(fixture) =>
			fixture.containers.some((container) =>
				MODES.some((mode) => !container.modes[mode].matchesNode),
			) ||
			fixture.host.some((run) => !run.matchesNode || !run.matchesControl) ||
			Object.values(fixture.facts).some(
				(facts) => "signatureVerifies" in facts && !facts.signatureVerifies,
			),
	);
	return failed ? 1 : 0;
}

process.exitCode = main();
