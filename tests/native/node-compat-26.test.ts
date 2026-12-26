import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sanitizerMode } from "../../src/build-flags.ts";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-compat-26.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-compat-26-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Node 26 compatibility APIs", () => {
	let expected: string;
	const binaries: Record<string, string> = {};

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		for (const compiled of [true, false]) {
			binaries[compiled ? "compiled" : "interpreted"] = buildNativeBinary({
				fixture,
				name: `node-compat-26-${compiled ? "compiled" : "interpreted"}`,
				mainFile: HOST_MAIN,
				outDir,
				compiled,
			});
		}
	}, 600_000);

	it.each(["compiled", "interpreted"])("matches Node when %s", (variant) => {
		expect(runToStdout(binaries[variant]!)).toBe(expected);
	});

	it.runIf(process.platform === "linux")(
		"reports the constrained memory of a process with a finite data limit",
		(ctx) => {
			if (sanitizerMode(process.env) === "asan")
				return ctx.skip(
					"ASan cannot reserve its shadow memory under the test's data limit",
				);
			const ambient = process.constrainedMemory() || Infinity;
			const limitKiB = Math.min(2 ** 21, Math.floor((ambient - 1) / 1024));
			if (limitKiB <= 0) return ctx.skip("ambient memory leaves no usable data limit");

			const applyLimit = `
limit=$1
shift
hard=$(ulimit -Hd) || exit 1
if [ "$hard" != unlimited ] && [ "$hard" -lt "$limit" ]; then
  limit=$hard
fi
ulimit -Sd "$limit" && exec "$@"
`;
			const args = (command: string) => [
				"-c",
				applyLimit,
				"memory-limit",
				String(limitKiB),
				command,
			];
			const outputOptions = { encoding: "utf8", timeout: 60_000 } as const;
			const parseLimit = (output: string) =>
				Number(output.match(/^memory \["number",(\d+)\]$/m)?.[1]);
			const probe = spawnSync("sh", [...args(process.execPath), fixture], outputOptions);
			if (probe.status !== 0)
				return ctx.skip("Node could not run under a distinguishing data limit");
			const bytes = parseLimit(probe.stdout);
			expect(Number.isFinite(bytes)).toBe(true);
			if (bytes === 0 || bytes >= ambient || bytes > limitKiB * 1024)
				return ctx.skip("a lower data limit did not change Node's constrained memory");
			for (const binary of Object.values(binaries))
				expect(parseLimit(execFileSync("sh", args(binary), outputOptions))).toBe(bytes);
		},
	);
});
