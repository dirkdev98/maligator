import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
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
import { sanitizerMode } from "./build-flags.ts";
import type { NativeBuildContext } from "./native-build-context.ts";
import { runNativeCommand } from "./native-command.ts";
import { toolArguments } from "./toolchain.ts";

/**
 * The runtime's training profile, relative to the runtime directory. LLVM's text format
 * is the one every release reads; builds convert it with the compiler's own release.
 */
export const RUNTIME_PROFILE_FILE = "profile/runtime.proftext";

/**
 * What a runtime build asks of Clang's profile-guided optimization: `generate`
 * instruments the C, and `use` compiles it with the counts of an LLVM text profile.
 */
export type ClangProfileRequest =
	| { readonly kind: "none" }
	| { readonly kind: "generate" }
	| { readonly kind: "use"; readonly path: string };

/** How a build compiles with respect to a Clang profile. */
export type NativeProfile =
	| {
			readonly kind: "none";
			/** Why the profile the build asked for is not used. */
			readonly reason?: string;
	  }
	| { readonly kind: "generate" }
	| {
			readonly kind: "use";
			readonly path: string;
			readonly digest: string;
	  };

const INDEXED_OUTPUT = "merged.profdata";
const UNUSABLE_OUTPUT = "unusable.txt";
const PROFILE_PRODUCER = artifactProducer("native-profile", 1, "llvm-profdata");

/**
 * Resolves the profile a build compiles with. A checkout whose tools cannot use the
 * counts builds without them and keeps the reason, which a release reports.
 */
export function resolveNativeProfile(context: NativeBuildContext): NativeProfile {
	const request = context.clangProfile;
	if (request.kind === "none") return request;
	// Sanitized code runs at -O1 for its reports, not for speed.
	if (sanitizerMode(context.environment) !== "none")
		return { kind: "none", reason: "a sanitized runtime compiles without a profile" };
	if (request.kind === "generate") return request;
	if (context.toolchain.tools.profdata === undefined)
		return {
			kind: "none",
			reason: `the llvm-profdata of ${context.toolchain.tools.cc.version} was not found`,
		};
	if (!existsSync(request.path))
		return { kind: "none", reason: `${request.path} does not exist` };
	const converted = convertedProfile(context, request.path);
	const [output] = converted.outputs;
	return output!.name === INDEXED_OUTPUT
		? { kind: "use", path: output!.path, digest: output!.digest }
		: {
				kind: "none",
				reason: `the compiler cannot use ${request.path}: ${readFileSync(output!.path, "utf8").trim()}`,
			};
}

/** The profile in the indexed format, cached by its contents and the tools. */
function convertedProfile(context: NativeBuildContext, source: string): ArtifactAction {
	const profdata = context.toolchain.tools.profdata!;
	const compiler = context.runtimeObjectCompiler ?? context.toolchain.tools.cc;
	const action = artifactActionKey(PROFILE_PRODUCER, {
		source: artifactFileDigest(source),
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
			() => read() ?? convertProfile(context, source, action),
		)
	);
}

/**
 * Converts the profile and checks that the compiler reads the result. A failure is
 * cached as well, so an unusable toolchain costs one attempt, not one per build.
 */
function convertProfile(
	context: NativeBuildContext,
	source: string,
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
				toolArguments(profdata, ["merge", "-o", indexed, source]),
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
			// Threads that race on a plain counter can leave a branch with more runs than its
			// function, which Clang reads as a branch that is never taken.
			return ["-fprofile-instr-generate", "-fprofile-update=atomic"];
		case "use":
			return profileUseArguments(identity ? `<profile:${profile.digest}>` : profile.path);
	}
}

function profileUseArguments(file: string): Array<string> {
	return [
		`-fprofile-instr-use=${file}`,
		// Functions changed since training, or never reached by it, keep their static
		// heuristics instead of warning once each. `profileFit` names them for a release.
		"-Wno-profile-instr-out-of-date",
		"-Wno-profile-instr-unprofiled",
	];
}

/**
 * Compiler arguments that write a translation unit's instrumentation as LLVM IR. The
 * compiler identifies the shape of every function there before it optimizes any away,
 * so `instrumentedFunctions` finds the ones no program links as well.
 */
export const INSTRUMENTATION_ARGUMENTS = [
	"-fprofile-instr-generate",
	"-Xclang",
	"-disable-llvm-passes",
	"-emit-llvm",
	"-S",
];

/**
 * A function as Clang's profiles identify it. A static function's name starts with its
 * file's. The hash covers the function's control flow, and counts recorded for another
 * hash don't fit.
 */
export interface ProfiledFunction {
	readonly name: string;
	readonly hash: string;
	readonly counters: ReadonlyArray<string>;
}

