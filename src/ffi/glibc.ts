import { existsSync } from "node:fs";
import * as path from "node:path";
import type { LinuxPackTarget } from "../driver/pack.ts";
import { elfSymbols } from "../runtime-pack/elf-objects.ts";
import type { SystemDirectories } from "./compiler.ts";
import type { FfiInputs } from "./inputs.ts";
import { recordedAnswer } from "./recorded.ts";

/**
 * The machine's own glibc libraries that `archives` need. A distribution compiles its
 * archives with its own glibc headers, which can name functions that the runtime pack's
 * glibc doesn't have. A program that links one of these libraries starts only with that
 * glibc or a newer one, so an archive that does without them links none.
 */
export function newerGlibc(
	{
		archives,
		glibc,
		target,
		system,
	}: {
		readonly archives: ReadonlyArray<string>;
		/** The files of the runtime pack that a program takes its glibc from. */
		readonly glibc: ReadonlyArray<string>;
		readonly target: LinuxPackTarget;
		readonly system: SystemDirectories;
	},
	inputs: FfiInputs,
): ReadonlyArray<string> {
	if (archives.length === 0) return [];
	return recordedAnswer<ReadonlyArray<string>>(
		{
			stage: "ffi-glibc",
			protocol: 1,
			request: { archives, glibc, target, directories: system.library },
			encode: (files) => [JSON.stringify(files)],
			decode: (data) => JSON.parse(data.toString("utf8")) as ReadonlyArray<string>,
			ask(observe) {
				observe([...archives, ...glibc]);
				const missing = new Set<string>();
				for (const archive of archives)
					for (const name of elfSymbols(archive, target).required) missing.add(name);
				for (const file of [...archives, ...glibc])
					for (const name of elfSymbols(file, target).defined) missing.delete(name);
				const value: Array<string> = [];
				if (missing.size > 0)
					for (const file of glibc.filter((entry) => !entry.endsWith(".a"))) {
						const candidates = system.library.map((directory) =>
							path.join(directory, path.basename(file)),
						);
						observe(candidates);
						const own = candidates.find((candidate) => existsSync(candidate));
						if (own === undefined) continue;
						const { defined } = elfSymbols(own, target);
						if ([...missing].some((name) => defined.has(name))) value.push(own);
					}
				return { value, complete: true };
			},
		},
		inputs,
	);
}
