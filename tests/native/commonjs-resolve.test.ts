import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	buildsEvalFixtures,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { defaultProductEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

function fixture(
	run: (root: string, write: (path: string, source: string) => string) => void,
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "mal-commonjs-resolve-")));
	try {
		run(root, (path, source) => {
			const file = join(root, path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, source);
			return file;
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function products(root: string, entry: string, evalEnabled = false) {
	const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
		fixture: entry,
		name: evalEnabled ? "require-resolve-eval" : "require-resolve",
		outDir: root,
		...(evalEnabled ? { config: defaultProductEvalConfig() } : {}),
	});
	return [compiled, interpreted];
}

test("fdir loads its optional matcher after resolving it", () => {
	fixture((root, write) => {
		const require = createRequire(import.meta.url);
		const fromTinyglobby = createRequire(require.resolve("tinyglobby"));
		const fromFdir = createRequire(fromTinyglobby.resolve("fdir"));
		mkdirSync(join(root, "node_modules"));
		for (const [loader, name] of [
			[fromTinyglobby, "fdir"],
			[fromFdir, "picomatch"],
		] as const) {
			cpSync(
				dirname(loader.resolve(`${name}/package.json`)),
				join(root, "node_modules", name),
				{
					recursive: true,
				},
			);
		}
		write("garden/sprout.js", "");
		write("garden/notes.txt", "");
		const entry = write(
			"app.cjs",
			`const { fdir } = require("fdir");
console.log(new fdir().glob("**/*.js").crawl(__dirname + "/garden").sync().join(","));`,
		);
		const expected = nodeReferenceOutput([entry]);
		expect(expected).toBe("sprout.js\n");
		for (const product of products(root, entry))
			expect(runToStdout(product)).toBe(expected);
	});
});

test("literal resolution preserves absolute filenames without loading the target", () => {
	fixture((root, write) => {
		write("node_modules/orchard-notes/package.json", '{"exports":"./orchard.txt"}');
		const data = write("node_modules/orchard-notes/orchard.txt", "pears");
		write("unloaded.cjs", 'throw new Error("this module must not execute");');
		write("fruit.cjs", 'module.exports = "pear";');
		const entry = write(
			"app.cjs",
			`console.log(require.resolve("orchard-notes"));
console.log(require.resolve("./unloaded.cjs"));
console.log(require.resolve("./fruit.cjs"), require("./fruit.cjs"));`,
		);
		const expected = nodeReferenceOutput([entry]);
		const binaries = products(root, entry);
		rmSync(data);
		for (const binary of binaries) expect(runToStdout(binary)).toBe(expected);
	});
});

test("computed resolution uses the requiring module and honors custom search paths", () => {
	fixture((root, write) => {
		write("alternate/fruit.json", "{}");
		write("excluded/fruit.json", "{}");
		write(
			"alternate/node_modules/seeds/package.json",
			'{"exports":{"require":"./seeds.cjs"}}',
		);
		write("alternate/node_modules/seeds/seeds.cjs", "");
		const entry = write(
			"app.cjs",
			`console.log(require("./orchard/lookup.cjs")(process.env.ORCHARD_REQUEST));`,
		);
		write(
			"orchard/lookup.cjs",
			`module.exports = (id) => [
  require.resolve(id),
  require.resolve(id, { paths: [
    __dirname + "/never-created/../../excluded",
    __dirname + "/../alternate",
  ] }),
  require.resolve("seeds", { paths: [__dirname + "/../alternate"] }),
  require.resolve.paths(id)[0],
  require.resolve.paths("seeds")[0],
].join("\\n");`,
		);
		const binaries = products(root, entry);
		write("orchard/fruit.json", "{}");
		const env = { ...process.env, ORCHARD_REQUEST: "./anything/../fruit" };
		const expected = nodeReferenceOutput([entry], { env });
		for (const binary of binaries) {
			expect(runToStdout(binary, { env })).toBe(expected);
			expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
		}
	});
});

test("builtins keep their spelling and missing modules throw MODULE_NOT_FOUND", () => {
	fixture((root, write) => {
		const entry = write(
			"app.cjs",
			`console.log(require.resolve("fs"), require.resolve("node:fs"), require.resolve.paths("fs"));
try {
  require.resolve("@orchard/nonexistent");
} catch (error) {
  console.log(error instanceof Error, error.code);
}`,
		);
		const expected = nodeReferenceOutput([entry]);
		expect(expected).toBe("fs node:fs null\ntrue MODULE_NOT_FOUND\n");
		for (const product of products(root, entry))
			expect(runToStdout(product)).toBe(expected);
	});
});

test.each([
	{ loader: "native", evalEnabled: false },
	...(buildsEvalFixtures() ? [{ loader: "eval", evalEnabled: true }] : []),
])(
	"computed directory resolution propagates package.json failures in the $loader loader",
	({ evalEnabled }) => {
		fixture((root, write) => {
			const index = write("orchard/index.js", "");
			const main = write("orchard/main.js", "");
			const manifest = join(root, "orchard/package.json");
			const entry = write(
				"app.cjs",
				`try {
  console.log(require.resolve(process.env.ORCHARD_PACKAGE));
} catch (error) {
  console.log(error.code, error.message.includes(process.env.ORCHARD_PACKAGE + "/package.json"));
}`,
			);
			const binaries = products(root, entry, evalEnabled);
			const env = { ...process.env, ORCHARD_PACKAGE: dirname(manifest) };
			const check = (expected: string) => {
				expect(nodeReferenceOutput([entry], { env })).toBe(expected);
				for (const binary of binaries)
					expect(runToStdout(binary, { env })).toBe(expected);
			};
			check(`${index}\n`);
			mkdirSync(manifest);
			check(`${index}\n`);
			rmSync(manifest, { recursive: true });
			writeFileSync(manifest, '{"main":"main.js"}');
			check(`${main}\n`);
			writeFileSync(manifest, "{");
			check("ERR_INVALID_PACKAGE_CONFIG true\n");
			rmSync(manifest);
			symlinkSync("package.json", manifest);
			check("ERR_INVALID_PACKAGE_CONFIG true\n");
		});
	},
);
