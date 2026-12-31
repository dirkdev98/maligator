import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { VM_ADDRESS_LOW, VM_WORDS, VM_WORDS_OFFSET } from "../../src/compiler/abi.ts";
import type { Relocation } from "../../src/compiler/arm64/assembler.ts";
import { elfSymbol, EM_AARCH64, writeElfObject } from "../../src/compiler/elf.ts";
import type { MachineCode } from "../../src/compiler/machine.ts";
import { writeObject } from "../../src/compiler/macho.ts";
import type { X64Relocation } from "../../src/compiler/x64/assembler.ts";

export type Architecture = "x64" | "arm64";
interface Address {
	readonly address: number;
	readonly sameIndexScale?: 1 | 2 | 4 | 8;
}
export type Word = bigint | "nan" | Address | { readonly low32: bigint };
export interface Probe {
	readonly name: string;
	readonly code: MachineCode<Relocation | X64Relocation>;
	readonly input: ReadonlyArray<Word>;
	readonly output: ReadonlyArray<Word | undefined>;
	readonly memory: ReadonlyMap<number, Word>;
	readonly initialMemory: ReadonlyMap<number, bigint>;
}

/**
 * Where the memory of a probe has a VM, of which only the words that code reads are filled in.
 * That memory is mapped where the VM's address has the low half that every VM has, so this is a
 * whole number of pages.
 */
export const PROBE_VM = { address: 16384 } satisfies Word;

const width = { x64: { gp: 16, fp: 16 }, arm64: { gp: 31, fp: 32 } } as const;

export function registers(arch: Architecture): { gp: number; fp: number } {
	return width[arch];
}

const X64_GPRS = [
	"rax",
	"rcx",
	"rdx",
	"rbx",
	"rsp",
	"rbp",
	"rsi",
	"rdi",
	"r8",
	"r9",
	"r10",
	"r11",
	"r12",
	"r13",
	"r14",
	"r15",
];

const x64Wrapper = () => `
.text
.globl run_probe
run_probe:
  push %rbp
  push %rbx
  push %r12
  push %r13
  push %r14
  push %r15
  sub $56,%rsp
  mov %rdi,16(%rsp)
  mov %rdx,24(%rsp)
  movabs $0x1234567887654321,%rax
  mov %rax,0(%rsp)
  movabs $0x8765432112345678,%rax
  mov %rax,8(%rsp)
  ${Array.from({ length: 16 }, (_, r) => `movq ${8 * (16 + r)}(%rsi),%xmm${r}`).join("\n  ")}
  ${X64_GPRS.map((r, i) => (r === "rsp" || r === "rsi" ? "" : `mov ${i * 8}(%rsi),%${r}`)).join("\n  ")}
  mov 48(%rsi),%rsi
  call *16(%rsp)
  mov %rsi,32(%rsp)
  mov 24(%rsp),%rsi
  ${X64_GPRS.map((r, i) => (r === "rsp" || r === "rsi" ? "" : `mov %${r},${i * 8}(%rsi)`)).join("\n  ")}
  mov 32(%rsp),%rax
  mov %rax,48(%rsi)
  ${Array.from({ length: 16 }, (_, r) => `movq %xmm${r},${8 * (16 + r)}(%rsi)`).join("\n  ")}
  add $56,%rsp
  pop %r15
  pop %r14
  pop %r13
  pop %r12
  pop %rbx
  pop %rbp
  ret

.globl contract_args
contract_args:
  lea 8(%rsp),%rax
  and $15,%eax
  or %rdi,%rax
  xor %rsi,%rax
  xor %rdx,%rax
  xor %rcx,%rax
  xor %r8,%rax
  xor %r9,%rax
  xor 8(%rsp),%rax
  rol $1,%rax
  xor 16(%rsp),%rax
  ret

.globl contract_register_args
contract_register_args:
  lea 8(%rsp),%rax
  and $15,%eax
  or %rdi,%rax
  xor %rsi,%rax
  xor %rdx,%rax
  xor %rcx,%rax
  xor %r8,%rax
  xor %r9,%rax
  ret

.section .note.GNU-stack,"",@progbits
`;

