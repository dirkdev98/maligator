import { readFileSync } from "node:fs";
import { INTL_DATA_DIRECTORY } from "../src/driver/intl-data.ts";
import { PACK_TARGETS } from "../src/driver/pack.ts";
import { LINKER_EXECUTABLE, LLVM_SOURCE, MACOS_BUILTINS } from "../src/linker-release.ts";
import { PLATFORM_MODULES } from "../src/platform/catalog.ts";
import {
	RELEASED_PACK_VARIANTS,
	RUNTIME_PACKAGE_MANIFEST,
	runtimePackageName,
} from "../src/runtime-package.ts";
import { PINNED_ZIG_VERSION } from "../src/toolchain-fetch.ts";
import { MALIGATOR_VERSION } from "../src/version.ts";

function pinnedValue(file: string, pattern: RegExp): string {
	const text = readFileSync(new URL(file, import.meta.url), "utf8");
	const value = pattern.exec(text)?.[1];
	if (value === undefined) throw new Error(`expected release provenance in ${file}`);
	return value;
}

const cargoLock = readFileSync(
	new URL("../runtime/rust/Cargo.lock", import.meta.url),
	"utf8",
);

function crateVersion(name: string): string {
	const versions = cargoLock
		.split("[[package]]")
		.filter((record) => record.includes(`\nname = "${name}"\n`))
		.map((record) => /^version = "([^"]+)"$/m.exec(record)?.[1]);
	if (versions.length !== 1 || versions[0] === undefined)
		throw new Error(`expected one ${name} version in runtime/rust/Cargo.lock`);
	return versions[0];
}

const ringVersion = crateVersion("ring");
const ringArchive = `lib/native.ring.libring_core_${ringVersion.replaceAll(".", "_")}_`;
const zigVersion = `Zig ${PINNED_ZIG_VERSION}`;
const llvmLicense = "Apache-2.0 WITH LLVM-exception, with legacy notices";

