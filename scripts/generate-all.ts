import { parseArgs } from "node:util";
import type { GeneratedFile } from "../contracts/drift.ts";
import { builtinMemberFiles } from "./generate-builtin-members.ts";
import { builtinRegistryFiles } from "./generate-builtin-registry.ts";
import { bytecodeOperationFiles } from "./generate-bytecode-operations.ts";
import { emitGeneratedFiles } from "./generate-command.ts";
import { knownNativeEntryFiles } from "./generate-known-native-entries.ts";
import { knownOperationFiles } from "./generate-known-operations.ts";
import { lockedMemberFiles } from "./generate-locked-members.ts";
import { nodeBuiltinModuleFiles } from "./generate-node-builtin-modules.ts";
import { optionalGlobalFiles } from "./generate-optional-globals.ts";
import { platformApiFiles } from "./generate-platform-api.ts";

/**
 * Every generator whose inputs are tracked: contract declarations, captured
 * primordials and runtime sources. No generator reads another's outputs, so all of
 * them run before anything is written. Captures themselves come from
 * `generate-primordial-catalog.ts`, and the Unicode and Intl tables from pinned
 * upstream data; neither runs here.
 */
const generators: ReadonlyArray<
	readonly [
		name: string,
		files: () => Array<GeneratedFile> | Promise<Array<GeneratedFile>>,
	]
> = [
	["bytecode operations", bytecodeOperationFiles],
	["primordial registry", builtinRegistryFiles],
	["Node built-in modules", nodeBuiltinModuleFiles],
	["known primordials", knownOperationFiles],
	["known native entries", knownNativeEntryFiles],
	["builtin members", builtinMemberFiles],
	["locked members", lockedMemberFiles],
	["platform API", platformApiFiles],
	["optional globals", optionalGlobalFiles],
];

const { values: options } = parseArgs({
	options: {
		check: { type: "boolean", default: false },
		list: { type: "boolean", default: false },
	},
});
const files: Array<GeneratedFile> = [];
const owners = new Map<string, string>();
for (const [name, generate] of generators) {
	for (const output of await generate()) {
		const owner = owners.get(output.path);
		if (owner !== undefined)
			throw new Error(`${name} and ${owner} both generate ${output.path}`);
		owners.set(output.path, name);
		files.push(output);
	}
}
if (options.list) {
	for (const file of files) if (file.contents !== null) console.log(file.path);
} else emitGeneratedFiles(files, options.check);
