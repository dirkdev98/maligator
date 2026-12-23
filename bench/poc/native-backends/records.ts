import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";

export type Allocation = "linear-scan" | "spill-only";
export type Target = "arm64-macho" | "arm64-macho-baseline" | "arm64-elf" | "x64-elf";
export const targets: ReadonlyArray<Target> = [
	"arm64-macho",
	"arm64-macho-baseline",
	"arm64-elf",
	"x64-elf",
];

export interface Options {
	readonly target: Target;
	readonly minimumOs: string;
	readonly sdk: string;
	readonly allocation?: Allocation;
	readonly preciseRoots: boolean;
	readonly realms: boolean;
}

export function optionName(options: Options): string {
	return [
		options.target,
		options.allocation ?? "default",
		options.preciseRoots ? "precise" : "conservative",
		options.realms ? "realms" : "no-realms",
	].join("/");
}

export function optionSets(
	quick = false,
	x64?: ReadonlyArray<Allocation>,
): Array<Options> {
	return targets.flatMap((target) => {
		const allocations: ReadonlyArray<Allocation | undefined> =
			target === "x64-elf" ? (x64 ?? [undefined]) : ["linear-scan", "spill-only"];
		return (quick ? allocations.slice(0, 1) : allocations).flatMap((allocation) =>
			(quick ? [false] : [false, true]).flatMap((preciseRoots) =>
				(quick ? [false] : [false, true]).map((realms) => ({
					target,
					minimumOs: "15.0",
					sdk: "15.0",
					...(allocation === undefined ? {} : { allocation }),
					preciseRoots,
					realms,
				})),
			),
		);
	});
}

/** A driver-discovered module, before any revision-specific analysis or native lowering. */
export interface FrozenModule {
	readonly id: string;
	readonly text: string;
	readonly role: "entry" | "dependency" | "worker" | "entry-worker" | "pool";
	readonly commonJS?: ReadonlyArray<string>;
	readonly sourceBuiltin?: string;
	readonly imports: ReadonlyArray<{
		readonly specifier: string;
		readonly module: string;
	}>;
}

export interface FrozenWorkload {
	readonly name: string;
	readonly entry: string;
	readonly modules: ReadonlyArray<FrozenModule>;
}

export interface FamilyRecord {
	readonly digest: string;
	readonly objectBytes: number;
	readonly codeBytes: number;
	readonly instructions: number;
}

export interface SetRecord {
	readonly options: Options;
	readonly families: Readonly<Record<string, FamilyRecord>>;
}

export interface Recording {
	readonly schema: 1;
	readonly compiler: string;
	readonly sources: {
		readonly revision: string;
		readonly digest: string;
		readonly workloads: Readonly<Record<string, string>>;
	};
	readonly optionsDigest: string;
	readonly sets: Readonly<Record<string, SetRecord>>;
}

export const digest = (data: string | Uint8Array) =>
	createHash("sha256").update(data).digest("hex");

export function writeJson(file: string, value: unknown): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, `${JSON.stringify(value)}\n`);
}

export function readRecording(file: string): Recording {
	const recording = JSON.parse(readFileSync(file, "utf8")) as Recording;
	if (recording.schema !== 1) throw new Error(`${file}: unsupported recording schema`);
	return recording;
}

export function compare(
	baseline: Recording,
	candidate: Recording,
	allowed: ReadonlyArray<string>,
): { errors: Array<string>; changed: Array<string>; compared: number } {
	const errors: Array<string> = [];
	const changed: Array<string> = [];
	if (baseline.sources.digest !== candidate.sources.digest)
		errors.push("source digests differ");
	if (baseline.optionsDigest !== candidate.optionsDigest)
		errors.push("option digests differ");
	let compared = 0;
	if (errors.length > 0) return { errors, changed, compared };
	const unused = new Set(allowed);
	for (const set of new Set([
		...Object.keys(baseline.sets),
		...Object.keys(candidate.sets),
	])) {
		const before = baseline.sets[set];
		const after = candidate.sets[set];
		if (before === undefined || after === undefined) {
			errors.push(`${set}: ${after === undefined ? "missing" : "extra"} option set`);
			continue;
		}
		for (const name of new Set([
			...Object.keys(before.families),
			...Object.keys(after.families),
		])) {
			const left = before.families[name];
			const right = after.families[name];
			const subject = `${set} ${name}`;
			if (left === undefined) errors.push(`${subject}: extra family`);
			else if (right === undefined) errors.push(`${subject}: missing family`);
			else {
				compared++;
				if (left.digest !== right.digest || left.objectBytes !== right.objectBytes) {
					changed.push(subject);
					unused.delete(name);
					if (!allowed.includes(name)) errors.push(`${subject}: object changed`);
				}
			}
		}
	}
	for (const name of unused) errors.push(`stale allow entry: ${name}`);
	return { errors, changed, compared };
}
