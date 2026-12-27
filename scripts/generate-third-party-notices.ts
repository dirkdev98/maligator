import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { cargoCacheDirectory } from "../src/cache-root.ts";
import { PACK_TARGETS } from "../src/driver/pack.ts";
import { PINNED_ZIG_VERSION } from "../src/toolchain-fetch.ts";
import {
	assertReleaseNotices,
	glibcLinkSources,
	releaseLicenseComponents,
} from "./release-licenses.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.join(root, "THIRD_PARTY_NOTICES.md");
const check = process.argv.includes("--check");
// Repository license texts for crates that publish no license file.
const crateLicenses = path.join(root, "runtime/vendor/crate-licenses");
const toolchainLicenses = "runtime/vendor/toolchain-licenses";
const DERIVED_HEADER = "// Portions derived from ";

// Apache-2.0 asks for the copyright and for a notice of the changes in each file.
const TYPESCRIPT_NOTICES: ReadonlyArray<RegExp> = [
	/^\/\/ Copyright \(c\) Microsoft Corporation\./m,
	/ microsoft\/TypeScript at revision\s+(\/\/ )?[0-9a-f]{40}\b/,
	/^\/\/ Changed by Maligator: \S/m,
];

interface Derivation {
	file: string;
	upstream: string;
}

// Files that translate upstream code closely enough to carry its notice.
const NODE_DERIVED: Array<Derivation> = [
	{
		file: "runtime/src/runtime/node_assert_strict.c",
		upstream: "lib/internal/assert/assertion_error.js, lib/internal/assert/myers_diff.js",
	},
	{
		file: "runtime/src/runtime/node_buffer.c",
		upstream: "lib/buffer.js, src/node_buffer.cc",
	},
	{
		file: "runtime/src/runtime/node_crypto.c",
		upstream:
			"lib/internal/crypto/hash.js, lib/internal/crypto/cipher.js, lib/internal/crypto/keygen.js, lib/internal/streams/lazy_transform.js",
	},
	{
		file: "runtime/src/runtime/node_deep_equal.c",
		upstream: "lib/internal/util/comparisons.js",
	},
	{
		file: "runtime/src/runtime/node_diagnostics_channel.c",
		upstream: "lib/diagnostics_channel.js",
	},
	{ file: "runtime/src/runtime/node_dns.c", upstream: "lib/dns.js" },
	{ file: "runtime/src/runtime/node_dotenv.c", upstream: "src/node_dotenv.cc" },
	{
		file: "runtime/src/runtime/node_fs.c",
		upstream: "lib/internal/fs/cp/cp.js, lib/internal/fs/cp/cp-sync.js, src/node_file.cc",
	},
	{ file: "runtime/src/runtime/node_http.c", upstream: "lib/_http_outgoing.js" },
	{
		file: "runtime/src/runtime/node_inspect.c",
		upstream: "lib/internal/util/inspect.js",
	},
	{ file: "runtime/src/runtime/node_dgram.c", upstream: "lib/dgram.js" },
	{ file: "runtime/src/runtime/node_module.c", upstream: "lib/internal/util/inspect.js" },
	{ file: "runtime/src/runtime/node_net.c", upstream: "lib/net.js, lib/_tls_wrap.js" },
	{ file: "runtime/src/runtime/node_path.c", upstream: "lib/path.js" },
	{
		file: "runtime/src/runtime/node_url.c",
		upstream: "lib/url.js, lib/internal/querystring.js",
	},
	{
		file: "runtime/src/runtime/node_stream.c",
		upstream:
			"lib/internal/streams/compose.js, lib/internal/streams/duplex.js, lib/internal/streams/duplexify.js, lib/internal/streams/from.js, lib/internal/streams/pipeline.js, lib/internal/streams/readable.js, lib/internal/streams/utils.js, lib/internal/streams/writable.js",
	},
	{ file: "runtime/src/runtime/node_tls.c", upstream: "lib/tls.js, lib/_tls_wrap.js" },
	{ file: "runtime/src/runtime/node_util.c", upstream: "lib/util.js" },
	{ file: "runtime/src/runtime/node_util_mime.c", upstream: "lib/internal/mime.js" },
	{ file: "runtime/src/runtime/http_mime.c", upstream: "lib/internal/mime.js" },
	{ file: "runtime/rust/src/x509.rs", upstream: "src/crypto/crypto_common.cc" },
	{ file: "runtime/rust/src/zlib/zstd.rs", upstream: "src/node_zlib.cc" },
];

