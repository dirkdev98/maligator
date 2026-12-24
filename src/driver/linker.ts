import { accessSync, constants } from "node:fs";
import { pinnedLinker } from "#driver/linker";
import { readWithIdentity, identityOf, sha256, unchangedSince } from "../store/store.ts";
import type { FileIdentity, Store } from "../store/store.ts";

/** The linker is gone or damaged, with the way to get it back. */
export class LinkerUnavailable extends Error {
	override readonly name = "LinkerUnavailable";
}

/**
 * The path of the pinned linker, once it holds the bytes whose digest keys what it links.
 * With a `store`, one that was found intact is not read again while its identity stays.
 */
export function intactLinker(store?: Store): string {
	const { path: file, digest, remedy } = pinnedLinker();
	const key = sha256(`${file}\0${digest}`);
	const recorded = store?.getLocal<FileIdentity>("linker", key);
	if (
		recorded !== undefined &&
		unchangedSince(identityOf(file), recorded.value, recorded.writtenNs)
	)
		return file;
	let read: ReturnType<typeof readWithIdentity>;
	try {
		accessSync(file, constants.X_OK);
		read = readWithIdentity(file);
	} catch {
		throw new LinkerUnavailable(`${file} is missing or can't be executed; ${remedy()}`);
	}
	if (sha256(read.bytes) !== digest)
		throw new LinkerUnavailable(`${file} is damaged; ${remedy()}`);
	store?.putLocal("linker", key, read.identity);
	return file;
}
