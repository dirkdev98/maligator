import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import * as path from "node:path";
import { restoreCache, saveCache } from "@actions/cache";
import { artifactIdentity } from "../src/artifact-store.ts";
import type { SanitizerMode } from "../src/build-flags.ts";
import { ARTIFACT_STORE_DIRECTORY } from "../src/cache-management.ts";
import { maligatorCacheDirectory } from "../src/cache-root.ts";
import { PACK_ABI_VERSION } from "../src/compiler/abi.ts";
import {
	linuxPackBaseline,
	PACK_HOST_IMPORT_SLOTS,
	PACK_MANIFEST_SCHEMA,
	readPackManifest,
} from "../src/driver/pack.ts";
import type { LinuxPackTarget } from "../src/driver/pack.ts";
import { copyPackIdentities } from "./ci-native-cache.ts";
import { nativeTestPackKey } from "./native-test-pack-selection.ts";
import type { NativeTestPackVariant } from "./native-test-pack-selection.ts";

export function fixturePackCache(
	target: LinuxPackTarget,
	sanitizer: SanitizerMode,
	service = { restoreCache, saveCache },
) {
	const { RUNNER_TEMP, ImageOS } = process.env;
	if (!RUNNER_TEMP || !ImageOS)
		throw new Error("fixture pack caching requires an Actions runner");
	const archive = path.join(RUNNER_TEMP, "maligator-fixture-pack-cache");
	const identityRecords = path.join(archive, "pack-identities");
	const cache = maligatorCacheDirectory();
	const store = path.join(cache, "runtime-packs");
	const libraryStore = path.join(cache, ARTIFACT_STORE_DIRECTORY);
	// Restore only manifests the current driver can read. The identity still changes with the pack inputs.
	const generation = artifactIdentity({
		schema: PACK_MANIFEST_SCHEMA,
		abiVersion: PACK_ABI_VERSION,
		hostImportSlots: PACK_HOST_IMPORT_SLOTS,
		...linuxPackBaseline(target),
	});
	const prefix = (variant: NativeTestPackVariant) =>
		`maligator-fixture-pack-v1-${ImageOS}-${target}-${sanitizer}-${generation}-${artifactIdentity(nativeTestPackKey(variant))}-`;

	return {
		async restore(variant: NativeTestPackVariant): Promise<string | undefined> {
			rmSync(archive, { recursive: true, force: true });
			const line = prefix(variant);
			// The archive records supply the library digests needed to compute the current pack identity.
			const key = await service.restoreCache([archive], `${line}lookup`, [line]);
			if (key === undefined) return undefined;
			const identity = key.slice(line.length);
			if (!key.startsWith(line) || !/^[0-9a-f]{64}$/.test(identity))
				throw new Error(`unexpected fixture pack cache key ${key}`);
			const source = path.join(archive, "pack");
			const manifest = readPackManifest(path.join(source, "pack.json"));
			if (
				manifest.identity !== identity ||
				manifest.target !== target ||
				(manifest.sanitizer ?? "none") !== sanitizer
			)
				throw new Error(`fixture pack cache entry ${key} does not match its manifest`);
			if (copyPackIdentities(identityRecords, libraryStore) === 0)
				throw new Error(
					`fixture pack cache entry ${key} has no runtime library identities`,
				);
			const destination = path.join(store, identity);
			if (!existsSync(destination)) {
				mkdirSync(store, { recursive: true });
				// Runner temp and the native build cache can be on different volumes.
				const staging = mkdtempSync(path.join(store, `.${identity.slice(0, 12)}.`));
				try {
					cpSync(source, staging, { recursive: true });
					renameSync(staging, destination);
				} finally {
					rmSync(staging, { recursive: true, force: true });
				}
			}
			return key;
		},

		async save(
			variant: NativeTestPackVariant,
			packJson: string,
			restored: string | undefined,
			usedSince: number,
		): Promise<void> {
			try {
				const { identity } = readPackManifest(packJson);
				const key = `${prefix(variant)}${identity}`;
				if (key === restored) return;
				rmSync(archive, { recursive: true, force: true });
				cpSync(path.dirname(packJson), path.join(archive, "pack"), { recursive: true });
				if (copyPackIdentities(libraryStore, identityRecords, usedSince) === 0)
					throw new Error(`fixture pack ${identity} has no runtime library identities`);
				await service.saveCache([archive], key);
			} finally {
				rmSync(archive, { recursive: true, force: true });
			}
		},
	};
}
