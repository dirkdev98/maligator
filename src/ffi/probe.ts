import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { TestProbe, TestSummary } from "../application-test.ts";
import { artifactDigest } from "../artifact-store.ts";
import { writeFileAtomically } from "../atomic-file.ts";
import { sanitizerMode, sanitizerTestEnvironment } from "../build-flags.ts";
import type { SanitizerMode } from "../build-flags.ts";
import type { PreparedLibrary } from "./library.ts";

interface FileIdentity {
	readonly path: string;
	/** Null when there was no file to read. */
	readonly digest: string | null;
}

/** Evidence for one host-side sanitizer run, separate from the accepted declarations. */
export interface FfiProbeReport {
	readonly path: string;
	readonly report: string;
	readonly ok: boolean;
	readonly sanitizer: SanitizerMode;
	readonly timeoutMs: number;
	readonly summary?: Omit<TestSummary, "failedFiles">;
	readonly inputs: ReadonlyArray<FileIdentity>;
	readonly lockfile: FileIdentity;
	readonly executable?: FileIdentity;
	readonly stdout: string;
	readonly stderr: string;
	readonly execution?: {
		readonly status?: number;
		readonly signal?: NodeJS.Signals;
		readonly timedOut?: true;
		readonly durationMs: number;
	};
	readonly changedInputs: ReadonlyArray<string>;
	readonly error?: string;
}

function identify(file: string): FileIdentity {
	try {
		return { path: file, digest: artifactDigest(readFileSync(file)) };
	} catch {
		return { path: file, digest: null };
	}
}

const unchanged = ({ path: file, digest }: FileIdentity): boolean =>
	identify(file).digest === digest;

/**
 * Runs the selected tests with native sanitizers and keeps evidence of the run, before
 * a caller accepts a snapshot. The tests may write files and take a while, so a pass
 * counts only for inputs that still hold what the run was built from.
 */
export async function runFfiProbe(
	options: {
		readonly path: string;
		readonly projectRoot: string;
		readonly configFile: string;
		readonly lockfile: string;
		readonly timeoutMs: number;
		readonly environment: NodeJS.ProcessEnv;
		readonly libraries: ReadonlyArray<PreparedLibrary>;
	},
	runTests: (environment: NodeJS.ProcessEnv, probe: TestProbe) => Promise<unknown>,
): Promise<FfiProbeReport> {
	const environment = sanitizerTestEnvironment(process.platform, options.environment);
	const lockfile = identify(options.lockfile);
	const inputs = new Map<string, FileIdentity>();
	const observe = (input: FileIdentity) => {
		if (!inputs.has(input.path)) inputs.set(input.path, input);
	};
	for (const file of [
		options.configFile,
		path.join(options.projectRoot, "package.json"),
		...options.libraries.flatMap(({ contract, model, library }) => [
			contract.path,
			...model.dependencies,
			...library.sources,
			...library.linkInputs.flatMap((input) =>
				input.kind === "archive" || input.kind === "shared" ? [input.path] : [],
			),
		]),
	])
		if (existsSync(file)) observe(identify(file));

	let stdout = "";
	let stderr = "";
	let summary: FfiProbeReport["summary"];
	let executable: FileIdentity | undefined;
	let execution: FfiProbeReport["execution"];
	let error: string | undefined;
	try {
		await runTests(environment, {
			timeoutMs: options.timeoutMs,
			stdout: (text) => {
				stdout += text;
			},
			stderr: (text) => {
				stderr += text;
			},
			onBuilt(product, sources) {
				executable = identify(product);
				for (const source of sources)
					observe({ path: source.path, digest: source.digest });
			},
			onExit(outcome) {
				execution = outcome;
			},
			onSummary({ failedFiles: _files, ...counts }) {
				summary = counts;
			},
		});
		if (summary === undefined || summary.failed > 0) error = "probe tests failed";
		else if (summary.passed === 0) error = "the probe must pass at least one test";
	} catch (failure) {
		error = failure instanceof Error ? failure.message : String(failure);
	}
	const changedInputs = [...inputs.values(), lockfile]
		.filter((input) => !unchanged(input))
		.map((input) => input.path);
	if (error === undefined && changedInputs.length > 0)
		error = `probe inputs changed: ${changedInputs.join(", ")}`;
	const report: FfiProbeReport = {
		path: options.path,
		report: path.join(
			options.projectRoot,
			".cache/ffi-check",
			`${Date.now()}-${randomUUID()}.json`,
		),
		ok: error === undefined,
		sanitizer: sanitizerMode(environment),
		timeoutMs: options.timeoutMs,
		...(summary === undefined ? {} : { summary }),
		inputs: [...inputs.values()].sort((left, right) => (left.path < right.path ? -1 : 1)),
		lockfile,
		...(executable === undefined ? {} : { executable }),
		stdout,
		stderr,
		...(execution === undefined ? {} : { execution }),
		changedInputs,
		...(error === undefined ? {} : { error }),
	};
	writeFileAtomically(report.report, `${JSON.stringify(report, null, "\t")}\n`);
	return report;
}
