import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import * as path from "node:path";
import { ARTIFACT_STORE_DIRECTORY } from "../src/cache-management.ts";
import { maligatorCacheDirectory } from "../src/cache-root.ts";
import { readPackManifest } from "../src/driver/pack.ts";
import { NATIVE_FIXTURE_PACKS } from "../src/test-harness-defaults.ts";
import { copyPackIdentities } from "./ci-native-cache.ts";

const [download, target, sanitizer] = process.argv.slice(2);
const { GITHUB_ENV, GITHUB_OUTPUT } = process.env;
if (!download || !target || !sanitizer || !GITHUB_ENV || !GITHUB_OUTPUT)
	throw new Error(
		"expected download directory, target, sanitizer and GitHub output files",
	);

const cache = maligatorCacheDirectory();
const store = path.join(cache, "runtime-packs");
if (!existsSync(download)) throw new Error("No prepared fixture packs were downloaded");
const snapshots = readdirSync(download, { withFileTypes: true }).map((entry) => {
	const directory = path.join(download, entry.name);
	if (
		!entry.isDirectory() ||
		!statSync(path.join(directory, "packs"), { throwIfNoEntry: false })?.isDirectory() ||
		!statSync(path.join(directory, "pack-identities"), {
			throwIfNoEntry: false,
		})?.isDirectory()
	)
		throw new Error(
			`Expected an artifact directory containing packs and pack-identities: ${directory}`,
		);
	return directory;
});
const packs = new Map<string, string>();
const bases: Array<string> = [];
for (const snapshot of snapshots) {
	const root = path.join(snapshot, "packs");
	for (const identity of readdirSync(root)) {
		const directory = path.join(root, identity);
		if (identity === "base") {
			const base = readFileSync(directory, "utf8").trim();
			if (!/^[0-9a-f]{64}$/.test(base) || !existsSync(path.join(root, base, "pack.json")))
				throw new Error(`${snapshot} does not contain its base fixture pack`);
			bases.push(base);
			continue;
		}
		if (!/^[0-9a-f]{64}$/.test(identity))
			throw new Error(`Invalid fixture pack identity: ${identity}`);
		const manifest = readPackManifest(path.join(directory, "pack.json"));
		if (manifest.identity !== identity)
			throw new Error(
				`${directory} does not match fixture pack identity ${manifest.identity}`,
			);
		if (manifest.target !== target || (manifest.sanitizer ?? "none") !== sanitizer)
			throw new Error(
				`${directory} does not provide a ${target} ${sanitizer} fixture pack`,
			);
		packs.set(identity, directory);
	}
}
if (packs.size === 0) throw new Error("No prepared fixture packs were downloaded");
if (bases.length !== 1 || !packs.has(bases[0]!))
	throw new Error("Expected exactly one base fixture pack");

mkdirSync(store, { recursive: true });
for (const snapshot of snapshots) {
	const imported = copyPackIdentities(
		path.join(snapshot, "pack-identities"),
		path.join(cache, ARTIFACT_STORE_DIRECTORY),
	);
	if (imported === 0) throw new Error(`No runtime library identities in ${snapshot}`);
}
for (const [identity, directory] of packs) {
	const installed = path.join(store, identity);
	if (!existsSync(installed)) renameSync(directory, installed);
}
const manifest = (identity: string) => path.join(store, identity, "pack.json");
const base = manifest(bases[0]!);
const inventory = [...packs.keys()].sort().map(manifest);
appendFileSync(GITHUB_OUTPUT, `pack-json=${base}\n`);
appendFileSync(
	GITHUB_ENV,
	`${NATIVE_FIXTURE_PACKS}=${JSON.stringify(inventory)}\nMALIGATOR_DRIVER_PACK=${base}\n`,
);
rmSync(download, { recursive: true });