const LIBUV_DERIVED: Array<Derivation> = [
	{ file: "runtime/src/host/posix_fs.c", upstream: "src/unix/fs.c uv_fs_copyfile" },
];

const TYPESCRIPT_DERIVED: Array<Derivation> = [
	{
		file: "src/compiler/frontend/scanner.ts",
		upstream: "tsc/internal/scanner/scanner.go",
	},
	{
		file: "src/compiler/frontend/tokens.ts",
		upstream:
			"tsc/internal/ast/kind_generated.go, tsc/internal/ast/tokenflags.go, tsc/internal/scanner/scanner.go",
	},
];

function read(relative: string): string {
	return readFileSync(path.join(root, relative), "utf8").trimEnd();
}

function fence(text: string): string {
	return ["```text", text, "```"].join("\n");
}

// A derived file must be listed, so its upstream notice cannot silently go missing.
function checkDerivedFilesListed(): void {
	const listed = new Set(
		[...NODE_DERIVED, ...LIBUV_DERIVED, ...TYPESCRIPT_DERIVED].map((entry) => entry.file),
	);
	const unlisted: Array<string> = [];
	for (const directory of ["runtime/src", "runtime/rust/src", "src", "scripts", "tests"])
		for (const entry of readdirSync(path.join(root, directory), {
			recursive: true,
			withFileTypes: true,
		})) {
			if (!entry.isFile() || !/\.(c|h|rs|[cm]?[jt]s)$/.test(entry.name)) continue;
			const file = path.relative(root, path.join(entry.parentPath, entry.name));
			if (read(file).startsWith(DERIVED_HEADER) && !listed.has(file)) unlisted.push(file);
		}
	if (unlisted.length > 0)
		throw new Error(
			`derived files missing from scripts/generate-third-party-notices.ts: ${unlisted.join(", ")}`,
		);
}

function derivationTable(
	project: string,
	license: string,
	entries: Array<Derivation>,
	notices: ReadonlyArray<RegExp> = [],
): string {
	for (const entry of entries) {
		const header = `${DERIVED_HEADER}${project} ${entry.upstream} (${license}); see THIRD_PARTY_NOTICES.md.`;
		if (read(entry.file).split("\n", 1)[0] !== header) {
			throw new Error(`${entry.file} must start with the line: ${header}`);
		}
		const comment = /^(\/\/.*\n)+/.exec(read(entry.file))![0];
		for (const notice of notices)
			if (!notice.test(comment))
				throw new Error(`${entry.file} must have ${notice} in the comment at its start`);
	}
	return [
		"| Maligator file | Upstream source |",
		"| --- | --- |",
		...entries.map((entry) => `| \`${entry.file}\` | ${entry.upstream} |`),
	].join("\n");
}

interface CargoPackage {
	id: string;
	name: string;
	version: string;
	license: string | null;
	license_file: string | null;
	manifest_path: string;
	source: string | null;
}

interface CargoMetadata {
	packages: Array<CargoPackage>;
	resolve: {
		root: string | null;
		nodes: Array<{
			id: string;
			deps: Array<{ pkg: string; dep_kinds: Array<{ kind: string | null }> }>;
		}>;
	};
}

// The pinned toolchain's cargo needs its own rustc on PATH, which rustup proxies may not provide.
function cargoMetadata(directory: string): CargoMetadata {
	const cwd = path.join(root, "runtime/rust");
	const cargo = execFileSync("rustup", ["which", "cargo"], {
		cwd,
		encoding: "utf8",
	}).trim();
	const text = execFileSync(
		cargo,
		[
			"metadata",
			"--manifest-path",
			path.join(root, directory, "Cargo.toml"),
			"--format-version",
			"1",
			"--locked",
			"--all-features",
			...PACK_TARGETS.flatMap((target) => ["--filter-platform", target]),
		],
		{
			cwd,
			encoding: "utf8",
			maxBuffer: 1 << 28,
			env: {
				...process.env,
				PATH: `${path.dirname(cargo)}${path.delimiter}${process.env.PATH ?? ""}`,
				CARGO_HOME: cargoCacheDirectory(),
			},
		},
	);
	return JSON.parse(text) as CargoMetadata;
}