const armWrapper = (prefix: string) => `
.text
.globl ${prefix}run_probe
.p2align 2
${prefix}run_probe:
  stp x29,x30,[sp,#-176]!
  ${Array.from({ length: 5 }, (_, i) => `stp x${19 + 2 * i},x${20 + 2 * i},[sp,#${16 + i * 16}]`).join("\n  ")}
  ${Array.from({ length: 4 }, (_, i) => `stp d${8 + 2 * i},d${9 + 2 * i},[sp,#${96 + i * 16}]`).join("\n  ")}
  stp x0,x2,[sp,#160]
  ${Array.from({ length: 32 }, (_, i) => `ldr d${i},[x1,#${8 * (31 + i)}]`).join("\n  ")}
  ${Array.from({ length: 30 }, (_, i) => (i === 1 || i === 18 ? "" : `ldr x${i},[x1,#${i * 8}]`)).join("\n  ")}
  ldr x1,[x1,#8]
  ldr x30,[sp,#160]
  blr x30
  ldr x30,[sp,#168]
  ${Array.from({ length: 30 }, (_, i) => (i === 18 ? "" : `str x${i},[x30,#${i * 8}]`)).join("\n  ")}
  ${Array.from({ length: 32 }, (_, i) => `str d${i},[x30,#${8 * (31 + i)}]`).join("\n  ")}
  ${Array.from({ length: 4 }, (_, i) => `ldp d${8 + 2 * i},d${9 + 2 * i},[sp,#${96 + i * 16}]`).join("\n  ")}
  ${Array.from({ length: 5 }, (_, i) => `ldp x${19 + 2 * i},x${20 + 2 * i},[sp,#${16 + i * 16}]`).join("\n  ")}
  ldp x29,x30,[sp],#176
  ret

.globl ${prefix}contract_args
${prefix}contract_args:
  mov x16,sp
  and x16,x16,#15
  orr x0,x0,x16
  eor x0,x0,x1
  eor x0,x0,x2
  eor x0,x0,x3
  eor x0,x0,x4
  eor x0,x0,x5
  eor x0,x0,x6
  ror x0,x0,#63
  eor x0,x0,x7
  ret

.globl ${prefix}contract_register_args
${prefix}contract_register_args:
  mov x16,sp
  and x16,x16,#15
  orr x0,x0,x16
  eor x0,x0,x1
  eor x0,x0,x2
  eor x0,x0,x3
  eor x0,x0,x4
  eor x0,x0,x5
  ret
`;

function object(
	arch: Architecture,
	probes: ReadonlyArray<Probe>,
	macho: boolean,
): Uint8Array {
	const relocations: Array<Relocation | X64Relocation> = [];
	const chunks: Array<Uint8Array> = [];
	let offset = 0;
	const symbols = probes.map(({ code }, index) => {
		const symbol = {
			name: `probe_${index}`,
			section: "text" as const,
			size: code.code.length,
			offset,
		};
		chunks.push(code.code);
		for (const relocation of code.relocations)
			relocations.push({
				...relocation,
				symbol: macho ? relocation.symbol : elfSymbol(relocation.symbol),
				offset: offset + relocation.offset,
			});
		offset += code.code.length;
		return symbol;
	});
	const bytes = Buffer.concat(chunks);
	if (arch === "x64")
		return writeElfObject({
			text: { bytes, relocations: relocations as Array<X64Relocation> },
			symbols,
		}).bytes;
	const text = { bytes, relocations: relocations as Array<Relocation> };
	if (!macho)
		return writeElfObject({
			machine: EM_AARCH64,
			text: {
				bytes,
				relocations: text.relocations.map((relocation) => ({ ...relocation, addend: 0 })),
			},
			symbols,
		}).bytes;
	return writeObject({
		text: { segment: "__TEXT", name: "__text", ...text },
		symbols: symbols.map((symbol) => ({ ...symbol, name: `_${symbol.name}` })),
		minimumOs: "14.0",
		sdk: "14.0",
	}).bytes;
}

function word(value: Word): string {
	if (typeof value === "bigint") return `0x${BigInt.asUintN(64, value).toString(16)}ULL`;
	if (typeof value === "object" && "address" in value) {
		const address = `((uintptr_t)memory + (${value.address}))`;
		const scale = value.sameIndexScale;
		if (scale === undefined) return address;
		if (scale === 1) return `(${address} - ((uint32_t)${address} / 2))`;
		// If base and index share a register, r + scale * uint32(r) has
		// to be the address. Invert the odd multiplier in the low word.
		const divisor = BigInt(scale + 1);
		let inverse = 1n;
		for (let i = 0; i < 5; i++)
			inverse = BigInt.asUintN(32, inverse * (2n - divisor * inverse));
		return `(${address} - ${scale}ULL * (uint32_t)(${address} * ${inverse}ULL))`;
	}
	throw new Error("Unspecified bits in probe input");
}

const bytes = new DataView(new ArrayBuffer(8));
function checkWord(actual: bigint, expected: Word, base: bigint, context: string): void {
	if (expected === "nan") {
		bytes.setBigUint64(0, actual, true);
		expect(Number.isNaN(bytes.getFloat64(0, true)), context).toBe(true);
		return;
	}
	let want: bigint;
	if (typeof expected === "bigint") want = BigInt.asUintN(64, expected);
	else if ("low32" in expected) {
		actual = BigInt.asUintN(32, actual);
		want = BigInt.asUintN(32, expected.low32);
	} else {
		want = base + BigInt(expected.address);
		if (expected.sameIndexScale === 1) want -= BigInt.asUintN(32, want) >> 1n;
		else if (expected.sameIndexScale !== undefined) {
			const scale = BigInt(expected.sameIndexScale);
			const divisor = scale + 1n;
			const lowAddress = BigInt.asUintN(32, want);
			// Add a multiple of 2^32 so ordinary division gives the
			// unsigned index whose scaled address wraps to lowAddress.
			let extended = lowAddress;
			while (extended % divisor !== 0n) extended += 2n ** 32n;
			want = BigInt.asUintN(64, want - scale * (extended / divisor));
		}
	}
	want = BigInt.asUintN(64, want);
	if (actual !== want) expect(actual.toString(16), context).toBe(want.toString(16));
}

function run(
	command: string,
	args: ReadonlyArray<string>,
	cwd: string,
	describeProgress?: (bytesWritten: number) => string,
): Buffer {
	const result = spawnSync(command, args, { cwd, maxBuffer: 64 * 1024 * 1024 });
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(
			`${command} ${args.join(" ")} exited ${String(result.status ?? result.signal)}${describeProgress?.(result.stdout.length) ?? ""}\n${result.stderr.toString("utf8")}`,
		);
	return result.stdout;
}

export function executeProbes(arch: Architecture, probes: ReadonlyArray<Probe>): void {
	const root = mkdtempSync(join(tmpdir(), "mal-machine-contract-"));
	try {
		const { gp, fp } = registers(arch);
		const windows = [
			...new Set(
				probes.flatMap((probe) => [
					...probe.memory.keys(),
					...probe.initialMemory.keys(),
				]),
			),
		];
		const initialData = 0x9d9d_9d9d_9d9d_9d9dn;
		const memoryWidth = Math.max(1, windows.length);
		const fixtures = probes.map((probe, index) => {
			const registers = probe.input
				.map((value) =>
					typeof value === "object" && "address" in value ? "0" : word(value),
				)
				.join(",");
			const memory = windows
				.map((address) => word(probe.initialMemory.get(address) ?? initialData))
				.join(",");
			return `{probe_${index}, {${registers}}, {${memory || "0"}}},`;
		});
		const dynamicInputs = probes.flatMap((probe, index) => {
			const writes = probe.input.flatMap((value, register) =>
				typeof value === "object" && "address" in value
					? [`input[${register}] = ${word(value)};`]
					: [],
			);
			return writes.length === 0 ? [] : [`case ${index}: ${writes.join(" ")} break;`];
		});
		writeFileSync(
			join(root, "probe.c"),
			`
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/mman.h>
unsigned char *memory;
static unsigned char *map_memory(void) {
  const size_t size = ${PROBE_VM.address + VM_WORDS_OFFSET + 8 * VM_WORDS.length};
  for (uint64_t high = 2; high < 0x7000; high++) {
    void *wanted = (void *)(uintptr_t)((high << 32 | ${VM_ADDRESS_LOW}u) - ${PROBE_VM.address});
    void *mapped = mmap(wanted, size, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
    if (mapped == wanted) return mapped;
    if (mapped != MAP_FAILED) munmap(mapped, size);
  }
  return 0;
}
static const uint64_t vm_words[] = {${VM_WORDS.map(word).join(",")}};
void run_probe(void (*code)(void), const uint64_t *, uint64_t *);
${probes.map((_, i) => `void probe_${i}(void);`).join("\n")}
static const struct {
  void (*code)(void);
  uint64_t registers[${gp + fp}];
  uint64_t memory[${memoryWidth}];
} fixtures[] = {
${fixtures.join("\n")}
};
int main(void) {
  memory = map_memory();
  if (!memory) return 1;
  uint64_t address = (uintptr_t)memory;
  uint64_t output[${gp + fp}] = {0};
  memcpy(memory + ${PROBE_VM.address + VM_WORDS_OFFSET}, vm_words, sizeof(vm_words));
  fwrite(&address, 8, 1, stdout);
  fflush(stdout);
  for (size_t i = 0; i < sizeof(fixtures)/sizeof(*fixtures); i++) {
    uint64_t input[${gp + fp}];
    memcpy(input, fixtures[i].registers, sizeof(input));
    switch (i) {
      ${dynamicInputs.join("\n      ")}
    }
    ${windows.map((offset, index) => `memcpy(memory+${offset}, &fixtures[i].memory[${index}], 8);`).join("\n    ")}
    run_probe(fixtures[i].code, input, output);
    fwrite(output, 8, ${gp + fp}, stdout);
    ${windows.map((offset) => `fwrite(memory+${offset}, 8, 1, stdout);`).join("\n    ")}
    fflush(stdout);
  }
  return ferror(stdout);
}
`,
		);
		const macho = arch === "arm64" && process.platform === "darwin";
		writeFileSync(
			join(root, "wrapper.S"),
			arch === "x64" ? x64Wrapper() : armWrapper(macho ? "_" : ""),
		);
		writeFileSync(join(root, "probe.o"), object(arch, probes, macho));

		const link = ["-O0", "probe.c", "wrapper.S", "probe.o", "-o", "probe"];
		const docker =
			arch === "x64" && (process.platform !== "linux" || process.arch !== "x64");
		if (docker)
			run(
				process.env.MAL_MACHINE_ZIG ?? "zig",
				["cc", "-target", "x86_64-linux-musl", "-static", ...link],
				root,
			);
		else run(process.env.CC ?? "cc", link, root);
		const recordSize = 8 * (gp + fp + windows.length);
		const describeProgress = (bytesWritten: number) => {
			const completed = Math.floor((bytesWritten - 8) / recordSize);
			const next = probes[completed];
			return next === undefined ? "" : ` in ${next.name}`;
		};
		const result = docker
			? run(
					"docker",
					[
						"run",
						"--rm",
						"--platform",
						"linux/amd64",
						"-v",
						`${root}:/probe:ro`,
						process.env.MAL_MACHINE_DOCKER_IMAGE ?? "amd64/ubuntu:24.04",
						"/probe/probe",
					],
					root,
					describeProgress,
				)
			: run(join(root, "probe"), [], root, describeProgress);
		expect(result.length).toBe(8 * (1 + probes.length * (gp + fp + windows.length)));
		const base = result.readBigUInt64LE(0);
		let at = 8;
		for (const probe of probes) {
			for (let r = 0; r < gp + fp; r++, at += 8) {
				const wanted = probe.output[r];
				if (wanted !== undefined)
					checkWord(
						result.readBigUInt64LE(at),
						wanted,
						base,
						`${probe.name} ${r < gp ? `GP${r}` : `FP${r - gp}`}`,
					);
			}
			for (const address of windows) {
				checkWord(
					result.readBigUInt64LE(at),
					probe.memory.get(address) ??
						probe.initialMemory.get(address) ??
						0x9d9d_9d9d_9d9d_9d9dn,
					base,
					`${probe.name} memory+${address}`,
				);
				at += 8;
			}
		}
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
}
