import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cli } from "../../bench/poc/scaling/harness.ts";
import { sha256 } from "../../src/store/store.ts";
import {
	buildsNative,
	buildTestDriver,
	preparedPack,
	removeProjects,
	scratchRoot,
} from "./support.ts";

afterAll(removeProjects);

describe.skipIf(!buildsNative)("self-build", () => {
	let pack = "";
	let driver = "";
	beforeAll(() => {
		pack = preparedPack();
		driver = buildTestDriver(pack);
	}, 30 * 60_000);

	test(
		"the native driver rebuilds the driver from its TypeScript sources into the executable the Node-hosted driver linked",
		() => {
			const root = scratchRoot();
			// The linker derives the code-signing identifier from the file name.
			const output = path.join(root, path.basename(driver));
			const result = spawnSync(
				driver,
				[
					"build",
					cli,
					"-o",
					output,
					"--pack",
					pack,
					"--store",
					path.join(root, "store"),
					"--persist",
					"off",
				],
				{ encoding: "utf8" },
			);
			expect(result.status, result.stderr).toBe(0);
			expect(sha256(readFileSync(output))).toBe(sha256(readFileSync(driver)));
		},
		5 * 60_000,
	);
});
