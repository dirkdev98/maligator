import * as path from "node:path";
import { parseArgs } from "node:util";
import { readPack } from "../pack.ts";
import { prepareFfiTemplate } from "./ffi.ts";
import type { Capacities } from "./stub.ts";
import { prepareStandaloneTemplate } from "./template.ts";

const usage = `usage: node src/driver/standalone/prepare.ts --pack <pack.json> [options]

Derives the prelinked template that \`build --link standalone\` writes executables
from, with the pack's linker (ld.lld from PATH for ELF, Apple ld through xcrun for
Mach-O), verifies it and stores it in the Maligator cache. Prints the template
directory. A template already prepared for the pack is reused.

  --installers <a,b>  the installers a program written from it selects, exactly, in any
                      order; empty for none (default: every installer the pack carries)
  --ffi-config <file> compile the configured FFI libraries into the template; pass
                      the prepared template ID to build --ffi-template
  --code <MiB>        ELF: address space reserved for application code (default 64)
  --rodata <MiB>      ELF: address space for the rebuilt relocations and the source
                      root (default 8)
  --data <MiB>        ELF: address space for definition rows, property sites and the
                      installer table (default 8)`;

async function main(): Promise<number> {
	const { values } = parseArgs({
		options: {
			pack: { type: "string" },
			installers: { type: "string" },
			"ffi-config": { type: "string" },
			code: { type: "string" },
			rodata: { type: "string" },
			data: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		process.stdout.write(`${usage}\n`);
		return 0;
	}
	const capacities: Partial<Record<keyof Capacities, number>> = {};
	for (const role of ["code", "rodata", "data"] as const) {
		const value = values[role];
		if (value === undefined) continue;
		const mebibytes = Number(value);
		if (!Number.isInteger(mebibytes) || mebibytes <= 0) {
			process.stderr.write(`${usage}\n`);
			return 2;
		}
		capacities[role] = mebibytes << 20;
	}
	if (values.pack === undefined) {
		process.stderr.write(`${usage}\n`);
		return 2;
	}
	const manifest = path.resolve(values.pack);
	const pack = readPack(manifest);
	const options = {
		capacities,
		...(values.installers === undefined
			? {}
			: { installers: values.installers.split(",").filter((name) => name !== "") }),
	};
	const prepared =
		values["ffi-config"] === undefined
			? prepareStandaloneTemplate(pack, options)
			: await prepareFfiTemplate(
					pack,
					manifest,
					path.resolve(values["ffi-config"]),
					options,
				);
	process.stderr.write(
		`${prepared.hit ? "reused" : "prepared"}: ${prepared.record.id}\n`,
	);
	process.stdout.write(`${prepared.directory}\n`);
	return 0;
}

process.exitCode = await main();
