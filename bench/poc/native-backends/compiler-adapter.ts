import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DefinitionField } from "../../../src/compiler/abi.ts";
import { emitFamily } from "../../../src/compiler/compile.ts";
import type { EmittedFamily, TargetOptions } from "../../../src/compiler/compile.ts";
import {
	familyInputs,
	localInputs,
	needsProgramFacts,
	resolvedInputs,
	solveProgram,
} from "../../../src/compiler/facts.ts";
import { analyzeModule } from "../../../src/compiler/source.ts";
import { decode } from "../../../src/compiler/x64/assembler.ts";
import type { FamilyRecord, FrozenWorkload, Options } from "./records.ts";

const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

function targetFor(options: Options): TargetOptions {
	const features = {
		...(options.allocation === undefined ? {} : { allocation: options.allocation }),
		...(options.preciseRoots ? { preciseRoots: true as const } : {}),
		...(options.realms ? { realms: true as const } : {}),
	};
	if (options.target === "x64-elf") {
		if (options.allocation !== undefined)
			throw new Error("this x64 backend has no allocation mode");
		return { arch: "x86-64", sse41: false, ...features };
	}
	if (options.target === "arm64-elf")
		return { arch: "arm64", format: "elf", ...features };
	return {
		arch: "arm64",
		format: "macho",
		baseline: options.target === "arm64-macho-baseline",
		minimumOs: options.minimumOs,
		sdk: options.sdk,
		...features,
	};
}

function count({ object, text, origin }: EmittedFamily, target: Options["target"]) {
	const view = new DataView(object.buffer, object.byteOffset, object.byteLength);
	let codeBytes = view.getUint32(
		origin - DefinitionField.line + DefinitionField.positions,
		true,
	);
	if (target !== "x64-elf") return { codeBytes, instructions: codeBytes / 4 };
	const code = text.subarray(0, codeBytes);
	let instructions = 0;
	let at = 0;
	while (at < codeBytes) {
		// The verifier reserves trailing int3 bytes for alignment before the position table.
		if (
			text[at] === 0xcc &&
			codeBytes - at < 8 &&
			text.subarray(at, codeBytes).every((byte) => byte === 0xcc)
		) {
			codeBytes = at;
			break;
		}
		at += decode(code, at).length;
		instructions++;
	}
	return { codeBytes, instructions };
}

export interface CompileResult {
	readonly families: number;
	readonly retired: number;
	readonly emitted: number;
	readonly codeBytes: number;
	readonly wallMs: number;
	readonly checksum: string;
	readonly objects: Readonly<Record<string, FamilyRecord>>;
}

/** Runs in the revision being measured, with its own compiler, verifier, and instruction decoder. */
export function compile(
	input: string,
	options: Options,
	readCounter?: () => number,
): CompileResult {
	const workloads = JSON.parse(readFileSync(input, "utf8")) as Array<FrozenWorkload>;
	const target = targetFor(options);
	const objects: Record<string, FamilyRecord> = {};
	const checksum = createHash("sha256");
	let retired = 0;
	let emitted = 0;
	let codeBytes = 0;
	let wallMs = 0;
	let families = 0;
	for (const workload of workloads) {
		const modules = workload.modules.map((source) =>
			analyzeModule(source.id, source.role, source.text, {
				digest,
				...(source.commonJS === undefined ? {} : { commonJS: source.commonJS }),
				...(source.sourceBuiltin === undefined
					? {}
					: { sourceBuiltin: source.sourceBuiltin }),
			}),
		);
		const outlines = new Map(modules.map(({ outline }) => [outline.id, outline]));
		const imports = new Map(
			workload.modules.map((source) => [
				source.id,
				new Map(source.imports.map(({ specifier, module }) => [specifier, module])),
			]),
		);
		const program = solveProgram(workload.entry, outlines, (id, specifier) =>
			imports.get(id)?.get(specifier),
		);
		const scope = {
			exportsOf: (id: string) => outlines.get(id)?.exports,
			resolve: program.resolve,
			cyclic: program.cyclic,
			outlineOf: (id: string) => outlines.get(id),
		};
		const factOf = (binding: string) => {
			const fact = program.constants.values.get(binding);
			return fact?.kind === "unknown" ? undefined : fact;
		};
		for (const module of modules) {
			const { outline } = module;
			for (const family of outline.families) {
				let inputs;
				if (!needsProgramFacts(outline, family))
					inputs = localInputs(outline, family, undefined, undefined, options.realms);
				else {
					inputs = familyInputs(program, outline, family);
					if (options.realms) {
						const { targets, numbers } = resolvedInputs(
							scope,
							outline,
							family,
							factOf,
							undefined,
							true,
						);
						inputs = { ...inputs, targets, numbers };
					}
				}
				const started = performance.now();
				const before = readCounter?.() ?? 0;
				const output = emitFamily(module, family.name, inputs, target);
				if (readCounter !== undefined) retired += readCounter() - before;
				wallMs += performance.now() - started;
				const size = count(output, options.target);
				const id = `${workload.name}:${outline.id}#${family.name}`;
				const sha = digest(output.object);
				checksum.update(JSON.stringify([id, sha]));
				if (readCounter === undefined) {
					if (Object.hasOwn(objects, id)) throw new Error(`duplicate family ${id}`);
					objects[id] = { digest: sha, objectBytes: output.object.length, ...size };
				}
				families++;
				emitted += size.instructions;
				codeBytes += size.codeBytes;
			}
		}
	}
	if (
		families === 0 ||
		(readCounter !== undefined && (!(retired > 0) || !Number.isSafeInteger(retired)))
	)
		throw new Error(
			`invalid compile sample: ${families} families, ${retired} retired instructions`,
		);
	return {
		families,
		retired,
		emitted,
		codeBytes,
		wallMs,
		checksum: checksum.digest("hex"),
		objects,
	};
}
