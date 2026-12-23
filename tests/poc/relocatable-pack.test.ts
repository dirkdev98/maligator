import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cli } from "../../bench/poc/scaling/harness.ts";
import { readPack } from "../../src/driver/pack.ts";
import {
	prepareStandaloneTemplate,
	standaloneTemplateRoot,
} from "../../src/driver/standalone/template.ts";
import {
	buildsNative,
	hostTarget,
	prepareHostPack,
	removeProjects,
	scratchRoot,
	sourceProject,
} from "./support.ts";

const runsStandaloneElf = hostTarget === "x86_64-unknown-linux-gnu";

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
		if (runsStandaloneElf) {
			prepareStandaloneTemplate(pack, {
				installers: ["console"],
				root: standaloneTemplateRoot({
					MALIGATOR_CACHE_DIR: path.join(producer, "cache"),
				}),
			});
		}
		const copied = path.join(scratch, "copied");
		cpSync(producer, copied, { recursive: true });
		rmSync(producer, { recursive: true });
		relocated = path.join(copied, "pack.json");
		stale = path.join(copied, "absolute-paths.json");
		writeFileSync(stale, JSON.stringify(pack));
	}, 20 * 60_000);

	afterAll(removeProjects);

	function buildFrom(manifest: string, mode: "linker" | "standalone") {
		const app = sourceProject({ "main.js": 'console.log("copied pack", 7 * 6);\n' });
		const environment = {
			...process.env,
			MALIGATOR_CACHE_DIR: path.join(path.dirname(manifest), "cache"),
			// Node is invoked by absolute path. Standalone must work with no ld.lld on PATH.
			...(mode === "standalone" ? { PATH: app.root } : {}),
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
				"--link",
				mode,
				"-o",
				app.output,
			],
			{ env: environment, encoding: "utf8" },
		);
		return { built, output: app.output };
	}

	test("links and runs after the producer directory disappears", () => {
		const { built, output } = buildFrom(relocated, "linker");
		expect(built.status, built.stderr).toBe(0);
		expect(execFileSync(output, { encoding: "utf8" })).toBe("copied pack 42\n");
	});

	test.runIf(runsStandaloneElf)(
		"writes and runs from the copied template with no linker on PATH",
		() => {
			const { built, output } = buildFrom(relocated, "standalone");
			expect(built.status, built.stderr).toBe(0);
			expect(execFileSync(output, { encoding: "utf8" })).toBe("copied pack 42\n");
		},
	);

	test("rejects a manifest with the producer's absolute paths", () => {
		const { built } = buildFrom(stale, "linker");
		expect(built.status).toBe(1);
		expect(built.stderr).toContain("not a runtime pack manifest");
	});
});
