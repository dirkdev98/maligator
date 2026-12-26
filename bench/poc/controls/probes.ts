/**
 * Runs the direct Mach-O and ELF probes on every host this machine can reach and records
 * which stages each run executed: object emission, format inspection, link, signing and
 * execution. Linux runs in OrbStack containers; linux/amd64 executes through Rosetta, so
 * it is x86-64 execution under translation rather than on x86-64 hardware.
 *
 *   node bench/poc/controls/probes.ts [--repeat=N] [--targets=darwin,linux-amd64,linux-arm64]
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import { captureRunManifest, writeResult } from "../manifest.ts";
import {
	integerFlag,
	runCommand,
	scratchRoot,
	selectionFlag,
	type CommandRecord,
} from "./command.ts";
import { elfStages, independentInspectionStage, machOStages } from "./probe-outcomes.ts";

const probeDirectory = path.join(import.meta.dirname, "probes");
const machO = "maligator-arm64.mjs";
const elf = "maligator-direct-elf.mjs";
const image = "node:26-slim";
const targets = selectionFlag("targets", [
	"darwin",
	"linux-amd64",
	"linux-arm64",
] as const);
const repeat = integerFlag("repeat", 1);

// Times the probe inside the container so the result separates probe work from container start.
const timedProbe = [
	"--input-type=module",
	"-e",
	"import { spawnSync } from 'node:child_process';" +
		"const started = performance.now();" +
		"const run = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit' });" +
		"process.stderr.write('probe-wall-ms=' + (performance.now() - started) + '\\n');" +
		"process.exit(run.status ?? 1);",
];

function docker(
	platform: string,
	probe: string,
	emptyPath: boolean,
): ReadonlyArray<string> {
	return [
		"docker",
		"run",
		"--rm",
		"--pull=never",
		"--platform",
		platform,
		"-v",
		`${probeDirectory}:/probes:ro`,
		...(emptyPath ? ["-e", "PATH="] : []),
		// The image's shell entrypoint needs PATH, so start Node directly.
		"--entrypoint",
		"/usr/local/bin/node",
		image,
		...timedProbe,
		`/probes/${probe}`,
	];
}

function innerWallMs(record: CommandRecord): number | undefined {
	const match = /probe-wall-ms=([\d.]+)/.exec(record.stderr);
	return match ? Number(match[1]) : undefined;
}

// Decodes the kept objects with Apple's LLVM disassembler, which shares no code with the probe.
function inspectKept(directory: string) {
	const objects = readdirSync(directory)
		.filter((name) => name.endsWith(".o"))
		.sort();
	const disassembly = runCommand(
		"llvm-objdump",
		[
			"/usr/bin/xcrun",
			"llvm-objdump",
			"--macho",
			"-d",
			"-r",
			"--no-show-raw-insn",
			...objects,
		],
		{ cwd: directory },
	);
	const instructions = disassembly.stdout
		.split("\n")
		.filter((line) => /^\s+[0-9a-f]+:\t/.test(line));
	const relocations = disassembly.stdout
		.split("\n")
		.map((line) => /^([0-9a-f]{8}) True\s+long\s+True\s+BR26\s+False\s+(\S+)$/.exec(line))
		.filter((match) => match !== null)
		.map((match) => ({ offset: Number.parseInt(match[1]!, 16), target: match[2]! }));
	const signatures = readdirSync(directory)
		.filter((name) => name.startsWith("app-"))
		.sort()
		.map((name) => {
			const record = runCommand(`codesign ${name}`, ["/usr/bin/codesign", "-dv", name], {
				cwd: directory,
			});
			return {
				executable: name,
				status: record.status,
				signature: /^Signature=(.*)$/m.exec(record.stderr)?.[1],
				codeDirectory: /^CodeDirectory (.*)$/m.exec(record.stderr)?.[1],
			};
		});
	return {
		tool: "xcrun llvm-objdump --macho -d -r",
		objects,
		instructionCount: instructions.length,
		instructions: instructions.map((line) => line.trim()),
		relocations,
		expected: {
			instructionCount: 17,
			relocations: [
				{ offset: 24, target: "_right" },
				{ offset: 12, target: "_left" },
			],
		},
		signatures,
		status: disassembly.status,
	};
}

function imageIdentity(platform: string) {
	const record = runCommand(`image ${platform}`, [
		"docker",
		"image",
		"inspect",
		"--platform",
		platform,
		image,
		"--format",
		"{{.Id}} {{.Os}}/{{.Architecture}}",
	]);
	return record.stdout.trim() || record.stderr.trim();
}

const needsDocker = targets.some((target) => target !== "darwin");
const manifest = captureRunManifest("controls-probes", {
	repeat,
	targets,
	...(needsDocker
		? {
				docker: runCommand("docker version", [
					"docker",
					"version",
					"--format",
					"{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}",
				]).stdout.trim(),
				orbstack: runCommand("orb version", ["orb", "version"]).stdout.split("\n")[0],
				images: {
					amd64: imageIdentity("linux/amd64"),
					arm64: imageIdentity("linux/arm64"),
					tag: image,
				},
			}
		: {}),
});
const runs: Array<Record<string, unknown>> = [];
const temporary = path.join(scratchRoot, "probes");
mkdirSync(temporary, { recursive: true });

for (let round = 0; round < repeat; round++) {
	if (targets.includes("darwin")) {
		// --keep leaves the objects for the independent decoder; TMPDIR keeps them in scratch.
		const keepRoot = mkdtempSync(path.join(temporary, "macho-"));
		try {
			const record = runCommand(
				"darwin-arm64 maligator-arm64.mjs --keep",
				[process.execPath, path.join(probeDirectory, machO), "--keep"],
				{ env: { TMPDIR: keepRoot } },
			);
			const kept = readdirSync(keepRoot).map((name) => path.join(keepRoot, name))[0];
			const inspection = kept === undefined ? undefined : inspectKept(kept);
			runs.push({
				round,
				host: "darwin-arm64 (native)",
				probe: machO,
				command: record,
				probeWallMs: record.wallMs,
				stages: {
					...machOStages(record, "darwin"),
					inspectionStage: independentInspectionStage(inspection),
					independentInspection: inspection ?? "failed",
				},
			});
		} finally {
			rmSync(keepRoot, { recursive: true, force: true });
		}
		const unsupported = runCommand("darwin-arm64 maligator-direct-elf.mjs", [
			process.execPath,
			path.join(probeDirectory, elf),
		]);
		runs.push({
			round,
			host: "darwin-arm64 (native)",
			probe: elf,
			command: unsupported,
			stages: elfStages(unsupported, false),
		});
	}
	if (targets.includes("linux-amd64")) {
		const record = runCommand(
			"linux-amd64 maligator-direct-elf.mjs",
			docker("linux/amd64", elf, true),
		);
		runs.push({
			round,
			host: "linux-amd64 (OrbStack container, Rosetta translation)",
			probe: elf,
			command: record,
			probeWallMs: innerWallMs(record),
			stages: elfStages(record, true),
		});
	}
	if (targets.includes("linux-arm64")) {
		const record = runCommand(
			"linux-arm64 maligator-arm64.mjs",
			docker("linux/arm64", machO, false),
		);
		runs.push({
			round,
			host: "linux-arm64 (OrbStack container, native arm64)",
			probe: machO,
			command: record,
			probeWallMs: innerWallMs(record),
			stages: machOStages(record, "linux"),
		});
		const unsupported = runCommand(
			"linux-arm64 maligator-direct-elf.mjs",
			docker("linux/arm64", elf, true),
		);
		runs.push({
			round,
			host: "linux-arm64 (OrbStack container, native arm64)",
			probe: elf,
			command: unsupported,
			stages: elfStages(unsupported, false),
		});
	}
}
rmSync(temporary, { recursive: true, force: true });

writeResult(manifest, { runs });

const failed = runs.filter((run) => {
	const stages = run.stages as Record<string, unknown>;
	return Object.values(stages).includes("failed");
});
for (const run of runs) {
	const stages = run.stages as Record<string, unknown>;
	const summary = Object.entries(stages)
		.filter(([, value]) => typeof value === "string")
		.map(([key, value]) => `${key}=${String(value)}`)
		.join(" ");
	process.stdout.write(
		`${String(run.host)} ${String(run.probe)}: exit ${String((run.command as CommandRecord).status)} ${summary}\n`,
	);
}
process.exitCode = failed.length === 0 ? 0 : 1;
