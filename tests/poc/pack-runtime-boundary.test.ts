import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { preparePack } from "../../bench/poc/pack/prepare.ts";
import type { PackSanitizer } from "../../bench/poc/pack/prepare.ts";
import {
	boundaryCases,
	buildBoundaryCaller,
	expectedBoundaryRun,
	gcStressEnvironment,
	nodeBoundaryOracle,
	runBoundaryCase,
} from "../../bench/poc/runtime-boundary/boundary.ts";
import type { BoundaryOracle } from "../../bench/poc/runtime-boundary/boundary.ts";
import { hostTarget } from "./support.ts";

// Preparation compiles the runtime, sanitized or not, when the artifact cache lacks it.
const PREPARE_TIMEOUT_MS = 20 * 60_000;

const matrix = [false, true].flatMap((stress) =>
	boundaryCases.map((boundaryCase) => ({
		...boundaryCase,
		stress,
		collections: stress ? "every safepoint" : "forced only",
	})),
);

/**
 * The boundary caller compiles with the pack's fixture arguments and UBSan variant and
 * links with Apple `ld`; the x86-64 Linux pack carries neither.
 */
const buildsBoundaryCaller = hostTarget === "aarch64-apple-darwin";

describe.skipIf(!buildsBoundaryCaller)(
	"a compiled caller at the runtime boundary",
	() => {
		let scratch: string;
		let oracle: BoundaryOracle;

		beforeAll(() => {
			scratch = mkdtempSync(path.join(os.tmpdir(), "mal-poc-boundary-test-"));
			oracle = nodeBoundaryOracle();
		});

		afterAll(() => {
			if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
		});

		describe.each<{ sanitizer: PackSanitizer }>([
			{ sanitizer: "none" },
			{ sanitizer: "ubsan" },
		])("with sanitizer $sanitizer", ({ sanitizer }) => {
			let executable: string;

			beforeAll(() => {
				const prepared = preparePack({ store: path.join(scratch, "packs"), sanitizer });
				const directory = mkdtempSync(path.join(scratch, `${sanitizer}-`));
				executable = buildBoundaryCaller(prepared, directory).executable;
			}, PREPARE_TIMEOUT_MS);

			it.each(matrix)(
				"$variant with $roots roots and collections at $collections",
				({ variant, roots, stress }) => {
					const boundaryCase = { variant, roots };
					const run = runBoundaryCase(
						executable,
						boundaryCase,
						stress ? gcStressEnvironment : {},
					);
					const expected = expectedBoundaryRun(boundaryCase, oracle);
					expect(run.report).toMatchObject(expected.report);
					expect(run.stderr).toBe(expected.stderr);
					expect(run.status).toBe(expected.status);
				},
			);
		});
	},
);
