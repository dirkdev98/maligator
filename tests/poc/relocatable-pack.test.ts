import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cli } from "../../bench/poc/scaling/harness.ts";
import { readPack } from "../../src/driver/pack.ts";
import {
	buildsNative,
	prepareHostPack,
	removeProjects,
	scratchRoot,
	sourceProject,
} from "./support.ts";

describe.skipIf(!buildsNative)("a relocated runtime pack", () => {
	let relocated: string;
	let stale: string;

	beforeAll(() => {
		const scratch = scratchRoot();
		const prepared = process.env.MALIGATOR_DRIVER_PACK;
		let producer: string;
		if (prepared === undefined) {
			producer = path.dirname(
				prepareHostPack({ store: path.join(scratch, "packs") }).packJson,
			);
		} else {
			producer = path.join(scratch, "producer");
			cpSync(path.dirname(prepared), producer, { recursive: true });
		}
		const pack = readPack(path.join(producer, "pack.json"));
		const copied = path.join(scratch, "copied");
		cpSync(producer, copied, { recursive: true });
		rmSync(producer, { recursive: true });
		relocated = path.join(copied, "pack.json");
		stale = path.join(copied, "absolute-paths.json");
		writeFileSync(stale, JSON.stringify(pack));
	}, 20 * 60_000);

	afterAll(removeProjects);

	function buildFrom(manifest: string) {
		const app = sourceProject({ "main.js": 'console.log("copied pack", 7 * 6);\n' });
		const environment = {
			...process.env,
			MALIGATOR_CACHE_DIR: path.join(path.dirname(manifest), "cache"),
		};
		const built = spawnSync(
			process.execPath,
			[
				cli,
				"build",
				app.graph.entry,
				"--pack",
				manifest,
				"--store",
				app.store,
				"-o",
				app.output,
			],
			{ env: environment, encoding: "utf8" },
		);
		return { built, output: app.output };
	}

	test("links and runs after the producer directory disappears", () => {
		const { built, output } = buildFrom(relocated);
		expect(built.status, built.stderr).toBe(0);
		expect(execFileSync(output, { encoding: "utf8" })).toBe("copied pack 42\n");
	});

	test("rejects a manifest with the producer's absolute paths", () => {
		const { built } = buildFrom(stale);
		expect(built.status).toBe(1);
		expect(built.stderr).toContain("not a runtime pack manifest");
	});
});
