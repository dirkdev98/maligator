import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/array-room-stores.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-room-stores-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["locked", "mutable"] as const)(
	"writes to holes and past the elements of an Array with %s built-ins",
	(primordials) => {
		let expected: string;
		let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
		beforeAll(() => {
			expected = nodeReferenceOutput(["--expose-gc", fixture]);
			binaries = buildBackendPairFromOneProgramImage({
				fixture,
				name: `array-room-stores-${primordials}`,
				outDir,
				config: resolveBuildConfig({ engine: { primordials } }),
			});
		}, 600_000);

		it.each(["compiled", "interpreted"] as const)(
			"adds the element or refuses it as the Array allows (%s)",
			(backend) => {
				const env = { MAL_HOST_GC: "1", MAL_GC_VERIFY: "1" };
				expect(runToStdout(binaries[backend], { env })).toBe(expected);
			},
		);
	},
);
