import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { median, percentile } from "../scaling/harness.ts";

export function treeIdentity(
	directory: string,
	revision?: string,
	typescriptOnly = false,
) {
	const root = realpathSync(directory);
	const marker = path.join(root, ".maligator-revision");
	if (revision === undefined && existsSync(marker))
		revision = readFileSync(marker, "utf8").trim();
	if (revision === undefined && existsSync(path.join(root, ".git")))
		revision = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
			encoding: "utf8",
		}).trim();

	const files: Array<string> = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(file);
			else if (entry.isFile() && (!typescriptOnly || /\.[cm]?tsx?$/.test(entry.name)))
				files.push(file);
		}
	};
	walk(path.join(root, "src"));
	if (!typescriptOnly) {
		for (const name of ["package.json", "package-lock.json"])
			files.push(path.join(root, name));
	}
	const hash = createHash("sha256");
	for (const file of files.sort()) {
		hash.update(JSON.stringify([path.relative(root, file), shaFile(file)]));
	}
	return {
		directory: root,
		revision: revision ?? "unknown",
		files: files.length,
		sha256: hash.digest("hex"),
	};
}

function shaFile(file: string) {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

// Resample whole pairs to preserve the within-pair comparison.
export function interval(ratios: ReadonlyArray<number>) {
	if (!ratios.length || !ratios.every((value) => Number.isFinite(value) && value > 0))
		return null;
	let state = 0x45a143c1;
	const boot = Array.from({ length: 10_000 }, () =>
		median(
			ratios.map(() => {
				state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
				return ratios[Math.floor((state / 2 ** 32) * ratios.length)]!;
			}),
		),
	);
	return {
		pairs: ratios.length,
		median: median(ratios),
		low: percentile(boot, 0.025),
		high: percentile(boot, 0.975),
	};
}
