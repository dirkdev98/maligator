import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveBuildConfig } from "../src/build-config.ts";
import { readPackManifest } from "../src/driver/pack.ts";
import { buildNativeBinaryResult } from "../src/test-harness.ts";
import { cleanTestEnvironment } from "./test-environment.ts";

const config = resolveBuildConfig({
	engine: { intl: { enabled: true }, temporal: true },
});

interface LinkedSymbol {
	object: string;
	symbol: string;
	crate: string | undefined;
	instruction: boolean;
	bytes: number;
	relocatedConstant: boolean;
}

const forbiddenComponents = {
	"C++ start-up code": ({ symbol }) =>
		/^_*(?:cxx_global_var_init|GLOBAL__(?:sub_)?I_)/.test(symbol),
	"bytecode interpreter": ({ symbol }) =>
		/^_?mal_vm_(?:interpret|run_until_frame_count)(?:$|\.)/.test(symbol),
	brotli: ({ crate }) => crate === "brotli" || crate === "brotli_decompressor",
	// Rust can merge identical codec tables under either crate's constant name.
	"Brotli encoder": ({ crate, symbol, instruction }) =>
		(instruction && crate === "brotli") || symbol === "_mal_zlib_create_brotli_encoder",
	"Date timezone data": ({ crate, symbol, bytes, object }) =>
		/^jiff(?:_|$)/.test(crate ?? "") ||
		symbol === "_mal_host_install_intrinsic_date" ||
		(bytes === 206788 && object.startsWith("libmal_rust.a(")),
	"Jiff timezone wrapper": ({ crate }) => crate === "jiff",
	"relocated primordial bindings": ({ symbol, relocatedConstant }) =>
		relocatedConstant && /^_mal_vm_load_primordial\.bindings(?:$|\.)/.test(symbol),
	"sqlite3.o": ({ object }) => /(?:^|[(-])sqlite3\.o\)?$/.test(object),
	node_fs: ({ object }) => /(?:^|[(-])node_fs\.o\)?$/.test(object),
	"URL parser": ({ object }) => /(?:^|[(-])ada\.o\)?$/.test(object),
	"URL.canParse": ({ symbol }) => /^_url_can_parse(?:$|\.)/.test(symbol),
	"HTTP client": ({ object, symbol }) =>
		/(?:^|[(-])(?:web_fetch_client|http_client)\.o\)?$/.test(object) ||
		/^_mal_(?:web_fetch_client|http_client)_/.test(symbol) ||
		/^_http_(?:client_(?:dispatch|request_constructor)|request_common)(?:$|\.)/.test(
			symbol,
		),
	"HTTP connection handoff": ({ symbol }) =>
		/^_mal_(?:host_install_node_http_sockets|node_net_adopt)(?:$|\.)/.test(symbol),
	TLS: ({ crate, object, symbol }) =>
		/^rustls(?:_|$)/.test(crate ?? "") ||
		/(?:^|[(-])node_tls\.o\)?$/.test(object) ||
		symbol.startsWith("_mal_tls_"),
	ring: ({ symbol }) => symbol.startsWith("_ring_core_"),
	regress: ({ crate, symbol }) =>
		crate === "regress" || /^_mal_regexp_(?:compile|release)(?:$|\.)/.test(symbol),
	"Proxy traps": ({ object }) => /(?:^|[(-])proxy_object\.o\)?$/.test(object),
	"BigInt arithmetic": ({ object }) =>
		/(?:^|[(-])(?:heap|builtin)_bigint\.o\)?$/.test(object),
	"unicode.o": ({ object, symbol }) =>
		/(?:^|[(-])unicode\.o\)?$/.test(object) ||
		/^_mal_unicode_(?:decomposition|composition)(?:$|\.)/.test(symbol),
	argon2: ({ crate, symbol }) =>
		crate === "argon2" || symbol.startsWith("_mal_argon2_abi"),
	// The node:crypto digests other than MD5, SHA-1 and SHA-2.
	"extra digests": ({ crate, symbol }) =>
		/^(?:sha3|keccak|shake|sponge_cursor|ripemd|blake2|sm3)$/.test(crate ?? "") ||
		symbol.startsWith("_mal_digest_extra_"),
} satisfies Record<string, (entry: LinkedSymbol) => boolean>;

