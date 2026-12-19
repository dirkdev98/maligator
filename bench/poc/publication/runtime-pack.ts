import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { resolveNativeBuildContext } from "../../../src/native-build-context.ts";
import { ensureNativeArtifacts } from "../../../src/runtime-build.ts";
import { repositoryRoot } from "../manifest.ts";
import type { RuntimePack } from "./build.ts";

const HELPERS = 1024;

/**
 * The real runtime archives as link inputs, with an evenly spaced sample of their
 * exported `_mal_` functions as the helpers generated code calls on slow paths.
 * Dead stripping keeps what those helpers reach, as a production link would.
 * Building the archives on a cache miss is pack preparation and happens here,
 * before any measurement.
 */
export function runtimePack(_work: string): RuntimePack {
	const context = resolveNativeBuildContext({
		runtimeDirectory: path.join(repositoryRoot, "runtime"),
	});
	const artifacts = ensureNativeArtifacts(context);
	const inputs = artifacts.linkArgs.flatMap((argument) =>
		argument.startsWith("-Wl,") ? argument.slice(4).split(",") : [argument],
	);
	const names = new Set<string>();
	for (const archive of [artifacts.c.runtime, artifacts.c.engine]) {
		const listing = execFileSync("/usr/bin/nm", ["-gU", archive], {
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		});
		for (const line of listing.split("\n")) {
			const [, kind, name] = line.split(" ");
			if (kind === "T" && name?.startsWith("_mal_")) names.add(name);
		}
	}
	const sorted = [...names].sort();
	const stride = Math.max(1, Math.floor(sorted.length / HELPERS));
	const helpers = sorted.filter((_, index) => index % stride === 0).slice(0, HELPERS);
	// The archives target the host OS, so the image does too.
	const [major, minor] = execFileSync("/usr/bin/sw_vers", ["-productVersion"], {
		encoding: "utf8",
	})
		.trim()
		.split(".")
		.map(Number);
	return { inputs, helpers, minimumOs: `${major}.${minor ?? 0}` };
}