export const releaseLicenseComponents = {
	maligator: {
		title: "Maligator",
		version: MALIGATOR_VERSION,
		source: "Maligator repository",
		license: "MIT",
	},
	llvm: {
		title: "LLVM",
		version: LLVM_SOURCE.version,
		source: "LLVM and LLD via scripts/linker.ts",
		license: llvmLicense,
	},
	llvmCompilerRt: {
		title: "LLVM compiler-rt",
		version: LLVM_SOURCE.version,
		source: "LLVM compiler-rt/lib/builtins via scripts/linker.ts",
		license: llvmLicense,
	},
	zig: {
		title: "Zig",
		version: zigVersion,
		source: "Zig src/libs/glibc.zig",
		license: "MIT",
	},
	glibc: {
		title: "glibc link inputs",
		version: zigVersion,
		source: "Zig lib/libc/glibc",
		license:
			"LGPL-2.1-or-later, with the linking exception on the files identified below",
	},
	zigCompilerRt: {
		title: "Zig compiler-rt",
		version: zigVersion,
		source:
			"Zig lib/compiler_rt.zig and lib/compiler_rt, including ports from musl and LLVM",
		license: "MIT, with musl and LLVM notices",
	},
	libcxx: {
		title: "Zig libc++",
		version: zigVersion,
		source: "Zig lib/libcxx",
		license: llvmLicense,
	},
	libcxxabi: {
		title: "Zig libc++abi",
		version: zigVersion,
		source: "Zig lib/libcxxabi",
		license: llvmLicense,
	},
	libunwind: {
		title: "Zig libunwind",
		version: zigVersion,
		source: "Zig lib/libunwind",
		license: llvmLicense,
	},
	rust: {
		title: "Rust standard library",
		version: pinnedValue("../runtime/rust/rust-toolchain.toml", /^channel = "([^"]+)"$/m),
		source: "Rust library sources and runtime/rust/rust-toolchain.toml",
		license: "MIT OR Apache-2.0, with separate third-party notices",
	},
	crates: {
		title: "Rust crates",
		version: "versions in runtime/rust/Cargo.lock",
		source: "Cargo dependencies of runtime/rust",
		license: "per crate",
	},
	node: {
		title: "Node.js",
		version: "ports identified by upstream source",
		source: "Node.js source paths in the Notices derivation table",
		license: "MIT",
	},
	libuv: {
		title: "libuv",
		version: "port identified by upstream source",
		source: "libuv src/unix/fs.c",
		license: "MIT",
	},
	typescript: {
		title: "TypeScript",
		version: `revision ${pinnedValue("../src/compiler/frontend/scanner.ts", /^\/\/ ([0-9a-f]{40})/m)}`,
		source: "microsoft/TypeScript source paths in the Notices derivation table",
		license: "Apache-2.0",
	},
	llhttp: {
		title: "llhttp",
		version: pinnedValue("../runtime/vendor/llhttp/VERSION", /^([^\n]+)/),
		source: "runtime/vendor/llhttp",
		license: "MIT",
	},
	sqlite: {
		title: "SQLite",
		version: pinnedValue("../runtime/vendor/sqlite/README.md", /^- Version: (\S+)$/m),
		source: "runtime/vendor/sqlite",
		license: "public domain",
	},
	simdutf: {
		title: "simdutf",
		version: pinnedValue("../runtime/vendor/simdutf/README.md", /simdutf v([\d.]+)/),
		source: "runtime/vendor/simdutf",
		license: "MIT (selected from MIT OR Apache-2.0)",
	},
	unicode: {
		title: "Unicode data",
		version: pinnedValue("../runtime/src/unicode_data.h", /from Unicode ([\d.]+)\./),
		source: "Unicode Character Database via scripts/generate-unicode-data.ts",
		license: "Unicode-3.0",
	},
	cldr: {
		title: "Unicode CLDR",
		version: "revisions in the headers of the tables in runtime/intl-data/src",
		source: "Unicode CLDR and cldr-json",
		license: "Unicode-3.0",
	},
	tzdb: {
		title: "IANA Time Zone Database",
		version: pinnedValue(
			"../runtime/src/generated/intl_region_time_zones.h",
			/IANA tzdb (\S+)/,
		),
		source: "IANA tzdb zone.tab and the bundled TZif database in jiff-tzdb",
		license: "public domain",
	},
	ada: {
		title: "Ada URL",
		version: crateVersion("ada-url"),
		source: "runtime/rust/vendor/ada-url",
		license: "MIT OR Apache-2.0",
	},
	ring: {
		title: "ring",
		version: ringVersion,
		source: "ring in runtime/rust/Cargo.lock and its build script's native archives",
		license: "Apache-2.0 AND ISC, with BoringSSL and other notices",
	},
} as const;

export const glibcLinkSources = {
	[`libexec/${LINKER_EXECUTABLE}`]: [
		{ source: "csu/abi-note.S", linkingException: true },
		{ source: "csu/init.c", linkingException: false },
		{ source: "sysdeps/aarch64/start-2.33.S", linkingException: false },
		{ source: "sysdeps/x86_64/start-2.33.S", linkingException: true },
	],
	"lib/libc_nonshared.a": [
		{ source: "stdlib/atexit.c", linkingException: true },
		{ source: "stdlib/at_quick_exit.c", linkingException: true },
		{ source: "sysdeps/pthread/pthread_atfork.c", linkingException: true },
		{ source: "debug/stack_chk_fail_local.c", linkingException: true },
		{ source: "io/stat-2.32.c", linkingException: true },
		{ source: "io/fstat-2.32.c", linkingException: true },
		{ source: "io/lstat-2.32.c", linkingException: true },
		{ source: "io/stat64-2.32.c", linkingException: true },
		{ source: "io/fstat64-2.32.c", linkingException: true },
		{ source: "io/lstat64-2.32.c", linkingException: true },
		{ source: "io/fstatat-2.32.c", linkingException: true },
		{ source: "io/fstatat64-2.32.c", linkingException: true },
		{ source: "io/mknodat-2.32.c", linkingException: true },
		{ source: "io/mknod-2.32.c", linkingException: true },
		{ source: "csu/elf-init-2.33.c", linkingException: true },
	],
} as const;

