import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { ARTIFACT_STORE_DIRECTORY } from "../../../src/cache-management.ts";
import { maligatorCacheDirectory } from "../../../src/cache-root.ts";
import { developmentCompilerInstallation } from "../../../src/cli-commands.ts";
import { parseCliArgs } from "../../../src/cli.ts";
import type { CompilationPhase } from "../../../src/compiler-service.ts";
import { createNodeCompilerService } from "../../../src/node-compiler-service.ts";

const root = process.argv[2]!;
const entry = path.join(root, "entry.mts");
writeFileSync(entry, 'console.log("cooperative drain");\n');
const command = parseCliArgs(["build", entry, "--name", `cancellation-${process.pid}`]);
if (command.kind !== "build") throw new Error("expected build command");
const service = createNodeCompilerService(
	developmentCompilerInstallation(path.resolve(import.meta.dirname, "../../../src")),
);
const controller = new AbortController();
let observedLock: string | undefined;
let polling: ReturnType<typeof setInterval> | undefined;
let output: string | undefined;
const started = performance.now();
const actionDirectory = path.join(
	maligatorCacheDirectory(),
	ARTIFACT_STORE_DIRECTORY,
	"actions",
);

// The test kills this process at its deadline, so the phase trace is the only record of
// whether a timed-out run was draining, rebuilding the runtime or stuck.
function trace(phase: CompilationPhase): void {
	process.stderr.write(
		`${Math.round(performance.now() - started)}ms ${phase.label} ${phase.state}\n`,
	);
}

// Action locks are `.<manifest>.lock` directories beside their manifests, holding one
// `<pid>-<id>` entry per owner.
function ownedLock(directory: string): string | undefined {
	let entries;
	try {
		entries = readdirSync(directory, { withFileTypes: true });
	} catch {
		return undefined;
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const child = path.join(directory, entry.name);
		if (!entry.name.endsWith(".lock")) {
			const found = ownedLock(child);
			if (found !== undefined) return found;
			continue;
		}
		try {
			if (readdirSync(child).some((owner) => owner.startsWith(`${process.pid}-`)))
				return child;
		} catch {
			// Lock publication and release can race this read-only observation.
		}
	}
	return undefined;
}

try {
	let rejected = false;
	try {
		await service.prepare(command, {
			signal: controller.signal,
			compact: true,
			onPhase(phase) {
				trace(phase);
				if (phase.label !== "Build native binary" || phase.state !== "started") return;
				polling = setInterval(() => {
					observedLock = ownedLock(actionDirectory);
					if (observedLock === undefined) return;
					clearInterval(polling);
					controller.abort(new Error("cancel while native action owns its lock"));
				}, 2);
			},
		});
	} catch (error) {
		if (error !== controller.signal.reason) throw error;
		rejected = true;
	} finally {
		clearInterval(polling);
	}
	if (!rejected || observedLock === undefined)
		throw new Error("did not cancel an in-flight native action before publication");
	if (existsSync(observedLock) || ownedLock(actionDirectory))
		throw new Error("cancelled compilation retained an action lock after drain");
	const next = await service.prepare(command, { compact: true, onPhase: trace });
	output = next.binaryPath!;
	const executed = spawnSync(next.binaryPath!, [], {
		encoding: "utf8",
		timeout: 10_000,
		killSignal: "SIGKILL",
	});
	if (executed.status !== 0 || executed.stdout !== "cooperative drain\n")
		throw new Error(`subsequent compilation failed: ${executed.stderr}`);
	process.stdout.write("native cancellation drained; next build executed\n");
} finally {
	clearInterval(polling);
	await service.close();
	if (output !== undefined) {
		for (const file of readdirSync(path.dirname(output))) {
			if (file === path.basename(output) || file.startsWith(`${path.basename(output)}.`))
				rmSync(path.join(path.dirname(output), file), { force: true });
		}
	}
}
