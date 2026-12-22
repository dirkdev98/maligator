import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "./node-reference.ts";

/** What a case logs, in order, and its result or the name of what it throws. */
export type OrderedCase = readonly [name: string, log: string, result: unknown];

/**
 * The observations a fixture prints, one `[name, log, result]` JSON line per case, by
 * the run that made them: both products, with either root policy, plain and with a
 * collection at every allocation and effect.
 */
export function orderedCaseRuns(options: {
	fixture: string;
	name: string;
	outDir: string;
	cases: ReadonlyArray<OrderedCase>;
}): Map<string, Map<string, OrderedCase>> {
	const { fixture, name, outDir, cases } = options;
	// Stress slows a sanitized run past its timeout, and the sanitizer watches the heap already.
	const sanitized = ["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"].some(
		(key) => process.env[key] === "1",
	);
	const runs = new Map<string, Map<string, OrderedCase>>();
	for (const nativeStackRoots of ["conservative", "precise"] as const) {
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: `${name}-${nativeStackRoots}`,
			outDir,
			nativeStackRoots,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		});
		for (const [product, binary] of [
			["native", compiled],
			["portable", interpreted],
		] as const) {
			const label = `${product}, ${nativeStackRoots} roots`;
			runs.set(label, parseCases(runToStdout(binary), cases));
			if (!sanitized)
				runs.set(
					`${label}, forced collection`,
					parseCases(runToStdout(binary, { env: STRESS_ENV }), cases),
				);
		}
	}
	return runs;
}

/** The observations Node makes of the same fixture. */
export function nodeOrderedCases(
	fixture: string,
	cases: ReadonlyArray<OrderedCase>,
): Map<string, OrderedCase> {
	return parseCases(nodeReferenceOutput([fixture]), cases);
}

function parseCases(
	output: string,
	cases: ReadonlyArray<OrderedCase>,
): Map<string, OrderedCase> {
	const observed = output
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as OrderedCase);
	const unlisted = observed.filter(([name]) => !cases.some((entry) => entry[0] === name));
	if (unlisted.length > 0)
		throw new Error(`No expectation for ${unlisted.map(([name]) => name).join("; ")}`);
	return new Map(observed.map((entry) => [entry[0], entry]));
}
