import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/regexp-leading-lookbehind.js";

describe("RegExp leading lookbehinds", () => {
	it("match like Node across global, sticky, Unicode and Latin-1 searches", () => {
		const outDir = mkdtempSync(join(tmpdir(), "mal-regexp-lookbehind-"));
		try {
			const expected = nodeReferenceOutput([fixture]);
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: "regexp-leading-lookbehind",
				mainFile: HOST_MAIN,
				outDir,
				config: resolveBuildConfig({
					engine: {
						primordials: "locked",
						eval: false,
						realms: false,
						regexp: true,
						intl: { enabled: false },
						temporal: false,
					},
				}),
			});
			for (const binary of [compiled, interpreted])
				expect(runToStdout(binary, { timeoutMs: 60000 })).toBe(expected);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	});
});
