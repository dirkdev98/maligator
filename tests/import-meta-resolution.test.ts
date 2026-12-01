import {
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	buildModuleGraph,
	moduleResolutionInputUnchanged,
	ModuleParseCache,
} from "../src/compiler/frontend/module-graph.ts";

test("reusing a module graph follows a retargeted import.meta.resolve symlink", () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "mal-resolve-link-")));
	try {
		const entry = join(dir, "main.mjs"),
			child = join(dir, "child.mjs"),
			link = join(dir, "link.mjs");
		writeFileSync(entry, 'import "./child.mjs";');
		writeFileSync(child, 'globalThis.target = import.meta.resolve("./link.mjs");');
		for (const name of ["first.mjs", "next.mjs"])
			writeFileSync(join(dir, name), "export {};");
		symlinkSync("first.mjs", link);
		const parseCache = new ModuleParseCache();
		const build = () => buildModuleGraph(entry, { parseCache });
		const first = build();
		expect(first.modules.get(child)?.importMetaResolutions?.[0]).toMatchObject({
			path: join(dir, "first.mjs"),
		});
		unlinkSync(link);
		symlinkSync("next.mjs", link);
		expect(first.resolutionInputs.every(moduleResolutionInputUnchanged)).toBe(false);
		expect(build().modules.get(child)?.importMetaResolutions?.[0]).toMatchObject({
			path: join(dir, "next.mjs"),
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
