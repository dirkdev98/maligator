import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
	HELPERS,
	KEEP_DOUBLE,
	KEEP_GENERAL,
	keptEntry,
	SHARED_CODE,
} from "../../src/compiler/abi.ts";
import { ElfTables } from "../../src/compiler/elf.ts";
import {
	NATIVE_RUNTIME_ENTRIES,
	RUNTIME,
} from "../../src/compiler/runtime-operations.ts";
import type { PackTarget } from "../../src/driver/pack.ts";
import { compilerAbiAssertions } from "../../src/runtime-pack/compiler-abi.ts";

type Helper = keyof typeof HELPERS;
const privateHelpers = ["getFixed", "getNamed", "throw"] as const;
type PrivateHelper = (typeof privateHelpers)[number];
export type HelperCounter =
	| Helper
	| `runtime.${(typeof RUNTIME)[number]["name"]}`
	| `private.${PrivateHelper}`;

const helpers = Object.entries(HELPERS);
const dispatchCounters = RUNTIME.map(({ name }) => `runtime.${name}`);
const privateCounters = privateHelpers.map((name) => `private.${name}`);
const names = [...helpers.map(([name]) => name), ...dispatchCounters, ...privateCounters];
const base = "mal_test_helper_counts";
const marker = "mal-helper-count";
type CounterMode = "ordinary" | "private" | "poll";
const isMachO = (target: PackTarget) => target === "aarch64-apple-darwin";
const wrapped = (symbol: string, prefix: string) => symbol.replace("mal_poc_", prefix);

/** What generated code calls for a helper. `preserving` entries change no register that their caller keeps a value in. */
const entriesOf = (helper: string): Array<{ symbol: string; preserving: boolean }> =>
	helper === HELPERS.runtime
		? [...NATIVE_RUNTIME_ENTRIES.keys()].map((symbol) => ({ symbol, preserving: false }))
		: [
				helper,
				keptEntry(helper, KEEP_GENERAL),
				keptEntry(helper, KEEP_DOUBLE),
				helper === HELPERS.callDispatched ? SHARED_CODE.dispatch : undefined,
			]
				.filter((symbol): symbol is string => symbol !== undefined)
				.map((symbol) => ({ symbol, preserving: symbol !== helper }));

function machSymbolNames(object: Uint8Array): Uint8Array {
	const view = new DataView(object.buffer, object.byteOffset, object.byteLength);
	const u32 = (at: number) => view.getUint32(at, true);
	const commandsEnd = 32 + u32(20);
	for (let at = 32; at < commandsEnd; at += u32(at + 4)) {
		if (u32(at) !== 2) continue; // LC_SYMTAB
		const offset = u32(at + 16);
		return object.subarray(offset, offset + u32(at + 20));
	}
	throw new Error("generated Mach-O has no symbol table");
}

function elfSymbolNames(object: Uint8Array): Uint8Array {
	const elf = new ElfTables(object);
	const symtab = elf.sections.find(({ name }) => name === ".symtab");
	const names = symtab === undefined ? undefined : elf.sections[symtab.link];
	if (names === undefined) throw new Error("generated ELF has no symbol string table");
	return elf.content(names);
}

/** Renames generated helper imports in place. The equal-length names leave relocations intact. */
export function redirectHelpers(
	object: Uint8Array,
	target: PackTarget,
	mode: CounterMode,
): Uint8Array {
	const macho = isMachO(target);
	const symbols = macho ? machSymbolNames(object) : elfSymbolNames(object);
	const redirects = new Map(
		helpers.flatMap(([helper, symbol]) => {
			const prefix =
				mode === "poll" && helper === "getNamed"
					? "ask_poc_"
					: mode === "private" && privateHelpers.some((one) => one === helper)
						? "prv_poc_"
						: "tst_poc_";
			return entriesOf(symbol).map((entry) => {
				const name = macho ? entry.symbol : entry.symbol.slice(1);
				return [name, Buffer.from(wrapped(name, prefix))] as const;
			});
		}),
	);
	const source = Buffer.from(symbols.buffer, symbols.byteOffset, symbols.byteLength);
	for (let start = 0; start < source.length;) {
		const end = source.indexOf(0, start);
		if (end === -1) throw new Error("unterminated name in the generated symbol table");
		const replacement = redirects.get(source.toString("utf8", start, end));
		if (replacement !== undefined) source.set(replacement, start);
		start = end + 1;
	}
	return object;
}

/** The registers that a call may change and that hold no argument of any helper. */
const LOST_IN_CALLS = {
	arm64: { general: range(8, 16), double: range(16, 32) },
	x64: { general: ["rax", "r10", "r11"], double: range(5, 12) },
};
/** The argument registers a helper with only the VM as its argument does not take. */
const UNUSED_BY_ENTER = {
	arm64: { general: range(1, 8), double: range(0, 8) },
	x64: { general: ["rsi", "rdx", "rcx", "r8", "r9"], double: range(0, 5) },
};

function range(from: number, to: number): Array<number> {
	return Array.from({ length: to - from }, (_, index) => from + index);
}

/**
 * Overwrites registers whose values a call may lose, since a helper that happens to leave
 * one alone hides a value its caller should have saved.
 */
function overwrite(target: "arm64" | "x64", registers: typeof LOST_IN_CALLS) {
	const { general, double } = registers[target];
	return target === "x64"
		? [
				...double.map((register) => `pcmpeqd %xmm${register}, %xmm${register}`),
				...general.map((register) => `movq $-1, %${register}`),
			]
		: [
				...double.map((register) => `movi d${register}, #0xffffffffffffffff`),
				...general.map((register) => `mov x${register}, #-1`),
			];
}

