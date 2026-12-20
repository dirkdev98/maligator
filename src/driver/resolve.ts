import { lstatSync, readlinkSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** A symbolic link a resolution followed, with the target text it held. */
export interface SymbolicLink {
	readonly path: string;
	readonly target: string;
}

/**
 * What resolving one path observed, the way Node's ESM loader finds a module's
 * identity: every symbolic link it followed, in order, and the real path they led
 * to. The links are the resolution's inputs, so a later build that finds the same
 * links finds the same module, and one that finds a link retargeted, added or
 * removed re-resolves even when the bytes at the end are identical.
 */
export interface Resolution {
	/** The absolute path an import or the entry named, before any link is followed. */
	readonly path: string;
	readonly links: ReadonlyArray<SymbolicLink>;
	/** Null when a component is missing, or the links form a cycle, as Node then finds no module. */
	readonly real: string | null;
}

/**
 * The file an import loads before links are followed: the specifier resolved as a
 * URL against the importer's real path, as Node's loader does, so percent escapes
 * decode and `..` climbs lexically. Undefined for a specifier no file URL path can
 * spell, such as one encoding a `/`, which Node rejects as invalid.
 */
export function importCandidate(importer: string, specifier: string): string | undefined {
	try {
		return fileURLToPath(new URL(specifier, pathToFileURL(importer)));
	} catch {
		return undefined;
	}
}

/** Whether two resolutions of one path observed the same links and found the same file. */
export function sameResolution(left: Resolution, right: Resolution): boolean {
	return (
		left.real === right.real &&
		left.links.length === right.links.length &&
		left.links.every(
			(link, index) =>
				link.path === right.links[index]!.path &&
				link.target === right.links[index]!.target,
		)
	);
}

/** As many links as Linux follows before it reports a loop; macOS stops at 32. */
const LINK_LIMIT = 40;

/**
 * Resolves paths to real paths component by component, as `fs.realpathSync` does,
 * recording each link. One instance answers one consistent pass: it remembers what
 * each path whose parent is real turned out to be, so resolutions sharing
 * directories cost one `lstat` per distinct entry. Make a new one to observe changes.
 */
export class RealPaths {
	/** A path whose parent is real: its link target, or null when it is no link. */
	readonly #entries = new Map<string, string | null>();
	/** `lstat` calls made, for traces. */
	lookups = 0;

	resolve(file: string): Resolution {
		const links: Array<SymbolicLink> = [];
		const pending = path.resolve(file).split("/").reverse();
		pending.pop();
		let real = "";
		while (pending.length > 0) {
			const name = pending.pop()!;
			if (name === "" || name === ".") continue;
			if (name === "..") {
				real = real.slice(0, real.lastIndexOf("/"));
				continue;
			}
			const next = `${real}/${name}`;
			let target = this.#entries.get(next);
			if (target === undefined) {
				target = this.#entry(next);
				if (target === undefined) return { path: file, links, real: null };
				this.#entries.set(next, target);
			}
			if (target === null) {
				real = next;
				continue;
			}
			links.push({ path: next, target });
			if (links.length > LINK_LIMIT) return { path: file, links, real: null };
			// A target names a path from the link's directory, or from the root.
			if (target.startsWith("/")) real = "";
			for (const part of target.split("/").reverse()) pending.push(part);
		}
		return { path: file, links, real: real === "" ? "/" : real };
	}

	/** What is at `file`: a link's target, null for anything else, undefined when nothing is. */
	#entry(file: string): string | null | undefined {
		this.lookups++;
		let isLink: boolean;
		try {
			isLink = lstatSync(file).isSymbolicLink();
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") return undefined;
			throw error;
		}
		return isLink ? readlinkSync(file) : null;
	}
}