const glibcStubs = [
	"lib/libc.so.6",
	"lib/libdl.so.2",
	"lib/libld.so.2",
	"lib/libm.so.6",
	"lib/libpthread.so.0",
	"lib/libresolv.so.2",
	"lib/librt.so.1",
	"lib/libutil.so.1",
];

const variantNames = RELEASED_PACK_VARIANTS.map(
	({ primordials, realms, runtimeCompiler }) =>
		[
			primordials,
			...(realms ? ["realms"] : []),
			...(runtimeCompiler ? ["eval"] : []),
		].join("-"),
);

type Component = keyof typeof releaseLicenseComponents;
type FileRecord = readonly [components: ReadonlyArray<Component>, source: string];

const runtimeComponents = ["maligator", "node", "unicode", "tzdb"] as const;
const hostComponents = ["maligator", "libuv", "llhttp", "sqlite"] as const;
const rustComponents = [
	"maligator",
	"node",
	"crates",
	"rust",
	"cldr",
	"tzdb",
	"simdutf",
] as const;
const linuxToolchainComponents = [
	"glibc",
	"zig",
	"zigCompilerRt",
	"libcxx",
	"libcxxabi",
	"libunwind",
] as const;
const nativeCliComponents = [
	...new Set<Component>([
		...runtimeComponents,
		...hostComponents,
		...rustComponents,
		...linuxToolchainComponents,
		"ada",
		"ring",
		"llvmCompilerRt",
	]),
];

const packFiles: ReadonlyMap<string, FileRecord> = new Map<string, FileRecord>([
	["include/ffi/mal_ffi.h", [["maligator"], "runtime/src/ffi/mal_ffi.h"]],
	["include/ffi/mal_ffi_api.h", [["maligator"], "runtime/src/ffi/mal_ffi_api.h"]],
	["objects/pack_main.o", [["maligator"], "runtime/pack and runtime/src"]],
	["lib/libmal_poc_image.a", [["maligator"], "runtime/pack"]],
	["lib/libmal_poc_installers.a", [["maligator"], "runtime/pack"]],
	["lib/libmal_runtime.a", [runtimeComponents, "runtime/src"]],
	["lib/libmal_host.a", [hostComponents, "runtime/src/host and runtime/vendor"]],
	["lib/libmal_engine.a", [["maligator"], "runtime/src"]],
	["lib/libmal_rust.a", [rustComponents, "runtime/rust"]],
	["lib/libmal_runtime_compiler.a", [["maligator"], "src/runtime-pack/prepare.ts"]],
	["lib/native.ada-url.libada.a", [["ada"], releaseLicenseComponents.ada.source]],
	[
		"lib/native.ada-url.libcxx-noexceptions.a",
		[["libcxx", "libcxxabi", "maligator"], "src/rust-build.ts and runtime/rust/cxx"],
	],
	[`${ringArchive}.a`, [["ring"], releaseLicenseComponents.ring.source]],
	[`${ringArchive}_test.a`, [["ring"], releaseLicenseComponents.ring.source]],
	[
		"lib/libSystem.B.tbd",
		[["maligator"], "src/runtime-pack/system-stubs.ts and macOS export names"],
	],
	[
		"lib/libc++.1.tbd",
		[["maligator"], "src/runtime-pack/system-stubs.ts and macOS export names"],
	],
	[
		`lib/${MACOS_BUILTINS}`,
		[["llvmCompilerRt"], releaseLicenseComponents.llvmCompilerRt.source],
	],
	[
		"lib/libcompiler_rt.a",
		[["zigCompilerRt"], releaseLicenseComponents.zigCompilerRt.source],
	],
	["lib/libc++.a", [["libcxx"], releaseLicenseComponents.libcxx.source]],
	["lib/libc++abi.a", [["libcxxabi"], releaseLicenseComponents.libcxxabi.source]],
	["lib/libunwind.a", [["libunwind"], releaseLicenseComponents.libunwind.source]],
	["objects/linux_start.o", [["maligator"], "runtime/pack/linux_start.c"]],
	["lib/libc_nonshared.a", [["glibc"], "Zig lib/libc/glibc"]],
	...glibcStubs.map((file): [string, FileRecord] => [
		file,
		[["zig", "glibc"], "Zig lib/libc/glibc/abilists and src/libs/glibc.zig"],
	]),
]);