type ForbiddenComponent = keyof typeof forbiddenComponents;

const fixtures: Array<{
	name: string;
	file: string;
	bun: boolean;
	/** What the executable may weigh on macOS ARM64. */
	maxBytes?: number;
	forbidden?: ReadonlyArray<ForbiddenComponent>;
}> = [
	{
		name: "hello",
		file: "bench/size/hello.mjs",
		bun: true,
		maxBytes: 1_770_000,
		forbidden: [
			"HTTP client",
			"bytecode interpreter",
			"TLS",
			"ring",
			"regress",
			"Proxy traps",
			"BigInt arithmetic",
			"unicode.o",
			"Date timezone data",
			"relocated primordial bindings",
			"sqlite3.o",
		],
	},
	{
		name: "global-cache",
		file: "bench/size/global-cache.mjs",
		bun: true,
		maxBytes: 1_800_000,
	},
	{
		// Cloning a value brings the parts of workers that carry one to another thread.
		name: "structured-clone",
		file: "bench/size/structured-clone.mjs",
		bun: false,
		maxBytes: 1_800_000,
		forbidden: ["URL parser"],
	},
	{
		name: "intl-date-amount",
		file: "bench/size/intl-date-amount.mjs",
		bun: true,
		maxBytes: 3_300_000,
	},
	{
		name: "intl-all",
		file: "bench/size/intl-all.mjs",
		bun: true,
		maxBytes: 4_600_000,
	},
	{
		name: "serve",
		file: "bench/size/serve.mjs",
		bun: false,
		maxBytes: 2_750_000,
		forbidden: ["brotli", "TLS", "ring", "sqlite3.o", "argon2", "bytecode interpreter"],
	},
	{
		name: "fetch",
		file: "bench/size/fetch.mjs",
		bun: true,
		maxBytes: 4_100_000,
		forbidden: ["sqlite3.o", "argon2", "Brotli encoder", "URL.canParse", "extra digests"],
	},
	{
		name: "node-hello",
		file: "bench/size/node-hello.mjs",
		bun: true,
		maxBytes: 1_950_000,
		forbidden: ["sqlite3.o", "node_fs", "argon2", "Date timezone data"],
	},
	{
		name: "process-env",
		file: "bench/size/process-env.mjs",
		bun: true,
		maxBytes: 1_950_000,
		forbidden: ["TLS", "sqlite3.o"],
	},
	{
		name: "node-fs",
		file: "bench/size/node-fs.mjs",
		bun: true,
		maxBytes: 3_700_000,
		forbidden: ["brotli", "TLS", "HTTP client", "sqlite3.o"],
	},
	{
		name: "process-env-fetch",
		file: "bench/size/process-env-fetch.mjs",
		bun: true,
		maxBytes: 2_700_000,
		forbidden: ["bytecode interpreter"],
	},
	{
		name: "http-bare",
		file: "bench/http/server_mal.js",
		bun: false,
		maxBytes: 2_750_000,
		forbidden: ["sqlite3.o", "argon2"],
	},
	{
		name: "node-crypto-hash",
		file: "bench/size/node-crypto-hash.mjs",
		bun: true,
		maxBytes: 4_750_000,
		forbidden: ["sqlite3.o"],
	},
	{
		name: "node-net",
		file: "bench/size/node-net.mjs",
		bun: true,
		maxBytes: 2_700_000,
		forbidden: ["TLS", "sqlite3.o"],
	},
	{
		name: "node-http",
		file: "bench/size/node-http.mjs",
		bun: true,
		maxBytes: 4_800_000,
		forbidden: ["HTTP connection handoff", "sqlite3.o"],
	},
	{
		name: "express",
		file: "bench/http/express-server.cjs",
		bun: true,
		maxBytes: 17_200_000,
		forbidden: ["Jiff timezone wrapper", "bytecode interpreter"],
	},
];

