import { hash } from "node:crypto";
import * as path from "node:path";
import { INTL_SERVICE_INSTALLERS } from "../../contracts/runtime/intl-services.ts";
import { BuildConfigError } from "../build-config-error.ts";
import { isLanguageTag } from "../build-config-values.ts";
import type { IntlLanguages } from "../build-config-values.ts";
import { DamagedPackError } from "../runtime-package.ts";
import { readWithIdentity } from "../store/store.ts";
import { verifyFiles } from "./pack.ts";
import type { PackFile, PackTrust, RuntimePack } from "./pack.ts";

/**
 * What the runtime pack has of locale data: `runtime/intl-data` writes it, and pack
 * preparation adds the digests. A group is the data that some of the services read, with a
 * file per language, and `und` files for what belongs to none.
 */
export interface IntlDataIndex {
	/** In the order of the runtime's `Group` enumeration, whose numbers the table holds. */
	readonly groups: Readonly<
		Record<
			string,
			{
				readonly services: ReadonlyArray<string>;
				readonly files: Readonly<Record<string, readonly [size: number, sha256: string]>>;
			}
		>
	>;
	/** The languages that need an `und-*` file, such as a segmentation dictionary. */
	readonly shared: Readonly<Record<string, ReadonlyArray<string>>>;
	readonly languages: Readonly<Record<string, IntlLanguage>>;
}

interface IntlLanguage {
	/** Every locale of the language that a program can ask for. */
	readonly tags: ReadonlyArray<string>;
	/** The tag with its script, for a tag whose region implies one: `zh-TW` is `zh-Hant-TW`. */
	readonly implied?: Readonly<Record<string, string>>;
	/** Languages whose data the runtime reads where this one has none. */
	readonly parents?: ReadonlyArray<string>;
}

/** The locale data of one program, whose files hold the bytes the pack recorded. */
export interface IntlData {
	/** Names the files' contents and the locales, so equal digests link equal data. */
	readonly digest: string;
	/** The locales that the program offers, sorted. */
	readonly tags: ReadonlyArray<string>;
	/** Whether the runtime has data for a requested locale that this program doesn't offer. */
	readonly leavesOut: (locale: string) => boolean;
	readonly files: ReadonlyArray<
		PackFile & { readonly group: number; readonly language: string }
	>;
	readonly changedFile: () => string | undefined;
}

export const INTL_DATA_DIRECTORY = "intl";
export const INTL_DATA_INDEX = `${INTL_DATA_DIRECTORY}/index.json`;
/** The runtime's name for the table that `intlDataTable` makes; the pack holds an empty one. */
export const INTL_DATA_SYMBOL = "_mal_intl_data";

export function intlDataFile(group: string, name: string): string {
	return `${INTL_DATA_DIRECTORY}/${group}/${name}.postcard`;
}

/** The services of a program's installers, by the names the index gives them. */
export function intlServices(installers: ReadonlyArray<string>): ReadonlyArray<string> {
	if (!installers.includes("intl")) return [];
	return [
		"Locale",
		...INTL_SERVICE_INSTALLERS.flatMap(({ installer, global }) =>
			installers.includes(installer) ? [global] : [],
		),
	];
}

/** Every service, for a product that decides at run time which ones it uses. */
export const ALL_INTL_SERVICES: ReadonlyArray<string> = intlServices([
	"intl",
	...INTL_SERVICE_INSTALLERS.map(({ installer }) => installer),
]);

const hasRegion = (tag: string) => /-(?:[A-Z]{2}|\d{3})(?:-|$)/.test(tag);

/** The locales that `requested` brings: itself, what it falls back to and, without a region, its regions. */
function selectTags(index: IntlDataIndex, requested: string): ReadonlyArray<string> {
	const { tags, implied = {} } = index.languages[requested.split("-")[0]!] ?? {
		tags: [],
	};
	const locale = implied[requested] ?? requested;
	const regions = !hasRegion(requested);
	const brought = (tag: string) => {
		const candidate = implied[tag] ?? tag;
		return candidate === locale || (regions && candidate.startsWith(`${locale}-`));
	};
	if (!tags.some(brought)) {
		const available = tags.length === 0 ? "" : `; it has ${tags.join(", ")}`;
		throw new BuildConfigError(
			`engine.intl.languages: the runtime has no data for '${requested}'${available}`,
		);
	}
	return tags.filter(
		(tag) => brought(tag) || locale.startsWith(`${implied[tag] ?? tag}-`),
	);
}

/**
 * The files of the pack that `services` read for `languages`, and the locales these
 * offer. English comes with every selection, since it is what a program falls back to.
 */
