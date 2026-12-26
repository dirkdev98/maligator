import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-tls-pfx.mjs";
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture], { timeout: 20000 });
});

it.each([
	["compiled", true],
	["interpreted", false],
])(
	"loads PKCS#12 credentials and reports Node's PFX errors when %s",
	(mode, compiled) => {
		const outDir = mkdtempSync(join(tmpdir(), "mal-tls-pfx-"));
		try {
			const binary = buildNativeBinary({
				fixture,
				outDir,
				mainFile: HOST_MAIN,
				name: `node-tls-pfx-${mode}`,
				compiled,
			});
			expect(runToStdout(binary)).toBe(expected);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
);