function rankedBytes(groups: Map<string, number>) {
	return [...groups]
		.map(([name, bytes]) => ({ name, bytes }))
		.sort(
			(left, right) => right.bytes - left.bytes || left.name.localeCompare(right.name),
		);
}

function addBytes(groups: Map<string, number>, name: string, bytes: number): void {
	groups.set(name, (groups.get(name) ?? 0) + bytes);
}

function rustCrate(symbol: string): string | undefined {
	// Group under the crate that defined the item, including generic instances
	// emitted by another crate. Both Rust manglings length-prefix identifiers.
	const crate = /^_+R/.test(symbol)
		? /Cs[\da-zA-Z]+_(\d+)([\da-zA-Z_]+)/.exec(symbol)
		: /^_+ZN(\d+)(.+)17h[\da-f]{16}E(?:\b|$)/.exec(symbol);
	return crate?.[2]?.slice(0, Number(crate[1]));
}

function darwinAttribution(
	mapFile: string,
	forbidden: ReadonlyArray<ForbiddenComponent>,
) {
	const byObject = new Map<string, number>();
	const byRustCrate = new Map<string, number>();
	const retainedForbidden = new Map<ForbiddenComponent, LinkedSymbol>();
	const names = new Map<number, string>();
	const zeroFill: Array<{ address: number; end: number }> = [];
	let text = { address: 0, end: 0 };
	let dataConst = { address: 0, end: 0 };
	let section = "";
	for (const line of readFileSync(mapFile, "utf8").split("\n")) {
		if (line.startsWith("#")) {
			if (!line.startsWith("# Address")) section = line;
			continue;
		}
		if (section === "# Object files:") {
			const entry = /^\[\s*(\d+)\]\s*(.*)$/.exec(line);
			if (entry === null) continue;
			names.set(Number(entry[1]), path.basename(entry[2]!) || "<no input path>");
		}
		if (section === "# Sections:") {
			const range = /^(0x\w+)\s+(0x\w+)\s+(\S+)\s+(\S+)\s*$/.exec(line);
			if (range === null) continue;
			const address = Number(range[1]);
			const extent = { address, end: address + Number(range[2]) };
			if (range[3] === "__TEXT" && range[4] === "__text") text = extent;
			if (range[3] === "__DATA_CONST" && range[4] === "__const") dataConst = extent;
			if (/^__(?:bss|common|thread_bss)$/.test(range[4]!)) zeroFill.push(extent);
		}
		if (section === "# Symbols:") {
			const entry = /^(0x\w+)\s+(0x\w+)\s+\[\s*(\d+)\]\s+(.+)$/.exec(line);
			if (entry === null) continue;
			const symbol = entry[4]!;
			const object = names.get(Number(entry[3]));
			if (object === undefined)
				throw new Error(`Unknown object for map symbol ${symbol}`);
			const crate = rustCrate(symbol);
			const address = Number(entry[1]);
			const bytes = Number(entry[2]);
			const linked = {
				object,
				symbol,
				crate,
				instruction: text.address <= address && address < text.end,
				relocatedConstant: dataConst.address <= address && address < dataConst.end,
				bytes,
			};
			for (const component of forbidden) {
				if (!retainedForbidden.has(component) && forbiddenComponents[component](linked))
					retainedForbidden.set(component, linked);
			}
			if (
				bytes === 0 ||
				zeroFill.some((range) => range.address <= address && address < range.end)
			)
				continue;
			addBytes(byObject, object, bytes);
			if (crate !== undefined) addBytes(byRustCrate, crate, bytes);
		}
	}
	if (byObject.size === 0) throw new Error(`No linked symbols found in ${mapFile}`);
	return {
		mapFile: path.basename(mapFile),
		byObject: rankedBytes(byObject),
		byRustCrate: rankedBytes(byRustCrate),
		retainedForbidden: [...retainedForbidden].map(([component, entry]) => ({
			component,
			...entry,
		})),
	};
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--plan=json") {
	console.log(
		JSON.stringify(
			{
				mode: "production",
				fixtures: fixtures.map((fixture) => ({ ...fixture, config })),
			},
			null,
			2,
		),
	);
	process.exit(0);
}
if (args.length !== 0) throw new Error("usage: npm run bench:size -- [--plan=json]");

