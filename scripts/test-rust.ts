import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { cargoCacheDirectory, maligatorCacheDirectory } from "../src/cache-root.ts";
import { CommandProgress } from "../src/command-progress.ts";
import {
	ALL_INTL_SERVICES,
	intlDataTable,
	readIntlIndex,
	selectIntlData,
} from "../src/driver/intl-data.ts";
import { writeIntlData } from "../src/runtime-pack/intl-data.ts";
import { resolvePathExecutable } from "../src/toolchain.ts";
import { workerBudget, workerEnvironment } from "../src/worker-budget.ts";

function selectedRustTool(rustup: string, name: "cargo" | "rustc", cwd: string): string {
	const selected = spawnSync(rustup, ["which", name], { cwd, encoding: "utf8" });
	if (selected.error !== undefined) throw selected.error;
	if (selected.status !== 0 || selected.stdout.trim().length === 0) {
		throw new Error(
			selected.stderr.trim() || `rustup could not select ${name} for runtime/rust`,
		);
	}
	return selected.stdout.trim();
}

function toolVersion(tool: string): string {
	return execFileSync(tool, ["--version"], { encoding: "utf8" }).trim();
}

export function runRustTests(args = process.argv.slice(2)): number {
	const root = path.resolve(import.meta.dirname, "..");
	const progress = new CommandProgress("test-rust");
	progress.stage(1, 2, "resolve pinned Rust tools");
	const rustDirectory = path.join(root, "runtime/rust");
	const rustup = resolvePathExecutable("rustup");
	const cargo = selectedRustTool(rustup, "cargo", rustDirectory);
	const rustc = selectedRustTool(rustup, "rustc", rustDirectory);
	progress.stagePassed(1, 2, "resolve pinned Rust tools");
	const scratch = mkdtempSync(path.join(tmpdir(), "mal-rust-tests-"));
	try {
		// The tests link a table with every language, as a build with `"all"` does.
		const table = path.join(scratch, "locale-data");
		const { index } = readIntlIndex(
			scratch,
			writeIntlData(
				{
					runtimeDirectory: path.join(root, "runtime"),
					cacheDirectory: maligatorCacheDirectory(),
					environment: process.env,
					cargo: { path: cargo, version: toolVersion(cargo) },
					rustc: { path: rustc, version: toolVersion(rustc) },
				},
				scratch,
			),
		);
		writeFileSync(
			table,
			intlDataTable(scratch, selectIntlData(index, ALL_INTL_SERVICES, "all")),
		);
		progress.stage(2, 2, "run Rust tests");
		const result = spawnSync(
			cargo,
			[
				"test",
				"--manifest-path",
				path.join(rustDirectory, "Cargo.toml"),
				"--locked",
				"--features",
				"node-argon2,node-crypto,tls,zlib",
				...args,
			],
			{
				cwd: root,
				stdio: "inherit",
				env: {
					...process.env,
					...workerEnvironment(workerBudget(process.env.MALIGATOR_WORKERS)),
					PATH: `${path.dirname(cargo)}${path.delimiter}${process.env.PATH ?? ""}`,
					CARGO_HOME: cargoCacheDirectory(),
					CARGO_TARGET_DIR: path.join(maligatorCacheDirectory(), "work", "rust-tests"),
					RUSTC: rustc,
					MAL_INTL_DATA_TABLE: table,
				},
			},
		);
		if (result.error !== undefined) throw result.error;
		if (result.status === 0) {
			progress.stagePassed(2, 2, "run Rust tests");
			progress.complete();
		} else {
			progress.stageFailed(2, 2, "run Rust tests");
		}
		return result.status ?? 1;
	} finally {
		rmSync(scratch, { recursive: true });
	}
}

if (
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	process.exitCode = runRustTests();
}
