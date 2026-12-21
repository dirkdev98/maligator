import { symlinkSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	build,
	buildsNative,
	cleanCopy,
	driverFor,
	executableDigest,
	outputs,
	preparedPack,
	removeProjects,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

const repositoryModules = path.resolve(import.meta.dirname, "../../node_modules");

/** An ESM project whose bare imports resolve to the repository's locked dependencies. */
function withDependencies(files: Readonly<Record<string, string>>): Project {
	const target = sourceProject(files);
	symlinkSync(repositoryModules, path.join(target.graph.root, "node_modules"), "dir");
	return target;
}

/**
 * Named imports that only CommonJS export discovery can resolve, in several of the
 * export forms published packages use, plus a dual package loaded through both its
 * `import` and its `require` condition.
 */
const NAMED_IMPORTS = `
import { createRequire } from "node:module";
import { parse, stringify } from "yaml";
import { rcompare, satisfies, valid } from "semver";
import { compile, match } from "path-to-regexp";
import { formatArgs } from "debug";
import { dequal } from "dequal";

const require = createRequire(import.meta.url);
const { dequal: requiredDequal } = require("dequal");
const { versions } = parse("versions: [1.10.0, 1.2.3, nope, 2.0.0-rc.1]\\n");
const sorted = versions.filter((version) => valid(version)).sort(rcompare);
console.log(stringify({ sorted, caret: sorted.map((version) => satisfies(version, "^1.2.0")) }));
console.log(JSON.stringify(match("/users/:id")("/users/42")), compile("/files/:name")({ name: "a-b" }));
console.log(typeof formatArgs, dequal({ a: [1] }, { a: [1] }), requiredDequal({ a: [1] }, { a: [2] }));
`;

describe.skipIf(!buildsNative)("the native and the Node-hosted driver", () => {
	let pack = "";
	let native = "";
	beforeAll(() => {
		pack = preparedPack();
		native = driverFor("native", pack)!;
	}, 30 * 60_000);

	/** Builds `target` on Node and a fresh copy of it with the native driver. */
	function buildOnBothHosts(target: Project) {
		const copy = cleanCopy(target);
		return { onNode: build(target, pack), copy, onNative: build(copy, pack, [], native) };
	}

	test("link one executable for named imports from CommonJS and dual packages, and it prints what Node prints", () => {
		const target = withDependencies({ "main.js": NAMED_IMPORTS });
		const { onNode, copy, onNative } = buildOnBothHosts(target);
		expect(onNode.status, onNode.stderr).toBe(0);
		expect(onNative.status, onNative.stderr).toBe(0);
		expect(executableDigest(copy)).toBe(executableDigest(target));
		const { product, node } = outputs(target);
		expect(product).toBe(node);
	});

	test.each([
		[
			"a name a CommonJS package does not export",
			{
				"main.js":
					'import { parse, missing } from "yaml";\nconsole.log(parse, missing);\n',
			},
			'"yaml" has no export `missing`',
		],
		[
			"a CommonJS module the export lexer cannot read",
			{
				"main.js": 'import { first } from "./broken.cjs";\nconsole.log(first);\n',
				"broken.cjs": "exports.first = 1;\nconst close = () => {}};\n",
			},
			"unsupported CommonJS module syntax",
		],
	])("report the same diagnostics for %s", (_, files, expected) => {
		const { onNode, onNative } = buildOnBothHosts(withDependencies(files));
		expect(onNode.status).toBe(1);
		expect(onNative.status).toBe(1);
		expect(onNative.trace!.diagnostics).toEqual(onNode.trace!.diagnostics);
		const diagnostics = onNode.trace!.diagnostics as ReadonlyArray<{ message: string }>;
		expect(diagnostics.map(({ message }) => message).join("\n")).toContain(expected);
	});
});
