import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, expect, it } from "vitest";
import { readPrimordialInventoryCaptures } from "../../scripts/primordial-inventory-audit.ts";

const outDir = mkdtempSync(path.join(tmpdir(), "mal-inventory-capture-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("captures what Node modules, platform modules and embedded files install", () => {
	execFileSync(process.execPath, ["scripts/primordial-inventory.ts", "node", outDir]);
	const [capture] = readPrimordialInventoryCaptures(outDir, ["node"]);
	const [language, host] = capture!.phases.map(({ phase, nodes, roots }) => {
		const callable = new Set(nodes.filter((node) => node.callable).map(({ id }) => id));
		const values = new Map(roots.map(({ name, value }) => [name, value]));
		return {
			phase,
			isFunction(root: string) {
				const value = values.get(`mal_host_install_${root}`);
				return value !== undefined && "ref" in value && callable.has(value.ref);
			},
			isObject(root: string) {
				const value = values.get(`mal_host_install_${root}`);
				return value !== undefined && "ref" in value;
			},
		};
	});
	expect([language!.phase, host!.phase]).toEqual([
		"language-initialized",
		"host-installed",
	]);
	for (const root of ["node_fs:readFileSync", "maligator_internal_fs:read"]) {
		expect(language!.isFunction(root), `${root} before the host installs`).toBe(false);
		expect(host!.isFunction(root), `${root} after the host installed`).toBe(true);
	}
	expect(host!.isObject("maligator_assets:EmbeddedFile")).toBe(true);
	expect(host!.isObject("maligator_assets:EmbeddedDirectory")).toBe(true);
});

it("captures the bridge that only a profiling product installs", () => {
	execFileSync(process.execPath, [
		"scripts/primordial-inventory.ts",
		"diagnostic",
		outDir,
	]);
	const [capture] = readPrimordialInventoryCaptures(outDir, ["diagnostic"]);
	const [language, host] = capture!.phases.map(({ nodes }) => nodes.map(({ id }) => id));
	expect(language).not.toContain("globalThis.mal");
	expect(host).toContain("globalThis.mal._profilePhaseBegin");
});
