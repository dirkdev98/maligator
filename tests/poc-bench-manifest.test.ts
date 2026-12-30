import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
	captureRunManifest,
	parsePower,
	repositoryRoot,
	validateRunManifest,
	withPortablePaths,
} from "../bench/poc/manifest.ts";
import { treeIdentity } from "../bench/poc/selfhost/matrix.ts";
import { maligatorCacheBaseDirectory } from "../src/cache-root.ts";

const root = mkdtempSync(path.join(tmpdir(), "mal-poc-manifest-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function writeJson(name: string, value: unknown): string {
	const file = path.join(root, name);
	writeFileSync(file, JSON.stringify(value));
	return file;
}

describe("PoC run manifest", () => {
	const packBytes = JSON.stringify({
		abiVersion: 99,
		identity: "fictional-pack",
		minimumOs: "15.0",
		sdk: { version: "15.4", path: "/fictional/sdk" },
		linkInputs: [],
	});
	const pack = path.join(root, "pack.json");
	writeFileSync(pack, packBytes);
	const manifest = captureRunManifest("manifest-test", { size: 3 }, { pack });

	test("a captured manifest pins the pack it links against", () => {
		expect(manifest.toolchain.pack).toEqual({
			path: pack,
			sha256: createHash("sha256").update(packBytes).digest("hex"),
			identity: "fictional-pack",
			abiVersion: 99,
			minimumOs: "15.0",
			sdkVersion: "15.4",
		});
	});

	test("a Linux pack is pinned by its glibc", () => {
		const file = writeJson("linux-pack.json", {
			abiVersion: 99,
			identity: "fictional-linux-pack",
			glibc: "2.31",
			linkInputs: [],
		});
		const captured = captureRunManifest("manifest-test", {}, { pack: file });
		expect(validateRunManifest(captured).toolchain.pack).toMatchObject({
			identity: "fictional-linux-pack",
			glibc: "2.31",
		});
	});

	test("validation rejects a manifest without toolchain and power identities", () => {
		const { toolchain: _toolchain, power: _power, ...incomplete } = manifest;
		expect(() => validateRunManifest(incomplete)).toThrow(
			/(?=[\s\S]*manifest\.toolchain)(?=[\s\S]*manifest\.power)/,
		);
	});

	test("validation reports every invalid field at once", () => {
		const broken = {
			...manifest,
			host: { ...manifest.host, cores: "eleven" },
			power: { context: "mains" },
		};
		expect(() => validateRunManifest(broken)).toThrow(
			/(?=[\s\S]*manifest\.host\.cores)(?=[\s\S]*manifest\.power\.context)/,
		);
	});
});

describe("committed result paths", () => {
	test("local directories are named by role in values and keys", () => {
		const result = withPortablePaths({
			command: [path.join(repositoryRoot, "bench/poc/run.ts")],
			pack: path.join(maligatorCacheBaseDirectory(), "v1/pack.json"),
			[path.join(tmpdir(), "out")]: `linked ${path.join(homedir(), "tool")} into ${root}`,
		});
		expect(result).toEqual({
			command: ["<repo>/bench/poc/run.ts"],
			pack: "<cache>/v1/pack.json",
			"<tmp>/out": `linked ~/tool into <tmp>/${path.basename(root)}`,
		});
	});

	test("a sibling directory that shares a prefix keeps its path", () => {
		const sibling = `${homedir()}-other/data`;
		expect(withPortablePaths(sibling)).toBe(sibling);
	});

	test("a directory whose path ends like a local root keeps its name", () => {
		expect(withPortablePaths(`${repositoryRoot}/.cache/tmp/run`)).toBe(
			"<repo>/.cache/tmp/run",
		);
	});
});

describe("power state", () => {
	test.each([
		{
			name: "AC adapter, charged",
			battery:
				"Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true",
			expected: { context: "ac", batteryPercent: 100, batteryState: "charged" },
		},
		{
			name: "battery",
			battery:
				"Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t64%; discharging; 3:12 remaining present: true",
			expected: { context: "battery", batteryPercent: 64, batteryState: "discharging" },
		},
		{
			name: "weak adapter that still discharges",
			battery:
				"Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t80%; discharging; (no estimate) present: true",
			expected: { context: "battery", batteryPercent: 80, batteryState: "discharging" },
		},
		{ name: "no battery report", battery: "", expected: { context: "unknown" } },
	])("$name", ({ battery, expected }) => {
		expect(parsePower(battery, "")).toEqual(expected);
	});

	test("low power mode is recorded when pmset reports it", () => {
		expect(parsePower("", " lowpowermode         1\n").lowPowerMode).toBe(true);
		expect(parsePower("", " lowpowermode         0\n").lowPowerMode).toBe(false);
	});
});

describe("self-host matrix", () => {
	test("an exported compiler input pins its revision and TypeScript bytes", () => {
		const directory = path.join(root, "compiler-input");
		mkdirSync(path.join(directory, "src"), { recursive: true });
		writeFileSync(path.join(directory, ".maligator-revision"), "fictional-revision\n");
		const file = path.join(directory, "src", "entry.ts");
		writeFileSync(file, "export const example: number = 1;");
		const before = treeIdentity(directory, undefined, true);
		writeFileSync(file, "export const example: number = 2;");
		expect(before).toMatchObject({ revision: "fictional-revision", files: 1 });
		expect(treeIdentity(directory, undefined, true).sha256).not.toBe(before.sha256);
	});
});
