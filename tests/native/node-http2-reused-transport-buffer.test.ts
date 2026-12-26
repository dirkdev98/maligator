import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-http2-reused-transport-buffer.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-http2-reused-transport-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const controlEnv = { MAL_HTTP2_CONTROL_EVENTS: "1" };
let dataOutput: string;
let controlOutput: string;
beforeAll(() => {
	dataOutput = nodeReferenceOutput([fixture]);
	controlOutput = nodeReferenceOutput([fixture], {
		env: { ...process.env, ...controlEnv },
	});
});

describe.each(["locked", "mutable"] as const)(
	"node:http2 over a reusing transport with %s primordials",
	(primordials) => {
		let binaries: Array<string>;
		beforeAll(() => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `http2-reused-transport-buffer-${primordials}`,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({ engine: { primordials } }),
				outDir,
			});
			binaries = [pair.compiled, pair.interpreted];
		});

		it("keeps received DATA intact when the transport reuses its pushed buffer", () => {
			for (const binary of binaries) expect(runToStdout(binary)).toBe(dataOutput);
		});

		it("keeps PING, ACK, and GOAWAY payloads intact across transport reuse", () => {
			for (const binary of binaries) {
				expect(runToStdout(binary, { env: controlEnv })).toBe(controlOutput);
				expect(runToStdout(binary, { env: { ...controlEnv, ...STRESS_ENV } })).toBe(
					controlOutput,
				);
			}
		});
	},
);
