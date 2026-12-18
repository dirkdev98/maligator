import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = realpathSync(
	mkdtempSync(path.join(os.tmpdir(), "mal-module-real-paths-")),
);
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function link(target: string, at: string): void {
	mkdirSync(path.dirname(path.join(outDir, at)), { recursive: true });
	symlinkSync(target, path.join(outDir, at));
}

/**
 * The fixture's packages live in a store and are reached through two links each: the
 * application's `node_modules` and the workspace package's own `node_modules`.
 */
function layOutLinkedProject(): string {
	cpSync("tests/local/module-real-paths", outDir, { recursive: true });
	for (const name of ["counter-cjs", "counter-esm"]) {
		link(`../../store/${name}`, `app/node_modules/${name}`);
		link(`../../../store/${name}`, `packages/consumer/node_modules/${name}`);
	}
	link("../../packages/consumer", "app/node_modules/consumer");
	link("../app/main.mjs", "bin/main.mjs");
	return path.join(outDir, "bin/main.mjs");
}

describe("a module reached through links", () => {
	let expected: string;
	let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;

	beforeAll(() => {
		const entry = layOutLinkedProject();
		expected = nodeReferenceOutput([entry]);
		binaries = buildBackendPairFromOneProgramImage({
			fixture: entry,
			name: "module-real-paths",
			mainFile: HOST_MAIN,
			outDir,
			evalEnabled: false,
			realmsEnabled: false,
		});
	});

	it.each(["compiled", "interpreted"] as const)(
		"is one instance named by its real path, as in Node, when %s",
		(backend) => {
			expect(runToStdout(binaries[backend], { timeoutMs: 30000 })).toBe(expected);
		},
	);
});