/** The functions in the IR that `INSTRUMENTATION_ARGUMENTS` write, with zero counts. */
export function instrumentedFunctions(ir: string): Array<ProfiledFunction> {
	const names = new Map<string, string>();
	for (const [, symbol, text] of ir.matchAll(
		/^(@"?__profn_[^ ]+) = .* c"((?:[^"\\]|\\[0-9A-F]{2})*)"/gm,
	))
		names.set(
			symbol!,
			text!.replaceAll(/\\([0-9A-F]{2})/g, (_, code: string) =>
				String.fromCharCode(Number.parseInt(code, 16)),
			),
		);
	const functions = new Map<string, ProfiledFunction>();
	for (const [, symbol, hash, counters] of ir.matchAll(
		/call void @llvm\.instrprof\.increment\(ptr (@"?__profn_[^,]+), i64 (-?\d+), i32 (\d+), i32 0\)/g,
	)) {
		const name = names.get(symbol!);
		if (name === undefined)
			throw new Error(`the instrumentation of ${symbol} has no name`);
		functions.set(name, {
			name,
			// IR prints the unsigned hash as a signed number.
			hash: BigInt.asUintN(64, BigInt(hash!)).toString(),
			counters: Array.from({ length: Number(counters) }, () => "0"),
		});
	}
	return [...functions.values()];
}

/** Reads an LLVM text profile of Clang's instrumentation. */
export function parseProfile(text: string): Array<ProfiledFunction> {
	return text
		.split(/\n{2,}/)
		.map((record) => record.split("\n").filter((line) => line !== ""))
		.filter((lines) => lines.length > 0)
		.map((lines) => {
			const [name, hashTitle, hash, countTitle, count, valueTitle, ...counters] = lines;
			if (
				hashTitle !== "# Func Hash:" ||
				countTitle !== "# Num Counters:" ||
				valueTitle !== "# Counter Values:" ||
				Number(count) !== counters.length ||
				!counters.every((value) => /^\d+$/.test(value))
			)
				throw new Error(`the profile has an unexpected record for ${name}`);
			return { name: name!, hash: hash!, counters };
		});
}

export function formatProfile(functions: ReadonlyArray<ProfiledFunction>): string {
	return functions
		.map(({ name, hash, counters }) =>
			[
				name,
				"# Func Hash:",
				hash,
				"# Num Counters:",
				counters.length,
				"# Counter Values:",
				...counters,
				"\n",
			].join("\n"),
		)
		.join("");
}

const functionKey = ({ name, hash }: ProfiledFunction) => `${name}\n${hash}`;
const reached = ({ counters }: ProfiledFunction) =>
	counters.some((count) => count !== "0");

/**
 * Adds a function that training never reached with zero counts, so that a profile
 * holds every function of the runtime it was trained on.
 */
export function withUnreachedFunctions(
	trained: ReadonlyArray<ProfiledFunction>,
	compiled: ReadonlyArray<ProfiledFunction>,
): Array<ProfiledFunction> {
	const known = new Set(trained.map(functionKey));
	const added = new Map(
		compiled.flatMap((entry) => {
			const key = functionKey(entry);
			return known.has(key) ? [] : [[key, entry] as const];
		}),
	);
	return [...trained, ...added.values()];
}

/**
 * Drops the functions no target's training reached. Zero counts would make Clang
 * optimize them for size, while a function without counts keeps its static heuristics.
 * A name whose other shape has counts keeps its zeros: without them its counts look
 * stale on the target, or in the installer, that compiles this shape.
 */
export function withoutUnreachedFunctions(
	functions: ReadonlyArray<ProfiledFunction>,
): Array<ProfiledFunction> {
	const names = new Set(functions.filter(reached).map(({ name }) => name));
	return functions.filter(({ name }) => names.has(name));
}

/**
 * Gives every shape of a function the runs of all its shapes. Targets can compile one
 * function to different control flow, so each shape holds the counts of its own targets,
 * while a caller with a single shape holds the counts of all of them. Clang inlines the
 * function into that caller with too few runs and takes its hot path for cold.
 */
export function withRunsOfEveryShape(
	functions: ReadonlyArray<ProfiledFunction>,
): Array<ProfiledFunction> {
	const runs = new Map<string, bigint>();
	// The first counter of a function counts its calls.
	for (const { name, counters } of functions)
		runs.set(name, (runs.get(name) ?? 0n) + BigInt(counters[0]!));
	return functions.map((entry) => {
		const own = BigInt(entry.counters[0]!);
		const all = runs.get(entry.name)!;
		if (own === 0n || own === all) return entry;
		const counters = entry.counters.map((count) => String((BigInt(count) * all) / own));
		return { ...entry, counters };
	});
}

interface ProfileFit {
	/** Functions that compile with counts. */
	readonly trained: number;
	/** Functions training never reached. */
	readonly unreached: number;
	/** Names of functions whose control flow changed since training. */
	readonly stale: ReadonlyArray<string>;
}

/** Compares the functions a runtime compiles with the profile it compiles them with. */
export function profileFit(
	compiled: ReadonlyArray<ProfiledFunction>,
	profile: ReadonlyArray<ProfiledFunction>,
): ProfileFit {
	const names = new Set(profile.map(({ name }) => name));
	const counts = new Map(profile.map((entry) => [functionKey(entry), reached(entry)]));
	const unique = new Map(compiled.map((entry) => [functionKey(entry), entry]));
	const stale: Array<string> = [];
	let trained = 0;
	let unreached = 0;
	for (const [key, { name }] of unique) {
		const known = counts.get(key);
		if (known === true) trained++;
		else if (known === undefined && names.has(name)) stale.push(name);
		else unreached++;
	}
	return { trained, unreached, stale: stale.sort() };
}
