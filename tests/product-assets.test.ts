import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { collectEmbeddedAssets } from "../src/assets.ts";
import { stripCompactTypes } from "../src/compiler/frontend/compact-type-strip.ts";
import {
	embedModuleDeclaration,
	isEmbedModule,
} from "../src/compiler/frontend/embed-declarations.ts";
import { SOURCE_HOST_MODULES } from "../src/compiler/frontend/host-modules.ts";
import { buildModuleGraph } from "../src/compiler/frontend/module-graph.ts";
import { FrontendCompilationSession } from "../src/frontend-cache.ts";
import { PLATFORM_MODULES } from "../src/platform/catalog.ts";
import {
	emitProductCliTranslationUnits,
	productCliConfig,
} from "../src/product-builder.ts";

it("emits identical product CLI sources from different build directories", () => {
	const root = mkdtempSync(path.join(tmpdir(), "mal-product-reproducible-"));
	const repositoryRoot = path.join(root, "checkout");
	const sourceDirectory = path.join(repositoryRoot, "src");
	try {
		mkdirSync(sourceDirectory, { recursive: true });
		writeFileSync(path.join(sourceDirectory, "local.txt"), "checkout asset");
		writeFileSync(
			path.join(sourceDirectory, "product-cli-entry.mts"),
			`import { embedFile } from "maligator:assets";
console.log(
	embedFile("maligator-product:compiler-wire").size,
	embedFile("maligator-product:compiler-producers").size,
	embedFile("./local.txt").size,
);
`,
		);
		const emitFrom = (outDir: string) => {
			mkdirSync(outDir, { recursive: true });
			const wire = path.join(outDir, "compiler.malw");
			const producers = path.join(outDir, "compiler-producers.json");
			writeFileSync(wire, "compiler wire");
			writeFileSync(producers, "{}");
			const { units } = emitProductCliTranslationUnits(
				repositoryRoot,
				outDir,
				productCliConfig(wire, producers),
			);
			return units.map(({ id, sourceChunks }) => ({ id, source: sourceChunks.join("") }));
		};
		const firstOutput = path.join(root, "output-first");
		const first = emitFrom(firstOutput);
		const second = emitFrom(path.join(root, "output", "second"));
		expect(second).toEqual(first);
		expect(first.some(({ source }) => source.includes(firstOutput))).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it("packages every source platform module the installed compiler reads", () => {
	const sourceRoot = path.resolve(import.meta.dirname, "../src");
	const graph = buildModuleGraph(path.join(sourceRoot, "product-assets.mts"), {
		buildConfig: productCliConfig("compiler.malw", "producer-digests.json"),
		stripTypes: stripCompactTypes,
	});
	const declarations = [...graph.modules.keys()]
		.filter(isEmbedModule)
		.map(embedModuleDeclaration);
	const sourceTrees = declarations.filter(
		({ kind, path: directory }) => kind === "directory" && directory === sourceRoot,
	);
	const required = new Set(SOURCE_HOST_MODULES.values());
	for (const platformModule of PLATFORM_MODULES) {
		if (platformModule.kind === "source") {
			// The product installs the test runtime from its own embedded file.
			if (platformModule.id === "maligator:test") {
				expect(declarations).toContainEqual(
					expect.objectContaining({
						kind: "file",
						path: path.join(sourceRoot, platformModule.sourceFile),
					}),
				);
			} else {
				required.add(platformModule.sourceFile);
			}
		}
		for (const entry of platformModule.exports) {
			if (entry.contract.workerSource !== undefined)
				required.add(entry.contract.workerSource);
		}
	}
	const cacheDirectory = mkdtempSync(path.join(tmpdir(), "mal-product-assets-"));
	try {
		const assets = collectEmbeddedAssets(sourceTrees, {
			cacheDirectory,
			session: new FrontendCompilationSession(),
		});
		const shipped = new Set(
			assets.flatMap(({ files }) => files.map((file) => file.path)),
		);
		expect([...required].filter((file) => !shipped.has(file))).toEqual([]);
	} finally {
		rmSync(cacheDirectory, { recursive: true, force: true });
	}
});
