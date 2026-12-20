import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
// The pack ABI is the one contract the bootstrap shares with the compiler: a prepared
// pack records the version the compiler checks before it links. The module imports
// nothing, so compiler code it came to depend on would still fail this audit.
const PACK_CONTRACT = "src/compiler/abi.ts";
const directory = `${pathToFileURL(root).href}/`;
const log = process.env.MAL_BOOTSTRAP_IMPORT_LOG;
if (log !== undefined) {
	registerHooks({
		resolve(specifier, context, nextResolve) {
			const target = nextResolve(specifier, context);
			if (target.url.startsWith(directory)) {
				const file = path.relative(root, fileURLToPath(target.url));
				const parent = context.parentURL?.startsWith(directory)
					? path.relative(root, fileURLToPath(context.parentURL))
					: (context.parentURL ?? null);
				appendFileSync(log, `${JSON.stringify([parent, file])}\n`);
				if (file.startsWith("src/compiler/") && file !== PACK_CONTRACT)
					throw new Error(`Bootstrap resolved a compiler dependency: ${file}`);
			}
			return target;
		},
	});
}
