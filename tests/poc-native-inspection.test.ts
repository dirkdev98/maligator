import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import {
	inspectCompiledUnits,
	sizeTextSymbols,
	textSection,
} from "../bench/poc/controls/native-inspection.ts";
import { writeExecutableFixture } from "./helpers/executable-fixture.ts";

function tools(directory: string, listing: string, sections: string) {
	const command = (name: string, body: string) => {
		const file = path.join(directory, name);
		writeExecutableFixture(file, `#!/bin/sh\n${body}\n`);
		return file;
	};
	return { nm: command("nm", listing), size: command("size", sections) };
}

test("native fixture sizing rejects a failed compile and removes its intermediates", async () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-native-inspect-"));
	try {
		const compiler = path.join(directory, "compiler");
		writeExecutableFixture(
			compiler,
			"#!/bin/sh\necho 'controlled compile failure' >&2\nexit 7\n",
		);
		const failure: unknown = await inspectCompiledUnits(
			[{ id: "fixture-unit", sourceChunks: ["int main(void) { return 0; }"] }],
			{ directory, jobs: 1, compiler, flags: [] },
			() => {
				throw new Error("failed object was inspected");
			},
		).catch((error: unknown) => error);
		assert(failure instanceof AggregateError);
		expect(failure.errors).toHaveLength(1);
		const cause: unknown = failure.errors[0];
		assert(cause instanceof Error);
		expect(cause.message).toContain("fixture-unit");
		expect(cause.message).toContain("controlled compile failure");
		expect(readdirSync(directory)).toEqual(["compiler"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("native inspection distinguishes a missing section from a failed size command", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-native-inspect-"));
	try {
		const object = "sample.o";
		const valid = tools(directory, "", "echo 'Section (__TEXT, __const): 12'");
		expect(textSection(object, "__text", valid.size)).toBe(0);
		expect(() => sizeTextSymbols(object, valid)).toThrow(
			/no readable __TEXT,__text section/,
		);
		const failed = tools(directory, "", "echo 'cannot read object' >&2; exit 1");
		expect(() => textSection(object, "__text", failed.size)).toThrow(
			/sample\.o.*cannot read object/s,
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("native attribution rejects an incomplete object listing even when it printed symbol rows", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-native-inspect-"));
	try {
		const listing = "echo '00000000 (__TEXT,__text) external _example'";
		const sections = "echo 'Section (__TEXT, __text): 16 (addr 0x0, offset 32)'";
		const valid = tools(directory, listing, sections);
		expect(sizeTextSymbols("sample.o", valid)).toEqual({
			text: 16,
			symbols: new Map([["_example", 16]]),
			unnamed: 0,
		});
		const failed = tools(
			directory,
			`${listing}; echo 'listing failed' >&2; exit 1`,
			sections,
		);
		expect(() => sizeTextSymbols("sample.o", failed)).toThrow(/listing failed/);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test.each(["", "unrecognized output", "bad-address (__TEXT,__text) external _example"])(
	"native attribution rejects an unreadable zero-exit listing for nonempty text %j",
	(listing) => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-native-inspect-"));
		try {
			const fixture = tools(
				directory,
				`echo '${listing}'`,
				"echo 'Section (__TEXT, __text): 16 (addr 0x0, offset 32)'",
			);
			expect(() => sizeTextSymbols("sample.o", fixture)).toThrow(
				/nm row|empty nm listing/,
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test.each([
	{ size: 0, listing: "", named: 0, unnamed: 0 },
	{
		size: 16,
		listing: "00000000 (__TEXT,__text) non-external ltmp0",
		named: 0,
		unnamed: 16,
	},
	{
		size: 16,
		listing: "00000004 (__TEXT,__text) external _example",
		named: 12,
		unnamed: 4,
	},
])(
	"native attribution accounts for text without a named symbol %j",
	({ size, listing, named, unnamed }) => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-native-inspect-"));
		try {
			const fixture = tools(
				directory,
				`echo '${listing}'`,
				`echo 'Section (__TEXT, __text): ${size} (addr 0x0, offset 32)'`,
			);
			const result = sizeTextSymbols("sample.o", fixture);
			expect(result.text).toBe(size);
			expect(result.unnamed).toBe(unnamed);
			expect(result.symbols.get("_example") ?? 0).toBe(named);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
