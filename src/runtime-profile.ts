import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
	artifactActionKey,
	artifactFileDigest,
	artifactProducer,
	publishArtifactAction,
	readArtifactAction,
	withArtifactActionLock,
} from "./artifact-store.ts";
import type { ArtifactAction } from "./artifact-store.ts";
import { runtimeProfileMode, sanitizerMode } from "./build-flags.ts";
import type { NativeBuildContext } from "./native-build-context.ts";
import { runNativeCommand } from "./native-command.ts";
import { toolArguments } from "./toolchain.ts";

/**
 * The runtime's training profile, relative to the runtime directory. LLVM's text format
 * is the one every release reads; builds convert it with the compiler's own release.
 */
export const RUNTIME_PROFILE_FILE = "profile/runtime.proftext";

/** How a build compiles the handwritten runtime sources with respect to the profile. */
export type RuntimeProfile =
	| { readonly kind: "none" }
	| { readonly kind: "generate" }
	| { readonly kind: "use"; readonly path: string; readonly digest: string };

const NO_PROFILE: RuntimeProfile = Object.freeze({ kind: "none" });
const INDEXED_OUTPUT = "runtime.profdata";
const UNUSABLE_OUTPUT = "unusable.txt";
const RUNTIME_PROFILE_PRODUCER = artifactProducer("runtime-profile", 1, "llvm-profdata");

/**
 * Production builds compile the runtime with its training profile when the toolchain
 * can read it. Anything else, including a compiler that rejects the converted profile,
 * compiles exactly as it would without one.
 */
export function resolveRuntimeProfile(context: NativeBuildContext): RuntimeProfile {
	if (context.plan.mode !== "production" || sanitizerMode(context.environment) !== "none")
		return NO_PROFILE;
	const mode = runtimeProfileMode(context.environment);
	if (mode === "generate") return Object.freeze({ kind: "generate" });
	const profdata = context.toolchain.tools.profdata;
	const source = path.join(context.runtimeDirectory, RUNTIME_PROFILE_FILE);
	if (mode === "off" || profdata === undefined || !existsSync(source)) return NO_PROFILE;
	const compiler = context.runtimeObjectCompiler ?? context.toolchain.tools.cc;
	const action = artifactActionKey(RUNTIME_PROFILE_PRODUCER, {
		source: artifactFileDigest(source),
		profdata: { path: profdata.path, version: profdata.version },
		compiler: { path: compiler.path, version: compiler.version, args: compiler.args },
		cc: context.toolchain.ccFingerprint,
		target: context.toolchain.target,
	});
	const read = (): ArtifactAction | undefined =>
		readArtifactAction(
			context.cacheDirectory,
			"runtime-profile",
			RUNTIME_PROFILE_PRODUCER,
			action,
		);
	const converted =
		read() ??
		withArtifactActionLock(
			context.cacheDirectory,
			"runtime-profile",
			RUNTIME_PROFILE_PRODUCER,
			action,
			() => read() ?? convertRuntimeProfile(context, source, action),
		);
	const indexed = converted.outputs.find((output) => output.name === INDEXED_OUTPUT);
	return indexed === undefined
		? NO_PROFILE
		: Object.freeze({ kind: "use", path: indexed.path, digest: indexed.digest });
}

/**
 * Converts the text profile and checks that the runtime's compiler reads the result.
 * A failure is cached as well, so an unusable toolchain costs one attempt, not one per
 * build.
 */
function convertRuntimeProfile(
	context: NativeBuildContext,
	source: string,
	action: string,
): ArtifactAction {
	const profdata = context.toolchain.tools.profdata!;
	const compiler = context.runtimeObjectCompiler ?? context.toolchain.tools.cc;
	const workRoot = path.join(context.cacheDirectory, "work", "runtime-profile");
	mkdirSync(workRoot, { recursive: true });
	const directory = mkdtempSync(path.join(workRoot, "convert-"));
	try {
		const indexed = path.join(directory, INDEXED_OUTPUT);
		const probe = path.join(directory, "probe.c");
		writeFileSync(probe, "int mal_runtime_profile_probe(void) { return 0; }\n");
		let publication = { name: INDEXED_OUTPUT, file: indexed };
		try {
			runNativeCommand(
				context,
				profdata.path,
				toolArguments(profdata, ["merge", "--sparse", "-o", indexed, source]),
				{ verbose: false },
			);
			runNativeCommand(
				context,
				compiler.path,
				toolArguments(compiler, [
					...profileUseArguments(indexed),
					"-c",
					probe,
					"-o",
					path.join(directory, "probe.o"),
				]),
				{ verbose: false },
			);
		} catch (error) {
			const reason = path.join(directory, UNUSABLE_OUTPUT);
			writeFileSync(reason, error instanceof Error ? error.message : String(error));
			publication = { name: UNUSABLE_OUTPUT, file: reason };
		}
		return publishArtifactAction(
			context.cacheDirectory,
			"runtime-profile",
			RUNTIME_PROFILE_PRODUCER,
			action,
			[publication],
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/**
 * Compiler arguments for the handwritten runtime sources. The identity form names the
 * profile by digest, so cache keys do not depend on where the converted file lives.
 */
export function runtimeProfileCompileArguments(
	profile: RuntimeProfile,
	identity = false,
): Array<string> {
	switch (profile.kind) {
		case "none":
			return [];
		case "generate":
			return ["-fprofile-instr-generate"];
		case "use":
			return profileUseArguments(
				identity ? `<runtime-profile:${profile.digest}>` : profile.path,
			);
	}
}

function profileUseArguments(file: string): Array<string> {
	return [
		`-fprofile-instr-use=${file}`,
		// Functions changed since training, or never reached by it, keep their static
		// heuristics instead of warning once each.
		"-Wno-profile-instr-out-of-date",
		"-Wno-profile-instr-unprofiled",
	];
}

/** An instrumented runtime needs the compiler's profile runtime at the final link. */
export function runtimeProfileLinkArguments(profile: RuntimeProfile): Array<string> {
	return profile.kind === "generate" ? ["-fprofile-instr-generate"] : [];
}
