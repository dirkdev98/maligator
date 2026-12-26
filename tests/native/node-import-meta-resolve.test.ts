import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = realpathSync(
	mkdtempSync(path.join(os.tmpdir(), "mal-node-import-meta-resolve-")),
);
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const fixture = path.join(outDir, "node-import-meta-resolve.mjs");

describe("import.meta.resolve", () => {
	let expected: string;
	let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;

	beforeAll(() => {
		for (const name of ["node-import-meta-resolve.mjs", "import-meta-resolve-escape.mjs"])
			copyFileSync(path.join("tests/local", name), path.join(outDir, name));
		const installed = path.join(outDir, "store", "@scope+package@1~local");
		mkdirSync(installed, { recursive: true });
		mkdirSync(path.join(outDir, "node_modules"));
		writeFileSync(
			path.join(installed, "package.json"),
			JSON.stringify({ exports: "./entry.mjs" }),
		);
		writeFileSync(path.join(installed, "entry.mjs"), "export default 1;");
		symlinkSync(installed, path.join(outDir, "node_modules", "fixture-package"), "dir");
		writeFileSync(
			path.join(outDir, "package.json"),
			JSON.stringify({
				imports: {
					"#entry": {
						require: "./wrong.cjs",
						node: { import: "./node_modules-link.mjs" },
						default: "./wrong.mjs",
					},
					"#package": "fixture-package",
					"#asset/*": "./files/*",
					"#asset/private/*": null,
					"#asset/*.data": "./selected/*.txt",
				},
			}),
		);
		symlinkSync(
			"store/@scope+package@1~local/entry.mjs",
			path.join(outDir, "node_modules-link.mjs"),
		);
		expected = nodeReferenceOutput(["--no-deprecation", fixture]);
		expect(expected).toContain(
			"dynamic prefix-only builtin throws Error ERR_MODULE_NOT_FOUND true test",
		);
		expect(expected).toContain(
			"dynamic unknown scoped throws Error ERR_MODULE_NOT_FOUND true @scope/nothing",
		);
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-import-meta-resolve",
			mainFile: HOST_MAIN,
			outDir,
			evalEnabled: false,
			realmsEnabled: false,
		});
	});

	it.each(["compiled", "interpreted"] as const)("matches Node when %s", (backend) => {
		expect(runToStdout(binaries[backend], { timeoutMs: 30000 })).toBe(expected);
	});

	it("matches Node under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		expect(runToStdout(binaries.compiled, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(
			expected,
		);
	});
});