/** Tail trampolines preserve the helper's arguments, return address and stack alignment. */
export function helperCountObjects(directory: string, target: PackTarget): Array<string> {
	const macho = isMachO(target);
	const asm = path.join(directory, "count.S");
	const c = path.join(directory, "counts.c");
	const prefix = macho ? "_" : "";
	const table = prefix + base;
	const page = macho ? `${table}@PAGE` : table;
	const pageOffset = macho ? `${table}@PAGEOFF` : `:lo12:${table}`;
	const runtimeCounts = helpers.length * 8;
	const trampolines = [
		...helpers.map(([name, symbol], index) => ({
			name,
			symbol,
			index,
			prefix: "tst_poc_",
		})),
		...privateHelpers.map((name, at) => ({
			name,
			symbol: HELPERS[name],
			index: helpers.length + dispatchCounters.length + at,
			prefix: "prv_poc_",
		})),
	];
	writeFileSync(
		asm,
		[
			".text",
			...trampolines.flatMap(({ name, symbol: machSymbol, index, prefix }) =>
				entriesOf(machSymbol).map(({ symbol: entrySymbol, preserving }) => {
					const symbol = macho ? entrySymbol : entrySymbol.slice(1);
					const entry = wrapped(symbol, prefix);
					const offset = index * 8;
					const machine = target === "x86_64-unknown-linux-gnu" ? "x64" : "arm64";
					const lost = preserving
						? []
						: [
								...overwrite(machine, LOST_IN_CALLS),
								...(name === "enter" ? overwrite(machine, UNUSED_BY_ENTER) : []),
							];
					const increment =
						machine === "x64"
							? [
									`incq ${table}+${offset}(%rip)`,
									...(name === "runtime"
										? [
												`leaq ${table}+${runtimeCounts}(%rip), %r11`,
												"movl %esi, %r10d",
												"incq (%r11,%r10,8)",
											]
										: []),
									...lost,
									`jmp ${symbol}`,
								]
							: [
									`adrp x16, ${page}`,
									`add x16, x16, ${pageOffset}`,
									`ldr x17, [x16, #${offset}]`,
									"add x17, x17, #1",
									`str x17, [x16, #${offset}]`,
									...(name === "runtime"
										? [
												`add x16, x16, #${runtimeCounts}`,
												"add x16, x16, w1, uxtw #3",
												"ldr x17, [x16]",
												"add x17, x17, #1",
												"str x17, [x16]",
											]
										: []),
									...lost,
									`b ${symbol}`,
								];
					return [`.globl ${entry}`, `${entry}:`, ...increment].join("\n");
				}),
			),
			...(macho
				? [".subsections_via_symbols"]
				: ['.section .note.GNU-stack,"",@progbits']),
			"",
		].join("\n"),
	);
	const abi = compilerAbiAssertions(
		readFileSync(new URL("../../runtime/pack/mal_poc.h", import.meta.url), "utf8"),
	);
	const shims = abi
		.split("\n")
		.filter((line) => /^#define MAL_POC_KEPT_(?:ARM64|X64)_/.test(line));
	const kept = new URL("../../runtime/pack/pack_kept.h", import.meta.url).pathname;
	writeFileSync(
		c,
		`/* The measured programs run on the isolate's main thread. */
unsigned long long ${base}[${names.length}];
static const char *names[] = { ${names.map((name) => JSON.stringify(name)).join(", ")} };
extern int snprintf(char *, __SIZE_TYPE__, const char *, ...);
extern __PTRDIFF_TYPE__ write(int, const void *, __SIZE_TYPE__);
extern int atexit(void (*)(void));
extern char *getenv(const char *);
extern void *mal_gc_current_poll_target(void);
extern void mal_gc_request_safepoint(void *);
extern unsigned long long tst_poc_get(void *, unsigned long long, const void *, void *);

/* Request the safepoint after a real helper has returned, so the generated code
 * reaches the next poll with the request still pending. */
unsigned long long ask_poc_get(void *vm, unsigned long long object, const void *name, void *site) {
	unsigned long long result = tst_poc_get(vm, object, name, site);
	if (getenv("MAL_INLINE_TEST_REQUEST_POLL"))
		mal_gc_request_safepoint(mal_gc_current_poll_target());
	return result;
}

${shims.join("\n")}
#define MAL_POC_KEPT_HELPERS(M) M(ask_poc_get, "")
#define MAL_POC_SHARED_CODE(M)
#include "${kept}"

static void report(void) {
	for (unsigned i = 0; i < sizeof(names) / sizeof(*names); ++i) {
		char line[128];
		int size = snprintf(line, sizeof(line), "${marker} %s %llu\\n", names[i], ${base}[i]);
		if (size > 0 && (unsigned)size < sizeof(line)) write(2, line, size);
	}
}
__attribute__((constructor)) static void register_report(void) { atexit(report); }
`,
	);
	return [asm, c].map((source) => {
		const output = `${source}.o`;
		execFileSync(process.env.CC ?? "clang", [
			`--target=${macho ? "arm64-apple-macos15" : target}`,
			"-c",
			source,
			"-o",
			output,
		]);
		return output;
	});
}

export function readHelperCounts(stderr: string): Map<HelperCounter, number> {
	const counts = new Map<HelperCounter, number>();
	for (const match of stderr.matchAll(/^mal-helper-count (\S+) (\d+)$/gm)) {
		counts.set(match[1] as HelperCounter, Number(match[2]));
	}
	if (
		counts.size !== names.length ||
		names.some((name) => !counts.has(name as HelperCounter))
	)
		throw new Error(`missing helper counts:\n${stderr}`);
	return counts;
}
