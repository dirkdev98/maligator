// node poc-dependencies.mjs   (Node 20+)
// A and B are source values. "pick" names the one read by f. g reads f.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [mode, dir, input] = process.argv.slice(2);
if (mode) {
	const path = join(dir, mode + ".json");
	const s = JSON.parse(input);
	const c = JSON.parse(readFileSync(path, "utf8"));
	const reads = [];
	if (!c.old || c.old.pick !== s.pick || c.old[c.edge] !== s[c.edge]) {
		reads.push("f");
		const value = s[s.pick];
		const changed = c.value !== value;
		if (changed || mode === "correct") c.edge = s.pick;
		if (changed) {
			reads.push("g");
			c.value = value;
			c.output = value * 10;
		}
	}
	writeFileSync(path, JSON.stringify({ ...c, old: s }));
	console.log(JSON.stringify([c.output, reads.join("")]));
} else {
	const root = mkdtempSync(join(tmpdir(), "maligator-poc-"));
	const cases = [
		["A", 7, 7],
		["A", 7, 7],
		["B", 7, 7],
		["B", 7, 9],
		["B", 8, 9],
	];
	const oracle = cases.map(([pick, A, B]) => ({ A, B })[pick] * 10);
	try {
		for (const variant of ["correct", "stale"]) {
			writeFileSync(join(root, variant + ".json"), "{}");
			const run = cases.map(([pick, A, B]) => {
				const p = spawnSync(
					process.execPath,
					[fileURLToPath(import.meta.url), variant, root, JSON.stringify({ pick, A, B })],
					{ encoding: "utf8" },
				);
				assert.equal(p.status, 0, p.stderr);
				return JSON.parse(p.stdout);
			});
			const out = run.map((r) => r[0]);
			if (variant === "correct") {
				assert.deepEqual(out, oracle);
				assert.deepEqual(
					run.map((r) => r[1]),
					["fg", "", "f", "fg", ""],
				);
			} else {
				assert.deepEqual(out, [70, 70, 70, 70, 90]);
				assert.notEqual(out[3], oracle[3]);
			}
			console.log(variant, out.join(" "));
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
