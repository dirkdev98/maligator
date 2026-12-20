import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { verifyMachObjects } from "../bench/poc/pack/mach-objects.ts";

let directory: string;

beforeEach(() => {
	directory = mkdtempSync(path.join(os.tmpdir(), "maligator-pack-test-"));
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

function arm64Object(): Buffer {
	// A header-only MH_OBJECT has no sections or symbols.
	return Buffer.from(
		"cffaedfe0c000001000000000100000000000000000000000000000000000000",
		"hex",
	);
}

function archive(...members: Array<readonly [string, Buffer]>): Buffer {
	return Buffer.concat([
		Buffer.from("!<arch>\n"),
		...members.flatMap(([name, data]) => [
			Buffer.from(
				`${name.padEnd(16)}${"0".padEnd(12)}${"0".padEnd(6)}${"0".padEnd(6)}${"644".padEnd(8)}${String(data.length).padEnd(10)}\`\n`,
			),
			data,
			...(data.length % 2 === 0 ? [] : [Buffer.from("\n")]),
		]),
	]);
}

test("counts the arm64 objects in a static archive", () => {
	const file = path.join(directory, "seed.a");
	writeFileSync(
		file,
		archive(
			["__.SYMDEF", Buffer.alloc(8)],
			["first.o", arm64Object()],
			["second.o", arm64Object()],
		),
	);
	expect(verifyMachObjects(file)).toBe(2);
});

test("rejects bitcode even when an archive begins with a native object", () => {
	const file = path.join(directory, "seed.a");
	writeFileSync(
		file,
		archive(["first.o", arm64Object()], ["bitcode.o", Buffer.from("4243c0de", "hex")]),
	);
	expect(() => verifyMachObjects(file)).toThrow(/bitcode/);
});

test("rejects an object compiled for x86-64", () => {
	const file = path.join(directory, "wrong-target.o");
	const x64Object = arm64Object();
	x64Object.writeUInt32LE(0x01000007, 4);
	writeFileSync(file, x64Object);
	expect(() => verifyMachObjects(file)).toThrow(/expected an arm64 Mach-O object/);
});

test("rejects the LLVM segment of an otherwise native Mach-O object", () => {
	const file = path.join(directory, "embedded.o");
	const header = arm64Object();
	const command = Buffer.alloc(152);
	header.writeUInt32LE(1, 16);
	header.writeUInt32LE(command.length, 20);
	command.writeUInt32LE(0x19, 0);
	command.writeUInt32LE(command.length, 4);
	command.writeUInt32LE(1, 64);
	command.write("__bitcode", 72);
	command.write("__LLVM", 88);
	writeFileSync(file, Buffer.concat([header, command]));
	expect(() => verifyMachObjects(file)).toThrow("embedded LLVM bitcode is unsupported");
});
