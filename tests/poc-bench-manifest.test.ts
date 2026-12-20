import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
	captureRunManifest,
	parsePower,
	readResult,
	validateRunManifest,
} from "../bench/poc/manifest.ts";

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

	test("a result file round-trips through validation", () => {
		const file = writeJson("current.json", { manifest, data: { checksum: 42 } });
		expect(readResult(file)).toEqual({ manifest, data: { checksum: 42 } });
	});

	test("a result from an older manifest version is rejected", () => {
		const { schema: _schema, toolchain: _toolchain, power: _power, ...older } = manifest;
		const file = writeJson("older.json", { manifest: older, data: {} });
		expect(() => readResult(file)).toThrow(/manifest\.schema/);
	});

	test("validation reports every invalid field at once", () => {
		const broken = {
			...manifest,
			host: { ...manifest.host, cores: "eleven" },
			power: { context: "mains" },
		};
		expect(() => validateRunManifest(broken)).toThrow(
			/manifest\.host\.cores[^]*manifest\.power\.context/,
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