const reportRoot = path.resolve(".cache", "bench-size");
mkdirSync(reportRoot, { recursive: true });
const reportDirectory = mkdtempSync(path.join(reportRoot, "run-"));
const scratch = mkdtempSync(path.join(os.tmpdir(), "maligator-binary-size-"));
const env = cleanTestEnvironment({ LC_ALL: "C" });
const bun = spawnSync("bun", ["--version"], { encoding: "utf8", env });
const bunVersion = bun.status === 0 ? bun.stdout.trim() : undefined;
const results = [];
try {
	for (const fixture of fixtures) {
		const { name, file } = fixture;
		console.log(`Building ${name}`);
		const mapFile = path.join(reportDirectory, `${name}.map`);
		const collectMap = process.platform === "darwin";
		const built = buildNativeBinaryResult({
			fixture: file,
			name,
			config,
			production: true,
			outDir: scratch,
			environment: env,
			linkMap: collectMap ? mapFile : undefined,
			stripped: true,
		});
		const binaryBytes = statSync(built.binaryPath).size;
		if (
			process.platform === "darwin" &&
			process.arch === "arm64" &&
			fixture.maxBytes !== undefined &&
			binaryBytes > fixture.maxBytes
		) {
			console.error(`  ${name} is ${binaryBytes} bytes and may be ${fixture.maxBytes}`);
			process.exitCode = 1;
		}
		const attribution = collectMap
			? darwinAttribution(mapFile, ["C++ start-up code", ...(fixture.forbidden ?? [])])
			: undefined;
		let bunBytes: number | undefined;
		if (fixture.bun && bunVersion !== undefined) {
			const outfile = path.join(scratch, `${name}-bun`);
			execFileSync(
				"bun",
				["build", "--compile", path.resolve(file), "--outfile", outfile],
				{
					cwd: scratch,
					env,
					stdio: ["ignore", "ignore", "pipe"],
				},
			);
			bunBytes = statSync(outfile).size;
			rmSync(outfile);
		}
		const pack = readPackManifest(built.pack);
		results.push({
			name,
			file,
			config,
			binaryBytes,
			bunBytes,
			bunCompatible: fixture.bun,
			attribution,
			pack: { identity: pack.identity, target: pack.target },
		});
		console.log(
			`  Maligator ${binaryBytes} bytes${bunBytes === undefined ? "" : `, Bun ${bunBytes} bytes`}`,
		);
		if (attribution !== undefined) {
			console.log(`  Link map ${mapFile}`);
			for (const { component, object } of attribution.retainedForbidden) {
				console.error(`  ${name} retains forbidden component ${component} in ${object}`);
				process.exitCode = 1;
			}
			for (const [label, groups] of [
				["Objects", attribution.byObject],
				["Rust crates", attribution.byRustCrate],
			] as const) {
				if (groups.length > 0)
					console.log(
						`  ${label} ${groups
							.slice(0, 3)
							.map(({ name, bytes }) => `${name} (${bytes})`)
							.join(", ")}`,
					);
			}
		}
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
	const report = path.join(reportDirectory, "report.json");
	writeFileSync(
		report,
		`${JSON.stringify(
			{
				platform: process.platform,
				arch: process.arch,
				bunVersion,
				complete: results.length === fixtures.length,
				results,
			},
			null,
			2,
		)}\n`,
	);
	console.log(`Report ${report}`);
}
