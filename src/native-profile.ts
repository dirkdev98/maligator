import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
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

/**
 * The profile an application asks for: `generate` instruments the whole program, and
 * `use` compiles it with counts from files or a directory of them in any format
 * `llvm-profdata` reads.
 */
export type ProgramProfileRequest =
	| { readonly kind: "generate" }
	| { readonly kind: "use"; readonly path: string };

/**
 * The code a profile covers. The committed profile holds counts for the handwritten
 * runtime only; an application's profile covers the runtime and its generated code.
 */
export type ProfileScope = "runtime" | "program";

/** How a build compiles with respect to a clang profile. */
export type NativeProfile =
	| { readonly kind: "none" }
	| { readonly kind: "generate"; readonly scope: ProfileScope }
	| {
			readonly kind: "use";
			readonly scope: ProfileScope;
			readonly path: string;
			readonly digest: string;
	  };

const NO_PROFILE: NativeProfile = Object.freeze({ kind: "none" });
const PROFILE_INPUT = /\.(?:profraw|profdata|proftext)$/;
const INDEXED_OUTPUT = "merged.profdata";
const UNUSABLE_OUTPUT = "unusable.txt";
const PROFILE_PRODUCER = artifactProducer("native-profile", 1, "llvm-profdata");

/**
 * Resolves the profile of a production build. An application's own request wins; it
 * fails the build when the toolchain cannot use the profile, because the application
 * asked for it. Otherwise the runtime compiles with its committed profile when the
 * toolchain can read it, and exactly as it would without one when it cannot.
 */
export function resolveNativeProfile(context: NativeBuildContext): NativeProfile {
	const request = context.programProfile;
	const profiled =
		context.plan.mode === "production" && sanitizerMode(context.environment) === "none";
	if (request !== undefined && !profiled)
		throw new Error(
			"profile-guided builds require a production build without sanitizers",
		);
	if (!profiled) return NO_PROFILE;
	if (request?.kind === "generate")
		return Object.freeze({ kind: "generate", scope: "program" });
	if (request?.kind === "use") return programProfile(context, request.path);
	const mode = runtimeProfileMode(context.environment);
	if (mode === "generate") return Object.freeze({ kind: "generate", scope: "runtime" });
	const source = path.join(context.runtimeDirectory, RUNTIME_PROFILE_FILE);
	if (
		mode === "off" ||
		context.toolchain.tools.profdata === undefined ||
		!existsSync(source)
	)
		return NO_PROFILE;
	const converted = convertedProfile(context, [source]);
	const indexed = converted.outputs.find((output) => output.name === INDEXED_OUTPUT);
	return indexed === undefined
		? NO_PROFILE
		: Object.freeze({
				kind: "use",
				scope: "runtime",
				path: indexed.path,
				digest: indexed.digest,
			});
}

function programProfile(context: NativeBuildContext, input: string): NativeProfile {
	if (context.toolchain.tools.profdata === undefined)
		throw new Error(
			`building with a profile needs the llvm-profdata of ${context.toolchain.tools.cc.path}; run 'maligator doctor'`,
		);
	const resolved = path.resolve(input);
	if (!existsSync(resolved)) throw new Error(`profile ${input} does not exist`);
	const sources = statSync(resolved).isDirectory()
		? readdirSync(resolved)
				.filter((name) => PROFILE_INPUT.test(name))
				.sort()
				.map((name) => path.join(resolved, name))
		: [resolved];
	if (sources.length === 0)
		throw new Error(
			`profile directory ${input} holds no .profraw, .profdata or .proftext files`,
		);
	const converted = convertedProfile(context, sources);
	const indexed = converted.outputs.find((output) => output.name === INDEXED_OUTPUT);
	if (indexed === undefined) {
		const reason = converted.outputs.find((output) => output.name === UNUSABLE_OUTPUT);
		throw new Error(
			`the compiler cannot use the profile in ${input}${reason === undefined ? "" : `: ${readFileSync(reason.path, "utf8").trim()}`}`,
		);
	}
	return Object.freeze({
		kind: "use",
		scope: "program",
		path: indexed.path,
		digest: indexed.digest,
	});
}

/** Merges the inputs into the indexed format, cached by their contents and the tools. */
function convertedProfile(
	context: NativeBuildContext,
	sources: ReadonlyArray<string>,
): ArtifactAction {
	const profdata = context.toolchain.tools.profdata!;
	const compiler = context.runtimeObjectCompiler ?? context.toolchain.tools.cc;
	const action = artifactActionKey(PROFILE_PRODUCER, {
		sources: sources.map((source) => artifactFileDigest(source)),
		profdata: { path: profdata.path, version: profdata.version },
		compiler: { path: compiler.path, version: compiler.version, args: compiler.args },
		cc: context.toolchain.ccFingerprint,
		target: context.toolchain.target,
	});
	const read = (): ArtifactAction | undefined =>
		readArtifactAction(
			context.cacheDirectory,
			"native-profile",
			PROFILE_PRODUCER,
			action,
		);
	return (
		read() ??
		withArtifactActionLock(
			context.cacheDirectory,
			"native-profile",
			PROFILE_PRODUCER,
			action,
			() => read() ?? convertProfile(context, sources, action),
		)
	);
}

/**
 * Merges the inputs and checks that the compiler reads the result. A failure is cached
 * as well, so an unusable toolchain costs one attempt, not one per build.
 */
function convertProfile(
	context: NativeBuildContext,
	sources: ReadonlyArray<string>,
	action: string,
): ArtifactAction {
	const profdata = context.toolchain.tools.profdata!;
	const compiler = context.runtimeObjectCompiler ?? context.toolchain.tools.cc;
	const workRoot = path.join(context.cacheDirectory, "work", "native-profile");
	mkdirSync(workRoot, { recursive: true });
	const directory = mkdtempSync(path.join(workRoot, "convert-"));
	try {
		const indexed = path.join(directory, INDEXED_OUTPUT);
		const probe = path.join(directory, "probe.c");
		writeFileSync(probe, "int mal_profile_probe(void) { return 0; }\n");
		let publication = { name: INDEXED_OUTPUT, file: indexed };
		try {
			runNativeCommand(
				context,
				profdata.path,
				toolArguments(profdata, ["merge", "--sparse", "-o", indexed, ...sources]),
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
			"native-profile",
			PROFILE_PRODUCER,
			action,
			[publication],
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/**
 * Compiler arguments for one translation unit the profile covers. The identity form
 * names the profile by digest, so cache keys do not depend on where the converted
 * file lives.
 */
export function profileCompileArguments(
	profile: NativeProfile,
	identity = false,
): Array<string> {
	switch (profile.kind) {
		case "none":
			return [];
		case "generate":
			return ["-fprofile-instr-generate"];
		case "use":
			return profileUseArguments(identity ? `<profile:${profile.digest}>` : profile.path);
	}
}

/** Generated application units take only a profile that covers the whole program. */
export function generatedProfileCompileArguments(
	profile: NativeProfile,
	identity = false,
): Array<string> {
	return profile.kind !== "none" && profile.scope === "program"
		? profileCompileArguments(profile, identity)
		: [];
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

/** An instrumented build needs the compiler's profile runtime at the final link. */
export function profileLinkArguments(profile: NativeProfile): Array<string> {
	return profile.kind === "generate" ? ["-fprofile-instr-generate"] : [];
}
