/**
 * Apple describes the libraries of a macOS SDK in text-based stubs: names without code.
 * A link only needs the names it imports, so a runtime pack carries stubs of its own and
 * no SDK. The reader keeps what an arm64 link sees. A stub may name architectures that
 * no linker of today knows, such as the variants a newer Xcode adds.
 */

const DOCUMENT = /^--- !tapi-tbd\r?$/m;
const TARGETS = ["arm64-macos", "arm64e-macos"] as const;

/** The names a library exports, by how a link binds them. */
export interface StubExports {
	readonly symbols: ReadonlySet<string>;
	/** Definitions another image may replace, such as the C++ allocation operators. */
	readonly weak: ReadonlySet<string>;
	readonly threadLocal: ReadonlySet<string>;
	readonly objcClasses: ReadonlySet<string>;
	readonly objcEhTypes: ReadonlySet<string>;
	readonly objcIvars: ReadonlySet<string>;
}

export interface StubLibrary {
	readonly installName: string;
	readonly currentVersion: string;
	readonly compatibilityVersion: string;
	/** Install names of the libraries whose exports this one passes on. */
	readonly reexports: ReadonlyArray<string>;
	readonly exports: StubExports;
}

const EXPORT_KEYS = {
	symbols: "symbols",
	weak: "weak-symbols",
	threadLocal: "thread-local-symbols",
	objcClasses: "objc-classes",
	objcEhTypes: "objc-eh-types",
	objcIvars: "objc-ivars",
} as const satisfies Record<keyof StubExports, string>;
const exportKinds = Object.keys(EXPORT_KEYS) as Array<keyof StubExports>;

/** The fields of one block: a document, or an item of one of its lists. */
type Block = Map<string, string | Array<Block>>;

/**
 * Reads the subset of YAML that stubs use: `key: value` lines, lists in brackets that may
 * span lines, and one level of `- key: value` items under a key.
 */
function readBlocks(text: string, file: string): Block {
	const document: Block = new Map();
	let target = document;
	let items: Array<Block> | undefined;
	const lines = text.split(/\r?\n/);
	for (let at = 0; at < lines.length; at++) {
		const first = lines[at]!;
		if (first.trim() === "" || first === "...") continue;
		const parts = [first];
		// Counted per line: a framework's list runs over thousands of them.
		for (let open = openBrackets(first); open > 0;) {
			const next = lines[++at];
			if (next === undefined) throw new Error(`${file}: unterminated list`);
			parts.push(next.trim());
			open += openBrackets(next);
		}
		const line = parts.join(" ");
		const match = /^( *)(- )?([\w-]+): *(.*)$/.exec(line);
		if (match === null) throw new Error(`${file}: unexpected line: ${line}`);
		const [, indent, item, key, value] = match;
		if (item !== undefined) {
			if (items === undefined) throw new Error(`${file}: list item outside a list`);
			target = new Map();
			items.push(target);
		} else if (indent === "") {
			target = document;
			items = undefined;
		}
		if (value === "") {
			items = [];
			target.set(key!, items);
		} else target.set(key!, value!);
	}
	return document;
}

function openBrackets(line: string): number {
	return line.split("[").length - line.split("]").length;
}

function listOf(block: Block, key: string): Array<string> {
	const value = block.get(key);
	if (typeof value !== "string") return [];
	return value
		.replace(/^\[|\]$/g, "")
		.split(",")
		.map((entry) => unquoted(entry.trim()))
		.filter((entry) => entry !== "");
}

function unquoted(value: string): string {
	return /^(['"]).*\1$/.test(value) ? value.slice(1, -1) : value;
}

/** Reads every library a stub file describes; the first one is the file's own. */
export function readStub(text: string, file: string): Array<StubLibrary> {
	const documents = text.split(DOCUMENT).slice(1);
	if (documents.length === 0) throw new Error(`${file}: not a text-based library stub`);
	return documents.map((source) => {
		const document = readBlocks(source, file);
		if (document.get("tbd-version") !== "4")
			throw new Error(`${file}: only version 4 of the stub format is supported`);
		// An arm64 program may load a library that only names the arm64e variant.
		const declared = listOf(document, "targets");
		const target = TARGETS.find((name) => declared.includes(name));
		const applies = (block: Block) =>
			target !== undefined && listOf(block, "targets").includes(target);
		const blocks = (key: string): Array<Block> => {
			const value = document.get(key);
			return Array.isArray(value) ? value.filter(applies) : [];
		};
		const scalar = (key: string, fallback: string) => {
			const value = document.get(key);
			return typeof value === "string" ? unquoted(value) : fallback;
		};
		const exported = [...blocks("exports"), ...blocks("reexports")];
		return {
			installName: scalar("install-name", ""),
			currentVersion: scalar("current-version", "1"),
			compatibilityVersion: scalar("compatibility-version", "1"),
			reexports: blocks("reexported-libraries").flatMap((block) =>
				listOf(block, "libraries"),
			),
			exports: Object.fromEntries(
				exportKinds.map((kind) => [
					kind,
					new Set(exported.flatMap((block) => listOf(block, EXPORT_KEYS[kind]))),
				]),
			) as unknown as StubExports,
		};
	});
}

/** Writes libraries as an arm64 stub file, with names in a stable order. */
export function writeStub(libraries: ReadonlyArray<StubLibrary>): string {
	const targets = "[ arm64-macos ]";
	const list = (names: Iterable<string>) =>
		`[ ${[...names]
			.sort()
			.map((name) => (/^[\w$.]+$/.test(name) ? name : `'${name}'`))
			.join(", ")} ]`;
	return [
		...libraries.flatMap((library) => {
			const kinds = exportKinds.filter((kind) => library.exports[kind].size > 0);
			return [
				"--- !tapi-tbd",
				"tbd-version: 4",
				`targets: ${targets}`,
				`install-name: '${library.installName}'`,
				`current-version: ${library.currentVersion}`,
				`compatibility-version: ${library.compatibilityVersion}`,
				...(library.reexports.length === 0
					? []
					: [
							"reexported-libraries:",
							`  - targets: ${targets}`,
							`    libraries: [ ${library.reexports.map((name) => `'${name}'`).join(", ")} ]`,
						]),
				...(kinds.length === 0
					? []
					: [
							"exports:",
							`  - targets: ${targets}`,
							...kinds.map(
								(kind) => `    ${EXPORT_KEYS[kind]}: ${list(library.exports[kind])}`,
							),
						]),
			];
		}),
		"...",
		"",
	].join("\n");
}

/**
 * What programs can import from a library: its exports and those of the libraries it
 * passes on, when the same file describes them.
 */
export function visibleExports(libraries: ReadonlyArray<StubLibrary>): StubExports {
	const [main] = libraries;
	const byName = new Map(libraries.map((library) => [library.installName, library]));
	const reached = new Set<StubLibrary>();
	const visit = (library: StubLibrary | undefined) => {
		if (library === undefined || reached.has(library)) return;
		reached.add(library);
		for (const name of library.reexports) visit(byName.get(name));
	};
	visit(main);
	return Object.fromEntries(
		exportKinds.map((kind) => [
			kind,
			new Set([...reached].flatMap((library) => [...library.exports[kind]])),
		]),
	) as unknown as StubExports;
}
