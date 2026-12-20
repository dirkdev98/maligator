import { lstatSync, readdirSync } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import * as path from "node:path";
import { COMPILER_STORE_DIRECTORY } from "../cache-root.ts";
import { processIsAlive } from "../process-state.ts";

export const COMPILER_STORE_MARKER = ".compiler-store";
export const COMPILER_FAMILY = `${COMPILER_STORE_DIRECTORY}/`;
export const COMPILER_TEMPORARY = `${COMPILER_FAMILY}tmp`;
export const COMPILER_AREAS = ["blobs", "segments", "records", "local", "tmp"];

const DIGEST_PREFIX = /^[0-9a-f]{2}$/;
const DIGEST_SUFFIX = /^[0-9a-f]{62}$/;
const RECORD_KIND = /^[a-z-]+$/;
const RECORD_FILE = /^[0-9a-f]{64}\.json$/;
const TEMPORARY = /^(\d+)\.[0-9a-f]+$/;
const TEMPORARY_GRACE_MS = 10 * 60_000;

function children(directory: string): Array<Dirent> {
	try {
		return readdirSync(directory, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

function lastUsed(stats: Stats): number {
	return Math.max(stats.atimeMs, stats.mtimeMs, stats.birthtimeMs);
}

/** Inventories only names the store owns, without reading payload or record bytes. */
export function compilerStoreEntries(store: string): Array<{
	path: string;
	family: string;
	bytes: number;
	lastUsedMs: number;
}> {
	const entries: ReturnType<typeof compilerStoreEntries> = [];
	const files = (directory: string, area: string, names: RegExp) => {
		for (const item of children(directory)) {
			if (!item.isFile() || !names.test(item.name)) continue;
			const file = path.join(directory, item.name);
			const stat = lstatSync(file, { throwIfNoEntry: false });
			if (stat?.isFile())
				entries.push({
					path: file,
					family: COMPILER_FAMILY + area,
					bytes: stat.size,
					lastUsedMs: area === "tmp" ? stat.mtimeMs : lastUsed(stat),
				});
		}
	};
	for (const area of COMPILER_AREAS) {
		const directory = path.join(store, area);
		if (area === "tmp") {
			files(directory, area, TEMPORARY);
			continue;
		}
		const immutable = area === "blobs" || area === "segments";
		const shards = immutable ? DIGEST_PREFIX : RECORD_KIND;
		const names = immutable ? DIGEST_SUFFIX : RECORD_FILE;
		for (const shard of children(directory))
			if (shard.isDirectory() && shards.test(shard.name))
				files(path.join(directory, shard.name), area, names);
	}
	return entries;
}

/** A reused pid can keep a dead writer's temporary for longer. */
export function abandonedStoreTemporary(
	name: string,
	modified: number,
	now: number,
): boolean {
	const pid = Number(TEMPORARY.exec(name)?.[1]);
	return pid > 0 && now - modified >= TEMPORARY_GRACE_MS && !processIsAlive(pid);
}
