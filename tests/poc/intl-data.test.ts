import { spawnSync } from "node:child_process";
import {
	constants,
	cpSync,
	existsSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { storedHead } from "../../bench/poc/scaling/harness.ts";
import { readHead } from "../../src/driver/build.ts";
import {
	INTL_DATA_DIRECTORY,
	INTL_DATA_INDEX,
	intlDataFile,
} from "../../src/driver/intl-data.ts";
import type { IntlDataIndex } from "../../src/driver/intl-data.ts";
import { packFile } from "../../src/driver/pack.ts";
import type { PackManifest } from "../../src/driver/pack.ts";
import { Store } from "../../src/store/store.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	outputs,
	preparedPack,
	recordFiles,
	removeProjects,
	scratchRoot,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

const AMOUNTS = `import { execution } from "maligator:process";
const tags = ["en-GB", "nl", "nl-BE", "pt-BR", "de-DE", "ja"];
console.log(JSON.stringify(execution.config.engine.intl.languages));
console.log(Intl.NumberFormat.supportedLocalesOf(tags).join());
for (const tag of tags) {
	const amount = new Intl.NumberFormat(tag, { style: "currency", currency: "EUR" });
	console.log(tag, amount.resolvedOptions().locale, amount.format(1234.5));
}
const requested = new Intl.NumberFormat(["de", "nl-NL", "en"]);
console.log(requested.resolvedOptions().locale, requested.format(1234.5));
`;

/** Prints, per service, the offered of the locales in argv[3] and what it makes of each in argv[2]. */
const SERVICES = `const day = new Date(Date.UTC(2024, 4, 3, 13, 5));
const services = {
	Collator: [{}, (it) => ["z", "\u00e4", "a", "B"].sort(it.compare)],
	DateTimeFormat: [{ dateStyle: "long", timeZone: "UTC" }, (it) => it.format(day)],
	DisplayNames: [{ type: "region" }, (it) => ["NL", "DE"].map((code) => it.of(code))],
	DurationFormat: [{ style: "long" }, (it) => it.format({ hours: 1, minutes: 2 })],
	ListFormat: [{}, (it) => it.format(["a", "b", "c"])],
	NumberFormat: [{ style: "currency", currency: "EUR" }, (it) => it.format(1234.5)],
	PluralRules: [{ type: "ordinal" }, (it) => [1, 2, 3, 8].map((number) => it.select(number))],
	RelativeTimeFormat: [{ numeric: "auto" }, (it) => [it.format(-1, "day"), it.format(3, "week")]],
	Segmenter: [{ granularity: "word" }, (it) => Array.from(it.segment("one two, three"), ({ segment }) => segment)],
};
const [formatted, asked] = process.argv.slice(2).map((tags) => tags.split(","));
for (const [name, [options, show]] of Object.entries(services)) {
	console.log(name, Intl[name].supportedLocalesOf(asked).join());
	for (const tag of formatted) {
		const service = new Intl[name](tag, options);
		// Node drops the region of a locale whose data is that of its language.
		const { language } = new Intl.Locale(service.resolvedOptions().locale);
		console.log(name, language, JSON.stringify(show(service)));
	}
}
`;

type Languages = "all" | ReadonlyArray<string> | undefined;

function program(source = AMOUNTS): Project {
	return sourceProject({ "main.js": source });
}

function buildWith(target: Project, pack: string, languages: Languages) {
	const config = path.join(target.root, "engine.config.mjs");
	writeFileSync(
		config,
		`export default ${JSON.stringify({ engine: { intl: { languages } } })};\n`,
	);
	return build(target, pack, ["--config", config]);
}

function built(target: Project, pack: string, languages: Languages) {
	const { status, stderr, trace } = buildWith(target, pack, languages);
	expect(status, stderr).toBe(0);
	return trace!;
}

describe.skipIf(!buildsNative)("locale data", () => {
	let pack: string;

	beforeAll(() => {
		pack = preparedPack();
	}, 20 * 60_000);

	afterAll(removeProjects);

	/** A copy of the pack whose files a test can change. */
	function copiedPack(): string {
		const directory = path.join(scratchRoot(), "pack");
		cpSync(path.dirname(pack), directory, {
			recursive: true,
			mode: constants.COPYFILE_FICLONE,
		});
		return path.join(directory, path.basename(pack));
	}

	function indexOf(manifest: string): IntlDataIndex {
		return JSON.parse(
			readFileSync(path.join(path.dirname(manifest), INTL_DATA_INDEX), "utf8"),
		) as IntlDataIndex;
	}

	test.each<[string, Languages, Array<string>]>([
		[
			"English alone",
			undefined,
			[
				"[]",
				"en-GB",
				"en-GB en-GB €1,234.50",
				"nl en-US €1,234.50",
				"nl-BE en-US €1,234.50",
				"pt-BR en-US €1,234.50",
				"de-DE en-US €1,234.50",
				"ja en-US €1,234.50",
				"en 1,234.5",
			],
		],
		[
			"a language with its regions and one region of another",
			["nl", "pt-br"],
			[
				'["nl","pt-BR"]',
				"en-GB,nl,nl-BE,pt-BR",
				"en-GB en-GB €1,234.50",
				"nl nl € 1.234,50",
				"nl-BE nl-BE € 1.234,50",
				"pt-BR pt-BR € 1.234,50",
				"de-DE en-US €1,234.50",
				"ja en-US €1,234.50",
				"nl-NL 1.234,5",
			],
		],
		[
			"every language",
			"all",
			[
				'"all"',
				"en-GB,nl,nl-BE,pt-BR,de-DE,ja",
				"en-GB en-GB €1,234.50",
				"nl nl € 1.234,50",
				"nl-BE nl-BE € 1.234,50",
				"pt-BR pt-BR € 1.234,50",
				"de-DE de-DE 1.234,50 €",
				"ja ja €1,234.50",
				"de 1.234,5",
			],
		],
	])("%s formats in the linked languages", (_name, languages, expected) => {
		const target = program();
		built(target, pack, languages);
		const lines = outputs(target).product.replaceAll("\u00a0", " ").trimEnd().split("\n");
		expect(lines).toEqual(expected);
	});

	/** The data files of English, Dutch, German and no language that an executable holds. */
	function linkedData(executable: Buffer): ReadonlyArray<string> {
		return Object.entries(indexOf(pack).groups).flatMap(([group, { files }]) =>
			Object.keys(files)
				.filter((name) => /^(?:und|en|nl|de)(?:-|$)/.test(name))
				.map((name) => intlDataFile(group, name))
				.filter((file) =>
					executable.includes(readFileSync(path.join(path.dirname(pack), file))),
				),
		);
	}

	test("changing the languages matches a clean build’s output, linked data and bytes while reusing compiled code", () => {
		const target = sourceProject({
			"services.js": SERVICES,
			"main.js": `import "./services.js";
import { execution } from "maligator:process";
console.log(JSON.stringify(execution.config.engine.intl));
`,
		});
		const asked = "en-GB,nl,de-DE";
		const english = { formatted: "en-GB,en-US,en-US", offered: "en-GB" };
		const steps: ReadonlyArray<
			[Languages, typeof english, reported: unknown, linked: ReadonlyArray<string>]
		> = [
			[undefined, english, [], ["en"]],
			[
				["nl"],
				{ formatted: "en-GB,nl,en-US", offered: "en-GB,nl" },
				["nl"],
				["en", "nl"],
			],
			["all", { formatted: asked, offered: asked }, "all", ["de", "en", "nl"]],
			[undefined, english, [], ["en"]],
		];
		// Of the locales asked for, the ones left out are formatted in the default locale.
		const environment = { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" };
		const run = (command: string, args: ReadonlyArray<string>) => {
			const { status, stdout, stderr } = spawnSync(command, args, {
				encoding: "utf8",
				env: environment,
			});
			expect(status, stderr).toBe(0);
			return stdout;
		};
		const node = path.join(target.graph.root, "services.js");
		const selections: Array<string> = [];
		const store = new Store(target.store);
		for (const [
			step,
			[languages, { formatted, offered }, reported, linked],
		] of steps.entries()) {
			const { counters, product } = built(target, pack, languages);
			// Only the configuration that `maligator:process` reports compiles again, and the
			// last step finds that of the first.
			if (step > 0)
				expect(counters).toMatchObject({
					emissions: step === steps.length - 1 ? 0 : 1,
					linkJobs: 1,
				});
			const output = run(target.output, [asked, asked]);
			const config = output.lastIndexOf("{");
			expect(JSON.parse(output.slice(config))).toEqual({
				enabled: true,
				languages: reported,
			});
			expect(output.slice(0, config)).toBe(
				run(process.execPath, [node, formatted, offered]),
			);

			// The executable holds the directory that stack traces name files from, so a clean
			// build has to compile the same files.
			const clean = cleanCopy(target);
			built(clean, pack, languages);
			expect(run(clean.output, [asked, asked])).toBe(output);
			const executable = readFileSync(target.output);
			const data = linkedData(executable);
			// This digest commits to every linked tag and each group's language and payload.
			const head = recordFiles(target.store, "product")
				.map(({ file }) => readHead(store, path.basename(file, ".json"))?.head)
				.find((head) => head?.product.digest === product!.digest);
			const selection = head?.intl;
			expect(selection?.digest).toBeTruthy();
			expect(selection).toEqual(storedHead(clean.store).head.intl);
			selections.push(selection!.digest);
			expect(executable.equals(readFileSync(clean.output))).toBe(true);
			const names = new Set(data.map((file) => path.basename(file, ".postcard")));
			expect([...names].filter((name) => !name.startsWith("und")).sort()).toEqual(linked);
			// The models that split Thai or Chinese text come with a language that needs them.
			expect(names.has("und-thai")).toBe(languages === "all");
		}
		expect(new Set(selections.slice(0, -1)).size).toBe(steps.length - 1);
		expect(selections.at(-1)).toBe(selections[0]);
	});

	test("the locale methods of Temporal link the services that they format with", () => {
		const target = program(`const duration = Temporal.Duration.from("PT1H30M");
console.log(duration.toLocaleString("nl", { style: "long" }));
console.log(Temporal.PlainDate.from("2026-03-09").toLocaleString("nl", { month: "long" }));
`);
		built(target, pack, ["nl"]);
		expect(outputs(target).product).toBe("1 uur en 30 minuten\nmaart\n");
	});

	/**
	 * Names of months, weekdays, regions and currencies in `locale` that no English name
	 * contains, without those so short that the bytes of code can spell them by chance.
	 */
	function ownNames(locale: string): ReadonlyArray<string> {
		const names = (tag: string) => {
			const date = (options: Intl.DateTimeFormatOptions, month: number, day: number) =>
				new Intl.DateTimeFormat(tag, { ...options, timeZone: "UTC" }).format(
					Date.UTC(2024, month, day),
				);
			const regions = new Intl.DisplayNames(tag, { type: "region" });
			const currency = (code: string) =>
				new Intl.NumberFormat(tag, {
					style: "currency",
					currency: code,
					currencyDisplay: "name",
				})
					.formatToParts(2)
					.find(({ type }) => type === "currency")!.value;
			return [
				...Array.from({ length: 12 }, (_, month) => date({ month: "long" }, month, 1)),
				...Array.from({ length: 7 }, (_, day) => date({ weekday: "long" }, 0, 1 + day)),
				...["NL", "DE", "FR", "RU", "JP", "GR", "EG"].map((code) => regions.of(code)!),
				...["EUR", "USD", "RUB", "CHF", "SEK"].map(currency),
			];
		};
		const english = names("en").join("\n").toLowerCase();
		return names(locale).filter(
			(name) =>
				name.length >= 3 &&
				Buffer.byteLength(name) >= 6 &&
				!english.includes(name.toLowerCase()),
		);
	}

	test("an executable with every service in English holds no text of another language", () => {
		const target = program(
			readFileSync(new URL("../../bench/size/intl-all.mjs", import.meta.url), "utf8"),
		);
		const languages = ["nl", "de", "fr", "ru", "ja"];
		const texts = (encoding: "utf8" | "utf16le") => {
			const executable = readFileSync(target.output);
			return languages.map((language) =>
				ownNames(language).filter((name) =>
					executable.includes(Buffer.from(name, encoding)),
				),
			);
		};
		built(target, pack, "all");
		const found = texts("utf8");
		for (const [index, language] of languages.entries()) {
			expect(ownNames(language).length, language).toBeGreaterThan(10);
			expect(found[index], language).toEqual(ownNames(language));
		}
		// A dictionary that splits words holds some of the names in this encoding.
		expect(texts("utf16le").flat()).not.toEqual([]);

		built(target, pack, undefined);
		expect(texts("utf8").flat()).toEqual([]);
		expect(texts("utf16le").flat()).toEqual([]);
	});

	test("Hello World reads and hashes no locale data on cold or warm builds", () => {
		const copy = copiedPack();
		const { files } = JSON.parse(readFileSync(copy, "utf8")) as PackManifest;
		const target = program('console.log("Hello World");\n');
		const languages: ReadonlyArray<Languages> = [undefined, ["nl", "de", "ja"], "all"];
		const packBytes = files.reduce((total, file) => total + file.size, 0);
		for (const selected of languages)
			expect(
				built(cleanCopy(target), copy, selected).counters,
				`a cold build with ${JSON.stringify(selected)}`,
			).toMatchObject({
				packFilesVerified: files.length,
				packBytesVerified: packBytes,
				packFilesTrusted: 0,
			});
		built(target, copy, undefined);
		for (const selected of languages)
			expect(
				built(target, copy, selected).counters,
				`a warm build with ${JSON.stringify(selected)}`,
			).toMatchObject({
				packFilesVerified: 0,
				packBytesVerified: 0,
				packFilesTrusted: files.length,
			});
		rmSync(path.join(path.dirname(copy), INTL_DATA_DIRECTORY), { recursive: true });
		built(cleanCopy(target), copy, "all");
	});

	test("a date and an amount in English open the files they need and no other", () => {
		const source = `const day = new Date(Date.UTC(2024, 4, 3));
console.log(day.toLocaleDateString("en-GB", { dateStyle: "long", timeZone: "UTC" }));
console.log(new Intl.NumberFormat("en-GB", { style: "currency", currency: "EUR" }).format(1234.5));
`;
		// Nothing opens the files that the program doesn't link, so they can be missing.
		const copy = copiedPack();
		const directory = path.dirname(copy);
		const needed: Array<string> = [];
		for (const [group, { services, files }] of Object.entries(indexOf(copy).groups))
			for (const name of Object.keys(files)) {
				const file = intlDataFile(group, name);
				if (
					services.some((service) =>
						["DateTimeFormat", "NumberFormat"].includes(service),
					) &&
					(name === "und" || name === "en")
				)
					needed.push(file);
				else rmSync(path.join(directory, file));
			}
		expect(needed.filter((file) => file.includes("segmentation"))).toEqual([]);

		const target = program(source);
		const { files } = JSON.parse(readFileSync(copy, "utf8")) as PackManifest;
		// The index comes on top of the files it lists.
		expect(built(target, copy, undefined).counters.packFilesVerified).toBe(
			files.length + needed.length + 1,
		);
		expect(outputs(target).product).toBe("3 May 2024\n€1,234.50\n");
	});

	test("a damaged locale file keeps the last good executable and leaves a new destination absent", () => {
		const copy = copiedPack();
		const target = program('console.log(new Intl.NumberFormat("nl").format(1234.5));\n');
		built(target, copy, ["nl"]);
		const good = readFileSync(target.output);
		const file = path.join(path.dirname(copy), intlDataFile("decimal", "nl"));
		const { atime, mtime } = statSync(file);
		const bytes = readFileSync(file);
		bytes[bytes.length - 1]! ^= 1;
		writeFileSync(file, bytes);
		utimesSync(file, atime, mtime);

		const failed = buildWith(target, copy, ["nl"]);
		expect(failed.status).not.toBe(0);
		expect(failed.stderr).toContain(`${file} is damaged`);
		expect(readFileSync(target.output).equals(good)).toBe(true);

		const fresh = cleanCopy(target);
		const refused = buildWith(fresh, copy, ["nl"]);
		expect(refused.status).not.toBe(0);
		expect(refused.stderr).toContain(`${file} is damaged`);
		expect(existsSync(fresh.output)).toBe(false);
	});

	test("other data in the same pack links the program again", () => {
		const copy = copiedPack();
		const directory = path.dirname(copy);
		const target = program('console.log(new Intl.NumberFormat("nl").format(1234.5));\n');
		built(target, copy, ["nl"]);
		const dutch = path.join(directory, intlDataFile("decimal", "nl"));
		const german = path.join(directory, intlDataFile("decimal", "de"));
		const original = readFileSync(dutch);
		const replacement = readFileSync(german);
		const before = readFileSync(target.output);
		expect(before.includes(original)).toBe(true);
		expect(before.includes(replacement)).toBe(false);
		writeFileSync(dutch, replacement);
		const index = indexOf(copy);
		const { size, sha256 } = packFile(directory, intlDataFile("decimal", "nl"));
		(index.groups.decimal!.files as Record<string, readonly [number, string]>).nl = [
			size,
			sha256,
		];
		writeFileSync(path.join(directory, INTL_DATA_INDEX), JSON.stringify(index));
		const manifest = JSON.parse(readFileSync(copy, "utf8")) as PackManifest;
		writeFileSync(
			copy,
			JSON.stringify({ ...manifest, intlData: packFile(directory, INTL_DATA_INDEX) }),
		);

		const second = built(target, copy, ["nl"]);
		expect(second.counters).toMatchObject({ emissions: 0, linkJobs: 1 });
		const after = readFileSync(target.output);
		expect(after.includes(replacement)).toBe(true);
		expect(after.includes(original)).toBe(false);
	});

	test("reports the locales that the project names and the program leaves out", () => {
		const target = sourceProject({
			"main.js": `import "dependency";
const tag = ["fr", process.argv[2]].join("-");
console.log(new Intl.NumberFormat("de-DE").format(1), (2).toLocaleString("nl"));
console.log("a".localeCompare("b", "sv"), new Intl.NumberFormat("en-AU").format(3));
console.log(new Intl.NumberFormat(tag).format(4), new Intl.NumberFormat("de-u-nu-latn").format(5));
`,
			"node_modules/dependency/package.json":
				'{ "name": "dependency", "main": "index.js" }',
			"node_modules/dependency/index.js": 'console.log((1).toLocaleString("it"));\n',
		});
		expect(built(target, pack, undefined).details.unlinkedLocales).toEqual([
			"de-DE",
			"de-u-nu-latn",
			"nl",
			"sv",
		]);
		expect(built(target, pack, ["de", "nl", "sv"]).details.unlinkedLocales).toBe(
			undefined,
		);
	});
});