const intlDataRecord: FileRecord = [
	["maligator", "crates", "cldr"],
	"runtime/intl-data and the data crates in its Cargo.lock",
];

const runtimeMetadata: ReadonlyMap<string, FileRecord> = new Map(
	[RUNTIME_PACKAGE_MANIFEST, ...variantNames.map((name) => `${name}.json`)].map(
		(file): [string, FileRecord] => [file, [["maligator"], "scripts/release-runtime.ts"]],
	),
);

const packageFiles: ReadonlyMap<string, FileRecord> = new Map<string, FileRecord>([
	["bin/maligator", [nativeCliComponents, "scripts/release.ts, src and runtime"]],
	[
		`libexec/${LINKER_EXECUTABLE}`,
		[["llvm", ...linuxToolchainComponents], releaseLicenseComponents.llvm.source],
	],
	["bin/maligator.js", [["maligator"], "npm/cli/bin/maligator.js"]],
	["index.js", [["maligator"], "npm/cli/index.js"]],
	["index.d.ts", [["maligator"], "src/public-api.d.ts"]],
	["platform-api.d.ts", [["maligator"], "src/platform-api.d.ts"]],
	...PLATFORM_MODULES.map(({ declarationFile }): [string, FileRecord] => [
		declarationFile,
		[["maligator"], `src/${declarationFile}`],
	]),
	["README.md", [["maligator"], "npm/cli/README.md"]],
	["package.json", [["maligator"], "scripts/release.ts"]],
	["artifact.json", [["maligator"], "src/build-artifact.ts"]],
	["SHA256SUMS", [["maligator"], "src/build-artifact.ts"]],
	["LICENSE", [["maligator"], "LICENSE"]],
	["THIRD_PARTY_NOTICES.md", [["maligator"], "scripts/generate-third-party-notices.ts"]],
]);

const runtimePackagePrefixes = PACK_TARGETS.map(
	(target) => `node_modules/${runtimePackageName(target)}/`,
);

function runtimeFileRecord(file: string): FileRecord | undefined {
	if (file.startsWith(`${INTL_DATA_DIRECTORY}/`)) return intlDataRecord;
	const direct = runtimeMetadata.get(file) ?? packFiles.get(file);
	if (direct !== undefined) return direct;
	const parts = file.split("/");
	const variant = parts.at(-2);
	if (variant === undefined || !variantNames.includes(variant)) return undefined;
	parts.splice(-2, 1);
	return packFiles.get(parts.join("/"));
}

const runtimePackageMetadata = new Set([
	"package.json",
	"LICENSE",
	"THIRD_PARTY_NOTICES.md",
]);

/** Return unrecorded paths relative to an npm package or the root of a release archive. */
export function missingReleaseLicenses(files: ReadonlyArray<string>): Array<string> {
	return files.filter((file) => {
		const prefix = runtimePackagePrefixes.find((candidate) => file.startsWith(candidate));
		if (prefix === undefined)
			return !packageFiles.has(file) && runtimeFileRecord(file) === undefined;
		const relative = file.slice(prefix.length);
		return (
			!runtimePackageMetadata.has(relative) && runtimeFileRecord(relative) === undefined
		);
	});
}

/** Every component must have exactly one top-level section in the generated notices. */
export function assertReleaseNotices(document: string): void {
	const headings = Array.from(document.matchAll(/^## (.+)$/gm), (match) => match[1]);
	for (const { title } of Object.values(releaseLicenseComponents)) {
		if (headings.filter((heading) => heading === title).length !== 1)
			throw new Error(`third-party notices need exactly one section for ${title}`);
	}
}
