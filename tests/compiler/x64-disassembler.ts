import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

/**
 * LLVM's objdump as an independent reading of x86-64 ELF objects. Any LLVM build
 * with the x86 target works: Xcode's, Homebrew's or a Linux distribution's.
 * `LLVM_OBJDUMP` names one explicitly.
 */
function findObjdump(): ReadonlyArray<string> | undefined {
	const candidates: Array<ReadonlyArray<string>> = [
		...(process.env.LLVM_OBJDUMP ? [[process.env.LLVM_OBJDUMP]] : []),
		["llvm-objdump"],
		...Array.from({ length: 11 }, (_, index) => [`llvm-objdump-${23 - index}`]),
		["xcrun", "llvm-objdump"],
		["/opt/homebrew/opt/llvm/bin/llvm-objdump"],
		["/usr/local/opt/llvm/bin/llvm-objdump"],
	];
	for (const command of candidates) {
		const probe = spawnSync(command[0]!, [...command.slice(1), "--version"], {
			encoding: "utf8",
		});
		if (probe.status === 0 && /\bx86-64\b/.test(probe.stdout)) return command;
	}
	return undefined;
}

export const objdump = findObjdump();
// The tests that decode x86-64 code skip on a machine without the tool. On CI that would
// pass without checking anything.
if (objdump === undefined && process.env.CI)
	throw new Error("CI needs an llvm-objdump that reads x86-64.");

export interface Instruction {
	readonly offset: number;
	readonly mnemonic: string;
	readonly operands: ReadonlyArray<string>;
	/** A branch or call's absolute target, from objdump's reading of its displacement. */
	readonly target: number | undefined;
}

export interface Relocation {
	readonly offset: number;
	readonly type: string;
	readonly symbol: string;
	readonly addend: number;
}

export interface SymbolRow {
	readonly name: string;
	/** objdump shows no binding for an undefined symbol. */
	readonly binding: "local" | "global" | undefined;
	/** `F` function, `O` object, or empty. */
	readonly kind: string;
	/** The section name, or `*UND*`. */
	readonly section: string;
	readonly value: number;
	readonly size: number;
}

export interface Disassembly {
	readonly instructions: ReadonlyArray<Instruction>;
	readonly sections: ReadonlyMap<string, { readonly size: number }>;
	readonly symbols: ReadonlyArray<SymbolRow>;
	/** Relocation records per section name. */
	readonly relocations: ReadonlyMap<string, ReadonlyArray<Relocation>>;
}

function objdumpOutput(file: string, args: ReadonlyArray<string>): string {
	if (!objdump) throw new Error("no llvm-objdump with the x86-64 target");
	const result = spawnSync(objdump[0]!, [...objdump.slice(1), ...args, file], {
		encoding: "utf8",
		maxBuffer: 1 << 30,
	});
	if (result.status !== 0)
		throw new Error(`llvm-objdump failed:\n${result.error?.message ?? result.stderr}`);
	return result.stdout;
}

/** Splits Intel operands at top-level commas; brackets never contain one. */
function operandsOf(text: string): Array<string> {
	return text === "" ? [] : text.split(", ").map((operand) => operand.trim());
}

function parseInstructions(text: string): Array<Instruction> {
	const instructions: Array<Instruction> = [];
	for (const line of text.split("\n")) {
		const match = /^\s*([0-9a-f]+):\s*\t([^\t]+)(?:\t(.*))?$/.exec(line);
		if (!match) continue;
		const mnemonic = match[2]!.trim();
		// Drop objdump's annotations: `# comment` and a branch target's `<symbol+offset>`.
		const operands = (match[3] ?? "")
			.replace(/\s*#.*$/, "")
			.replace(/\s*<[^>]*>\s*$/, "");
		const branch = /^0x([0-9a-f]+)$/.exec(operands);
		instructions.push({
			offset: Number.parseInt(match[1]!, 16),
			mnemonic,
			operands: operandsOf(operands),
			target:
				branch && (mnemonic === "call" || mnemonic.startsWith("j"))
					? Number.parseInt(branch[1]!, 16)
					: undefined,
		});
	}
	return instructions;
}

function parseHeaders(text: string): Map<string, { size: number }> {
	const sections = new Map<string, { size: number }>();
	for (const line of text.split("\n")) {
		const match = /^\s*\d+\s+(\S+)\s+([0-9a-f]+)\s+[0-9a-f]+/.exec(line);
		if (match) sections.set(match[1]!, { size: Number.parseInt(match[2]!, 16) });
	}
	return sections;
}

function parseSymbols(text: string): Array<SymbolRow> {
	const symbols: Array<SymbolRow> = [];
	for (const line of text.split("\n")) {
		// value, seven flag columns, section, tab, size, name
		const match = /^([0-9a-f]{16}) (.{7}) (\S+)\t([0-9a-f]+) (.*)$/.exec(line);
		if (!match) continue;
		const flags = match[2]!;
		symbols.push({
			name: match[5]!,
			binding: flags[0] === "g" ? "global" : flags[0] === "l" ? "local" : undefined,
			kind: flags[6]!.trim(),
			section: match[3]!,
			value: Number.parseInt(match[1]!, 16),
			size: Number.parseInt(match[4]!, 16),
		});
	}
	return symbols;
}

function parseRelocations(text: string): Map<string, Array<Relocation>> {
	const relocations = new Map<string, Array<Relocation>>();
	let current: Array<Relocation> | undefined;
	for (const line of text.split("\n")) {
		const header = /^RELOCATION RECORDS FOR \[(.+)\]:$/.exec(line);
		if (header) {
			current = [];
			relocations.set(header[1]!, current);
			continue;
		}
		const match = /^([0-9a-f]{16}) (R_X86_64_\w+)\s+(\S+?)(?:([+-])0x([0-9a-f]+))?$/.exec(
			line,
		);
		if (!match || !current) continue;
		const magnitude = match[5] ? Number.parseInt(match[5], 16) : 0;
		current.push({
			offset: Number.parseInt(match[1]!, 16),
			type: match[2]!,
			symbol: match[3]!,
			addend: match[4] === "-" ? -magnitude : magnitude,
		});
	}
	return relocations;
}

/** Reads an ELF object with llvm-objdump: code in Intel syntax, sections, symbols, relocations. */
export function disassemble(object: Uint8Array): Disassembly {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-x64-objdump-"));
	try {
		const file = path.join(directory, "family.o");
		writeFileSync(file, object);
		const code = objdumpOutput(file, [
			"-d",
			"--x86-asm-syntax=intel",
			"--no-show-raw-insn",
		]);
		const tables = objdumpOutput(file, ["-h", "-t", "-r"]);
		return {
			instructions: parseInstructions(code),
			sections: parseHeaders(tables),
			symbols: parseSymbols(tables),
			relocations: parseRelocations(tables),
		};
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}
