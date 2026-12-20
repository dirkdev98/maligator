import { appendFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
// The pack ABI is the one contract the bootstrap shares with the compiler: a prepared
// pack records the version the compiler checks before it links. The module imports
// nothing, so compiler code it came to depend on would still fail this audit.
const PACK_CONTRACT = "src/compiler/abi.ts";
const log = process.env.MAL_BOOTSTRAP_IMPORT_LOG;
if (log !== undefined) {
	// Provisioned dependencies resolve through their real paths. Anything else outside
	// the export, such as an installed Maligator or the developer's checkout, is a
	// hidden input.
	const dependencies = realpathSync(path.join(root, "node_modules"));
	const inside = (file: string, directory: string) =>
		file.startsWith(`${directory}${path.sep}`);
	const relative = (url: string) => {
		if (!url.startsWith("file:")) return url;
		const file = fileURLToPath(url);
		if (inside(file, root)) return path.relative(root, file);
		if (inside(file, dependencies))
			return path.join("node_modules", path.relative(dependencies, file));
		return file;
	};
	registerHooks({
		resolve(specifier, context, nextResolve) {
			const target = nextResolve(specifier, context);
			if (!target.url.startsWith("file:")) return target;
			const file = relative(target.url);
			appendFileSync(
				log,
				`${JSON.stringify([context.parentURL === undefined ? null : relative(context.parentURL), file])}\n`,
			);
			if (path.isAbsolute(file))
				throw new Error(`Bootstrap resolved a file outside the source export: ${file}`);
			if (/(?:^|\/)node_modules\/(?:maligator|@maligator)\//.test(file))
				throw new Error(`Bootstrap resolved an installed Maligator package: ${file}`);
			if (file.startsWith("src/compiler/") && file !== PACK_CONTRACT)
				throw new Error(`Bootstrap resolved a compiler dependency: ${file}`);
			return target;
		},
	});
}
