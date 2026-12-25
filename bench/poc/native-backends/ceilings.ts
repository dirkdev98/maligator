import { readFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { emitFamily } from "../../../src/compiler/compile.ts";
import { registerPool } from "../../../src/compiler/regalloc.ts";
import { x64Elf } from "../../../src/compiler/x64/target.ts";
import { treeIdentity } from "../selfhost/matrix.ts";
import { count, frozenFamilies, targetFor } from "./compiler-adapter.ts";
import type { FrozenWorkload, Options } from "./records.ts";
import { writeJson } from "./records.ts";
import { freeze, repositoryOption, resultsDirectory, scratch } from "./setup.ts";
import { addCeilings, emptyCeilings, measureX64 } from "./x64-code.ts";

const usage = `Usage: node bench/poc/native-backends/ceilings.ts [--quick]
  [--repository <git repository>] [--out <report.json>]`;
const { values } = parseArgs({
	options: {
		help: { type: "boolean", short: "h" },
		quick: { type: "boolean" },
		repository: { type: "string" },
		out: { type: "string" },
	},
});
if (values.help) {
	console.log(usage);
	process.exit(0);
}

const options = (
	target: Options["target"],
	allocation: Options["allocation"] = "linear-scan",
): Options => ({
	target,
	allocation,
	minimumOs: "15.0",
	sdk: "15.0",
	preciseRoots: false,
	realms: false,
});

/** Loads and stores of an ARM64 function that address its frame, one per register moved. */
function arm64Frame(code: Uint8Array) {
	const view = new DataView(code.buffer, code.byteOffset, code.byteLength);
	let loads = 0;
	let stores = 0;
	for (let at = 0; at < code.length; at += 4) {
		const word = view.getUint32(at, true);
		if (((word >>> 5) & 31) !== 31) continue;
		const single = word & 0xffc00000;
		if (single === (0xf9400000 | 0) || single === (0xfd400000 | 0)) loads++;
		else if (single === (0xf9000000 | 0) || single === (0xfd000000 | 0)) stores++;
		// The load bit of a pair; its other forms move SP, as a prologue does.
		else if (
			(word & 0x3e000000) === 0x28000000 &&
			((word >>> 30) & 1) + ((word >>> 26) & 1) > 0
		) {
			if ((word >>> 22) & 1) loads += 2;
			else stores += 2;
		}
	}
	return { loads, stores };
}

const callSaved = [12, 13, 14, 15];
const x64Variants = [
	{ name: "x64", options: options("x64-elf"), registers: 4 },
	{ name: "x64 with 3 kept registers", options: options("x64-elf"), registers: 3 },
	{ name: "x64 with 2 kept registers", options: options("x64-elf"), registers: 2 },
	{ name: "x64 spill-only", options: options("x64-elf", "spill-only"), registers: 4 },
] as const;

await scratch(async (directory) => {
	const { input, identity } = freeze(
		directory,
		repositoryOption(values.repository),
		values.quick ? "quick" : "full",
	);
	const workloads = JSON.parse(readFileSync(input, "utf8")) as Array<FrozenWorkload>;
	const report: Record<string, Record<string, unknown>> = {};
	const file = path.resolve(values.out ?? path.join(resultsDirectory, "ceilings.json"));
	for (const workload of workloads) {
		const rows: Record<string, unknown> = {};
		report[workload.name] = rows;
		const table: Record<string, Record<string, number>> = {};
		for (const variant of x64Variants) {
			const total = emptyCeilings();
			let families = 0;
			const registers = x64Elf.registers as { general: typeof x64Elf.registers.general };
			const pool = registers.general;
			// Taking registers away shows what each is worth, which bounds what one more adds.
			registers.general = registerPool([], callSaved.slice(0, variant.registers));
			try {
				for (const { module, family, inputs } of frozenFamilies(workload, false)) {
					const output = emitFamily(module, family, inputs, targetFor(variant.options));
					const { codeBytes, instructions } = count(output, "x64-elf");
					const part = measureX64(output.text.subarray(0, codeBytes));
					if (part.instructions !== instructions)
						throw new Error(`${workload.name} ${family}: instruction counts differ`);
					addCeilings(total, part);
					families++;
				}
			} finally {
				registers.general = pool;
			}
			rows[variant.name] = { families, ...total };
			table[variant.name] = {
				families,
				instructions: total.instructions,
				codeBytes: total.codeBytes,
				frameLoads: total.frame.loads,
				frameStores: total.frame.stores,
			};
		}
		const arm64 = { families: 0, instructions: 0, codeBytes: 0, loads: 0, stores: 0 };
		for (const { module, family, inputs } of frozenFamilies(workload, false)) {
			const output = emitFamily(module, family, inputs, targetFor(options("arm64-elf")));
			const { codeBytes, instructions } = count(output, "arm64-elf");
			const { loads, stores } = arm64Frame(output.text.subarray(0, codeBytes));
			arm64.families++;
			arm64.instructions += instructions;
			arm64.codeBytes += codeBytes;
			arm64.loads += loads;
			arm64.stores += stores;
		}
		rows.arm64 = arm64;
		table.arm64 = {
			families: arm64.families,
			instructions: arm64.instructions,
			codeBytes: arm64.codeBytes,
			frameLoads: arm64.loads,
			frameStores: arm64.stores,
		};
		console.log(`\n${workload.name}`);
		console.table(table);
		const { memoryOperands, branches, frame, vm } = rows.x64 as ReturnType<
			typeof emptyCeilings
		>;
		console.log(JSON.stringify({ memoryOperands, branches, frame, vm }, null, "\t"));
	}
	writeJson(file, {
		schema: 1,
		compiler: treeIdentity(path.resolve(import.meta.dirname, "../../..")).sha256,
		sources: identity,
		workloads: report,
	});
	console.log(`report: ${file}`);
});
