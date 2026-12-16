import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it.each([
	["replays Number arithmetic without repeating coercion", "await-scalar-replay"],
	["retains unchanged slots through awaits and finally", "await-scalar-slot-retention"],
])(
	"%s",
	(_description, name) => {
		const fixture = `tests/local/${name}.mjs`;
		const outDir = mkdtempSync(path.join(os.tmpdir(), `mal-${name}-`));
		try {
			const expected = nodeReferenceOutput([fixture]);
			const compiled = buildNativeBinary({
				fixture,
				name,
				compiled: true,
				config: resolveBuildConfig({}),
				outDir,
			});
			expect(runToStdout(compiled)).toBe(expected);
			expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
	600_000,
);
