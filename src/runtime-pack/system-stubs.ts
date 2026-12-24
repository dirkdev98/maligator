import { readFileSync } from "node:fs";
import * as path from "node:path";
import { readStub, visibleExports, writeStub } from "../apple-stubs.ts";
import type { StubExports } from "../apple-stubs.ts";
import { externalSymbols } from "./mach-objects.ts";

/** The system libraries a macOS program loads, in link order, by their file in the SDK. */
const SYSTEM_LIBRARIES = ["libc++.1.tbd", "libSystem.B.tbd"] as const;

/** Names the linker defines itself, for a section's bounds and the image's own header. */
const LINKER_DEFINED = /^(?:section|segment)\$(?:start|end)\$|^___dso_handle$/;
/** Names the program or another component of the runtime defines. */
const MALIGATOR_DEFINED = /^_mal_/;

export interface SystemStub {
	readonly name: string;
	readonly text: string;
}

/**
 * Stubs of the system libraries that hold only the names `files` import. A program made
 * of these files and compiled code links against them on a Mac without an SDK. A name
 * that no system library exports fails here instead of in someone's link.
 */
export function systemStubs(
	files: ReadonlyArray<string>,
	sdk: string,
	provided: ReadonlySet<string> = new Set(),
): Array<SystemStub> {
	const symbols = files.map(externalSymbols);
	const defined = new Set(symbols.flatMap((file) => [...file.defined]));
	const missing = new Set(
		symbols
			.flatMap((file) => [...file.referenced])
			.filter(
				(name) =>
					!defined.has(name) &&
					!provided.has(name) &&
					!LINKER_DEFINED.test(name) &&
					!MALIGATOR_DEFINED.test(name),
			),
	);
	const stubs = SYSTEM_LIBRARIES.map((name) => {
		const file = path.join(sdk, "usr/lib", name);
		const libraries = readStub(readFileSync(file, "utf8"), file);
		const taken = Object.fromEntries(
			Object.entries(visibleExports(libraries)).map(
				([kind, names]: [string, ReadonlySet<string>]) => [
					kind,
					new Set([...names].filter((symbol) => missing.delete(symbol))),
				],
			),
		) as unknown as StubExports;
		return {
			name,
			text: writeStub([{ ...libraries[0]!, reexports: [], exports: taken }]),
		};
	});
	if (missing.size > 0)
		throw new Error(
			`no macOS system library exports what the runtime imports: ${[...missing].join(", ")}`,
		);
	return stubs;
}
