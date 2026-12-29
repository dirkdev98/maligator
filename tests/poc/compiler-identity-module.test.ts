import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cliBuild } from "../../bench/poc/scaling/harness.ts";
import { compilerIdentity, hashCompilerSources } from "../../src/driver/identity.ts";
import { buildsNative, preparedPack, removeProjects, scratchRoot } from "./support.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

afterAll(removeProjects);

/** A copy of the Maligator sources at `root` that the compiler can hash, with `files` added. */
function checkout(root: string, files: Readonly<Record<string, string>>): string {
	mkdirSync(root, { recursive: true });
	for (const entry of ["src", "contracts", "package.json"])
		cpSync(path.join(repositoryRoot, entry), path.join(root, entry), { recursive: true });
	symlinkSync(path.join(repositoryRoot, "node_modules"), path.join(root, "node_modules"));
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		writeFileSync(path.join(root, file), text);
	}
	return root;
}

describe.skipIf(!buildsNative)("maligator:compiler-identity", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	function buildEntry(entry: string, root = scratchRoot()) {
		const output = path.join(root, "app");
		const built = cliBuild({
			entry,
			output,
			store: path.join(root, "store"),
			pack,
			traceFile: path.join(root, "trace.json"),
			args: ["--trace-brief"],
		});
		return { ...built, output };
	}

	test("describes the checkout of the module importing it, not the running compiler's", () => {
		const root = checkout(scratchRoot(), {
			"app/main.mjs":
				'import { compilerIdentity } from "maligator:compiler-identity";\nconsole.log(compilerIdentity);\n',
			"src/compiler/edited.ts": "export {};\n",
		});
		const built = buildEntry(path.join(root, "app/main.mjs"));
		expect(built.status, built.stderr).toBe(0);
		const reported = execFileSync(built.output, { encoding: "utf8" }).trim();
		expect(reported).not.toBe(compilerIdentity());
		expect(reported).toBe(hashCompilerSources(root));
	});

	test("is computed again in every build, which only an edit of a hashed source changes", () => {
		const root = checkout(scratchRoot(), {
			"app/main.mjs": `import { compilerIdentity } from "maligator:compiler-identity";
import { suffix } from "./suffix.mjs";
console.log(compilerIdentity);
console.log(suffix);
`,
			"app/suffix.mjs": 'export const suffix = "first";\n',
		});
		const entry = path.join(root, "app/main.mjs");
		const products = scratchRoot();
		const reported = (built: ReturnType<typeof buildEntry>) => {
			expect(built.status, built.stderr).toBe(0);
			return execFileSync(built.output, { encoding: "utf8" }).trimEnd().split("\n");
		};
		const [identity, suffix] = reported(buildEntry(entry, products));
		expect(identity).toBeTruthy();
		expect(suffix).toBe("first");
		expect(buildEntry(entry, products).trace?.details.mode).toBe("unchanged");

		writeFileSync(path.join(root, "app/suffix.mjs"), 'export const suffix = "second";\n');
		const edited = buildEntry(entry, products);
		expect(edited.trace?.details.rediscoverBecause).toBeUndefined();
		expect(reported(edited)).toEqual([identity, "second"]);

		writeFileSync(path.join(root, "src/compiler/edited.ts"), "export {};\n");
		const [changed, retainedSuffix] = reported(buildEntry(entry, products));
		expect(changed).toBeTruthy();
		expect(changed).not.toBe(identity);
		expect(retainedSuffix).toBe("second");
	});

	test("an edited compiler identity reopens only its readers across fresh builds", () => {
		const editWith = (unrelated: number) => {
			const extras = Array.from({ length: unrelated }, (_, at) => `extra${at}`);
			const root = checkout(scratchRoot(), {
				"app/main.mjs": [
					'import "./report.mjs";',
					...extras.map((name) => `import { ${name} } from "./${name}.mjs";`),
					`console.log(${extras.map((name) => `${name}()`).join(" + ") || "0"});`,
				].join("\n"),
				"app/report.mjs":
					'import { compilerIdentity } from "maligator:compiler-identity";\nconsole.log(compilerIdentity);\n',
				"src/compiler/edited.ts": "export {};\n",
				...Object.fromEntries(
					extras.map((name, at) => [
						`app/${name}.mjs`,
						`export function ${name}() { return ${at}; }\n`,
					]),
				),
			});
			const entry = path.join(root, "app/main.mjs");
			const products = scratchRoot();
			const initial = buildEntry(entry, products);
			expect(initial.status, initial.stderr).toBe(0);
			const original = execFileSync(initial.output, { encoding: "utf8" });
			writeFileSync(
				path.join(root, "src/compiler/edited.ts"),
				"export const added = 1;\n",
			);
			const edited = buildEntry(entry, products);
			expect(edited.status, edited.stderr).toBe(0);
			expect(execFileSync(edited.output, { encoding: "utf8" })).not.toBe(original);
			const cold = buildEntry(entry);
			expect(cold.status, cold.stderr).toBe(0);
			expect(readFileSync(edited.output).equals(readFileSync(cold.output))).toBe(true);
			const { moduleVisits, familyVisits, moduleRecordReads } = edited.trace!.counters;
			return { moduleVisits, familyVisits, moduleRecordReads };
		};
		const small = editWith(0);
		expect(small.moduleVisits).toBe(0);
		expect(editWith(12)).toEqual(small);
	});

	test("rejects every importer when modules of two checkouts import it", () => {
		const scratch = scratchRoot();
		checkout(path.join(scratch, "other"), {
			"app/other.mjs":
				'export { compilerIdentity } from "maligator:compiler-identity";\n',
		});
		const root = checkout(path.join(scratch, "main"), {
			"app/main.mjs":
				'import { compilerIdentity as mine } from "maligator:compiler-identity";\nimport { compilerIdentity as theirs } from "../../other/app/other.mjs";\nconsole.log(mine === theirs);\n',
		});
		const built = buildEntry(path.join(root, "app/main.mjs"));
		expect(built.status).not.toBe(0);
		for (const importer of ["app/main.mjs:1:42", "../other/app/other.mjs:1:34"])
			expect(built.stderr).toContain(
				`${importer}: maligator:compiler-identity describes one Maligator checkout`,
			);
	});
});