export function selectIntlData(
	index: IntlDataIndex,
	services: ReadonlyArray<string>,
	languages: IntlLanguages,
): Pick<IntlData, "tags" | "files"> {
	const requested =
		languages === "all" ? Object.keys(index.languages) : ["en", ...languages];
	const tags = new Set(requested.flatMap((tag) => selectTags(index, tag)));
	const selected = new Set(
		requested.flatMap((tag) => {
			const language = tag.split("-")[0]!;
			return [language, ...(index.languages[language]!.parents ?? [])];
		}),
	);
	const files = Object.entries(index.groups).flatMap(([name, group], number) =>
		group.services.some((service) => services.includes(service))
			? Object.entries(group.files).flatMap(([file, [size, sha256]]) => {
					const language = file.split("-")[0]!;
					return selected.has(language) ||
						(language === "und" &&
							(index.shared[file]?.some((user) => selected.has(user)) ?? true))
						? [{ group: number, language, path: intlDataFile(name, file), size, sha256 }]
						: [];
				})
			: [],
	);
	return {
		// The runtime searches both by the order of their bytes.
		tags: [...tags].sort(),
		files: files.sort(
			(left, right) =>
				left.group - right.group ||
				(left.language < right.language ? -1 : left.language > right.language ? 1 : 0),
		),
	};
}

/** Reads the index of a pack, whose digest the manifest records. */
export function readIntlIndex(
	directory: string,
	{ path: name, size, sha256 }: PackFile,
): { readonly index: IntlDataIndex; readonly file: PackFile } {
	const file = path.join(directory, name);
	let bytes: Uint8Array | undefined;
	try {
		({ bytes } = readWithIdentity(file));
	} catch {
		// A missing index is as damaged as a changed one.
	}
	if (bytes?.length !== size || hash("sha256", bytes) !== sha256)
		throw new DamagedPackError(file, directory);
	return {
		index: JSON.parse(new TextDecoder().decode(bytes)) as IntlDataIndex,
		file: { path: name, size, sha256 },
	};
}

/** The locale data of the pack at `directory`: its index and every file this lists. */
export function intlDataFiles(
	directory: string,
	intlData: PackFile,
): ReadonlyArray<PackFile> {
	const { index } = readIntlIndex(directory, intlData);
	return [
		intlData,
		...Object.entries(index.groups).flatMap(([group, { files }]) =>
			Object.entries(files).map(([name, [size, sha256]]) => ({
				path: intlDataFile(group, name),
				size,
				sha256,
			})),
		),
	];
}

/** Throws, naming the file, unless the pack at `directory` has all of its locale data. */
export function verifyIntlData(
	directory: string,
	intlData: PackFile,
	trust?: PackTrust,
): void {
	verifyFiles(
		directory,
		intlDataFiles(directory, intlData),
		trust && { ...trust, key: hash("sha256", `${directory}\0all\0${intlData.sha256}`) },
	);
}

/**
 * The locale data that a program with `services` links. It verifies the files it selects
 * and neither reads nor looks at another one.
 */
export function resolveIntlData(
	{ directory, intlData }: Pick<RuntimePack, "directory" | "intlData">,
	services: ReadonlyArray<string>,
	languages: IntlLanguages,
	trust?: PackTrust,
): IntlData {
	const { index, file } = readIntlIndex(directory, intlData);
	const { tags, files } = selectIntlData(index, services, languages);
	const digest = hash(
		"sha256",
		JSON.stringify([
			tags,
			files.map(({ group, language, sha256 }) => [group, language, sha256]),
		]),
	);
	const { changedFile } = verifyFiles(
		directory,
		[file, ...files],
		trust && { ...trust, key: hash("sha256", `${directory}\0${digest}`) },
	);
	return {
		digest,
		tags,
		files,
		changedFile,
		leavesOut(locale) {
			// An extension such as `-u-ca-buddhist` asks for no other data.
			const tag = locale.toLowerCase().replace(/-[a-z\d]-.*$/, "");
			const language = tag.split("-")[0]!;
			return (
				isLanguageTag(tag) &&
				Object.hasOwn(index.languages, language) &&
				!tags.some((linked) => `${tag}-`.startsWith(`${linked.toLowerCase()}-`))
			);
		},
	};
}

const HEADER_BYTES = 12;
const ROW_BYTES = 20;

/**
 * The table that `LinkedData::parse` in `runtime/rust/src/intl_data.rs` reads: its size,
 * the number of files and the size of the locales; a row per file with its group,
 * language, offset and length; the locales; and the files.
 */
export function intlDataTable(
	directory: string,
	{ files, tags }: Pick<IntlData, "files" | "tags">,
): Uint8Array {
	const locales = new TextEncoder().encode(tags.map((tag) => `${tag}\0`).join(""));
	let offset = HEADER_BYTES + files.length * ROW_BYTES + locales.length;
	const table = new Uint8Array(files.reduce((size, file) => size + file.size, offset));
	const view = new DataView(table.buffer);
	view.setUint32(0, table.length, true);
	view.setUint32(4, files.length, true);
	view.setUint32(8, locales.length, true);
	files.forEach((entry, index) => {
		const row = HEADER_BYTES + index * ROW_BYTES;
		const file = path.join(directory, entry.path);
		const { bytes } = readWithIdentity(file);
		if (bytes.length !== entry.size || hash("sha256", bytes) !== entry.sha256)
			throw new DamagedPackError(file, directory);
		view.setUint32(row, entry.group, true);
		new TextEncoder().encodeInto(entry.language, table.subarray(row + 4, row + 12));
		view.setUint32(row + 12, offset, true);
		view.setUint32(row + 16, bytes.length, true);
		table.set(bytes, offset);
		offset += bytes.length;
	});
	table.set(locales, HEADER_BYTES + files.length * ROW_BYTES);
	return table;
}
