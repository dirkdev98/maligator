/**
 * Builds the legacy product CLI the way its release did, minus the release PGO profile,
 * and prints the executable path last. Progress lines carry elapsed milliseconds so the
 * caller can split the build into its stages.
 *
 *   node --max-old-space-size=8192 bench/poc/controls/legacy-product-cli.ts --tree=<legacy> --out=<directory>
 */
import * as path from "node:path";
import { pathToFileURL } from "node:url";

interface LegacyProductBuilder {
	buildProductCli(options: {
		repositoryRoot: string;
		outDir: string;
		production?: boolean;
		onProgress?: (message: string) => void;
	}): string;
}

const option = (name: string) => {
	const raw = process.argv.find((argument) => argument.startsWith(`--${name}=`));
	if (raw === undefined) throw new Error(`--${name} is required`);
	return path.resolve(raw.slice(name.length + 3));
};
const tree = option("tree");
const outDir = option("out");

const started = performance.now();
const elapsed = () => (performance.now() - started).toFixed(0);
// Loaded by path at run time: the legacy compiler stays outside the prototype's import graph.
const builder = (await import(
	pathToFileURL(path.join(tree, "src", "product-builder.ts")).href
)) as LegacyProductBuilder;
process.stderr.write(`[poc ${elapsed()} ms] legacy product builder loaded\n`);
const binary = builder.buildProductCli({
	repositoryRoot: tree,
	outDir,
	production: true,
	onProgress: (message) => process.stderr.write(`[poc ${elapsed()} ms] ${message}\n`),
});
process.stderr.write(`[poc ${elapsed()} ms] done\n`);
process.stdout.write(`${binary}\n`);