// Build scripts and dev-dependencies never reach a linked binary; only normal edges count.
function linkedPackages(metadata: CargoMetadata): Array<CargoPackage> {
	const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
	const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
	const rootId = metadata.resolve.root;
	if (rootId === null) throw new Error("cargo metadata did not report a root package");
	const seen = new Set<string>();
	const pending = [rootId];
	while (pending.length > 0) {
		const id = pending.pop()!;
		if (seen.has(id)) continue;
		seen.add(id);
		for (const dep of nodes.get(id)?.deps ?? []) {
			if (dep.dep_kinds.some((kind) => kind.kind === null)) pending.push(dep.pkg);
		}
	}
	return [...seen]
		.map((id) => packages.get(id)!)
		.filter((pkg) => pkg.id !== rootId)
		.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

const LICENSE_FILE = /^(licen[cs]e|copying|copyright|notice|unlicense)([-._].*)?$/i;

function licenseFiles(pkg: CargoPackage): Array<string> {
	const directory = path.dirname(pkg.manifest_path);
	const files = readdirSync(directory)
		.filter((name) => LICENSE_FILE.test(name))
		.map((name) => path.join(directory, name));
	if (pkg.license_file !== null) {
		const declared = path.resolve(directory, pkg.license_file);
		if (!files.includes(declared)) files.push(declared);
	}
	const repository = path.join(crateLicenses, pkg.name, "LICENSE");
	if (files.length === 0 && existsSync(repository)) files.push(repository);
	return files.sort();
}

function rustSection(crates: ReadonlyArray<CargoPackage>): string {
	const texts = new Map<string, { text: string; users: Array<string> }>();
	const missing: Array<string> = [];
	for (const pkg of crates) {
		const label = `${pkg.name} ${pkg.version}${pkg.license === null ? "" : ` (${pkg.license})`}`;
		const files = licenseFiles(pkg);
		if (files.length === 0) missing.push(`${pkg.name} ${pkg.version}`);
		for (const file of files) {
			const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n").trimEnd();
			const key = createHash("sha256").update(text).digest("hex");
			const entry = texts.get(key) ?? { text, users: [] };
			entry.users.push(`${label}: ${path.basename(file)}`);
			texts.set(key, entry);
		}
	}
	const lines = [
		"## Rust crates",
		"",
		"The released targets link these crates through `runtime/rust/Cargo.lock`, or data that",
		"`runtime/intl-data` takes from them. Each license text below is followed by the crates that",
		"ship it; dual-licensed crates list every text they provide, and the recipient may choose among",
		"the alternatives their license expression offers.",
		"",
		"| Crate | Version | License |",
		"| --- | --- | --- |",
		...crates.map(
			(pkg) => `| ${pkg.name} | ${pkg.version} | ${pkg.license ?? "see license file"} |`,
		),
	];
	if (missing.length > 0)
		throw new Error(
			`crates without a license text; add their repository's LICENSE under ${path.relative(root, crateLicenses)}: ${missing.join(", ")}`,
		);
	for (const entry of [...texts.values()].sort((a, b) =>
		a.users[0]!.localeCompare(b.users[0]!),
	)) {
		lines.push("", `### ${entry.users[0]}`, "");
		if (entry.users.length > 1) {
			lines.push(
				"Also shipped by:",
				"",
				...entry.users.slice(1).map((user) => `- ${user}`),
				"",
			);
		}
		lines.push(fence(entry.text));
	}
	return lines.join("\n");
}

const sqliteDedication = read("runtime/vendor/sqlite/README.md")
	.split("\n")
	.filter(
		(line) => line.includes("public domain") || line.includes("sqlite.org/copyright"),
	)
	.join("\n");

const components = releaseLicenseComponents;

function componentSection(
	component: (typeof components)[keyof typeof components],
	...body: ReadonlyArray<string>
): string {
	return [
		`## ${component.title}`,
		"",
		`Source: ${component.source} (${component.version}). License: ${component.license}.`,
		"",
		...body,
	].join("\n");
}

const llvmText = read("linker/licenses/LLVM.txt");
const llvmLegacyMarker = "Legacy LLVM License (";
const llvmCommon = llvmText.slice(0, llvmText.indexOf(llvmLegacyMarker));

function llvmLegacyLicense(file: string): string {
	const text = read(file);
	if (!text.startsWith(llvmCommon) || !text.includes(llvmLegacyMarker))
		throw new Error(`${file} differs from the common LLVM license text`);
	return fence(text.slice(llvmCommon.length));
}

function llvmLicenseSection(
	component: (typeof components)["llvmCompilerRt" | "libcxx" | "libcxxabi" | "libunwind"],
	file: string,
): string {
	return componentSection(
		component,
		"The Apache-2.0 license and LLVM exception appear in the LLVM section above.",
		"",
		llvmLegacyLicense(file),
	);
}

const glibcSourceTable = [
	"| Packed file | Source in `lib/libc/glibc` | License | Linking exception |",
	"| --- | --- | --- | --- |",
	...Object.entries(glibcLinkSources).flatMap(([file, entries]) =>
		entries.map(
			({ source, linkingException }) =>
				`| \`${file}\` | \`${source}\` | LGPL-2.1-or-later | ${linkingException ? "Yes" : "No"} |`,
		),
	),
].join("\n");

const linkedCrates = linkedPackages(cargoMetadata("runtime/rust"));
const crates = [
	...linkedCrates,
	// The crates whose data the locale data files of a pack hold.
	...linkedPackages(cargoMetadata("runtime/intl-data")).filter(
		({ name, version }) =>
			/^icu_\w+_data$/.test(name) &&
			!linkedCrates.some((crate) => crate.name === name && crate.version === version),
	),
].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
function crateArchiveSection(
	name: string,
	component: (typeof components)["ada" | "ring"],
): string {
	if (!crates.some((crate) => crate.name === name && crate.version === component.version))
		throw new Error(`expected ${component.title} in the linked Rust crate notices`);
	return componentSection(
		component,
		"The full license texts appear in the Rust crates section below.",
	);
}

const document = [
	"# Third-party notices",
	"",
	"The compiler, linker and runtime packs carry these notices. Programs built with",
	"Maligator link the runtime and the compiler support files for their target.",
	"Regenerate this file with `npm run generate:third-party-notices`.",
	"",
	`## ${components.maligator.title}`,
	"",
	fence(read("LICENSE")),
	"",
	componentSection(
		components.node,
		derivationTable("Node.js", components.node.license, NODE_DERIVED),
		"",
		fence(read("runtime/vendor/node/LICENSE")),
	),
	"",
	componentSection(
		components.libuv,
		derivationTable("libuv", components.libuv.license, LIBUV_DERIVED),
		"",
		fence(read("runtime/vendor/libuv/LICENSE")),
	),
	"",
	componentSection(
		components.typescript,
		"Copyright (c) Microsoft Corporation. Maligator translated these files from Go to TypeScript and changed them, as each says at its start.",
		"",
		derivationTable(
			"TypeScript",
			components.typescript.license,
			TYPESCRIPT_DERIVED,
			TYPESCRIPT_NOTICES,
		),
		"",
		"TypeScript's own `NOTICE.txt` covers type declarations, Go modules and Unicode data, and no part of those is in these files.",
		"",
		fence(read("src/compiler/frontend/licenses/TypeScript.txt")),
	),
	"",
	componentSection(components.llhttp, fence(read("runtime/vendor/llhttp/LICENSE-MIT"))),
	"",
	componentSection(components.simdutf, fence(read("runtime/vendor/simdutf/LICENSE-MIT"))),
	"",
	componentSection(components.sqlite, sqliteDedication),
	"",
	componentSection(
		components.tzdb,
		"The runtime derives its locale time zone lists from the public-domain `zone.tab` in the [IANA Time Zone Database](https://www.iana.org/time-zones). The Rust runtime also obtains bundled IANA TZif data from `jiff-tzdb`.",
	),
	"",
	componentSection(components.cldr, fence(read("runtime/vendor/cldr/LICENSE"))),
	"",
	componentSection(components.unicode, fence(read("runtime/vendor/unicode/LICENSE.txt"))),
	"",
	componentSection(
		components.llvm,
		"Linux builds of LLD also link the Zig C++ runtime, compiler support and glibc startup inputs.",
		"",
		fence(llvmText),
		"",
		"### LLD",
		"",
		llvmLegacyLicense(`${toolchainLicenses}/lld.txt`),
		"",
		"### Regular expressions in LLVM",
		"",
		fence(read("linker/licenses/regex.txt")),
		"",
		"### xxHash in LLVM",
		"",
		fence(read("linker/licenses/xxhash.txt")),
	),
	"",
	llvmLicenseSection(components.llvmCompilerRt, "linker/licenses/compiler-rt.txt"),
	"",
	llvmLicenseSection(components.libcxx, `${toolchainLicenses}/libcxx.txt`),
	"",
	llvmLicenseSection(components.libcxxabi, `${toolchainLicenses}/libcxxabi.txt`),
	"",
	llvmLicenseSection(components.libunwind, `${toolchainLicenses}/libunwind.txt`),
	"",
	componentSection(components.zig, fence(read(`${toolchainLicenses}/zig.txt`))),
	"",
	componentSection(
		components.zigCompilerRt,
		"The Zig and LLVM sections above contain the licenses for Zig's own code and the LLVM ports.",
		"",
		"### musl routines in Zig compiler-rt",
		"",
		fence(read(`${toolchainLicenses}/musl.txt`)),
	),
	"",
	componentSection(
		components.glibc,
		`The [Zig source distribution](https://ziglang.org/download/${PINNED_ZIG_VERSION}/zig-${PINNED_ZIG_VERSION}.tar.xz) contains the glibc sources and the symbol lists under \`lib/libc/glibc\`.`,
		"Zig generates the Linux shared link stubs from those symbol lists. The loader resolves their symbols from the system glibc.",
		"LLD for Linux starts with glibc's `Scrt1.o`, which combines the startup assembly for its architecture with the common startup sources. Programs that Maligator builds have an entry point of their own.",
		"`libc_nonshared.a` contains glibc source compiled by Zig with its glibc compatibility settings.",
		"",
		glibcSourceTable,
		"",
		"### Linking exception",
		"",
		fence(read(`${toolchainLicenses}/glibc-link-exception.txt`)),
		"",
		"### Linking exception in abi-note.S",
		"",
		fence(read(`${toolchainLicenses}/glibc-abi-note-exception.txt`)),
		"",
		"### GNU Lesser General Public License, version 2.1",
		"",
		fence(read(`${toolchainLicenses}/glibc-lgpl-2.1.txt`)),
		"",
		"### glibc copyright and permission notices",
		"",
		fence(read(`${toolchainLicenses}/glibc-notices.txt`).replaceAll("\f", "")),
	),
	"",
	componentSection(
		components.rust,
		`See the [Rust release sources](https://github.com/rust-lang/rust/tree/${components.rust.version}/library) and \`COPYRIGHT-library.html\` in the pinned Rust distribution for its third-party inventory.`,
		"",
		fence(read(`${toolchainLicenses}/Rust-COPYRIGHT`)),
		"",
		fence(read(`${toolchainLicenses}/Rust-MIT`)),
		"",
		fence(read(`${toolchainLicenses}/Rust-APACHE`)),
		"",
		"### Dependencies in the shipped Rust archive",
		"",
		fence(read(`${toolchainLicenses}/Rust-std-dependencies`)),
	),
	"",
	crateArchiveSection("ada-url", components.ada),
	"",
	crateArchiveSection("ring", components.ring),
	"",
	rustSection(crates),
	"",
].join("\n");

checkDerivedFilesListed();
assertReleaseNotices(document);
// The committed file is the formatter's output, so a check formats a scratch copy.
const scratch = mkdtempSync(path.join(tmpdir(), "maligator-notices-"));
try {
	const generated = path.join(scratch, "THIRD_PARTY_NOTICES.md");
	writeFileSync(generated, document);
	execFileSync(path.join(root, "node_modules/.bin/oxfmt"), [generated], {
		cwd: root,
		stdio: "ignore",
	});
	const formatted = readFileSync(generated, "utf8");
	if (check) {
		const committed = readFileSync(output, "utf8");
		assertReleaseNotices(committed);
		if (committed !== formatted) {
			console.error(
				"[third-party-notices] THIRD_PARTY_NOTICES.md is stale; run npm run generate:third-party-notices",
			);
			process.exitCode = 1;
		} else console.log("[third-party-notices] up to date");
	} else {
		writeFileSync(output, formatted);
		console.log(`[third-party-notices] wrote ${path.relative(root, output)}`);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
