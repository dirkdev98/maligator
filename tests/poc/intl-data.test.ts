import {
	constants,
	cpSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { INTL_DATA_INDEX, intlDataFile } from "../../src/driver/intl-data.ts";
import type { IntlDataIndex } from "../../src/driver/intl-data.ts";
import { packFile } from "../../src/driver/pack.ts";
import type { PackManifest } from "../../src/driver/pack.ts";
import {
	build,
	buildsNative,
	outputs,
	preparedPack,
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

	test("changing the languages links what a clean build does and compiles nothing", () => {
		const target = program('console.log(new Intl.NumberFormat("nl").format(1234.5));\n');
		// The executable holds the directory that stack traces name files from, so a clean
		// build has to compile the same files.
		const clean = (languages: Languages) => {
			const other = sourceProject({});
			return built(
				{ ...target, store: other.store, output: other.output },
				pack,
				languages,
			).product!.digest;
		};
		const steps: ReadonlyArray<[Languages, string]> = [
			[undefined, "1,234.5\n"],
			[["nl"], "1.234,5\n"],
			["all", "1.234,5\n"],
			[undefined, "1,234.5\n"],
		];
		for (const [step, [languages, output]] of steps.entries()) {
			const trace = built(target, pack, languages);
			expect(outputs(target).product).toBe(output);
			expect(trace.product!.digest).toBe(clean(languages));
			if (step > 0) expect(trace.counters).toMatchObject({ emissions: 0, linkJobs: 1 });
		}
	});

	test("the locale methods of Temporal link the services that they format with", () => {
		const target = program(`const duration = Temporal.Duration.from("PT1H30M");
console.log(duration.toLocaleString("nl", { style: "long" }));
console.log(Temporal.PlainDate.from("2026-03-09").toLocaleString("nl", { month: "long" }));
`);
		built(target, pack, ["nl"]);
		expect(outputs(target).product).toBe("1 uur en 30 minuten\nmaart\n");
	});

	test("a build opens the files that the program links and no other", () => {
		const hello = built(program("console.log(1);\n"), pack, "all").counters;
		const amount = 'console.log(new Intl.NumberFormat("en-GB").format(1234.5));\n';
		const english = built(program(amount), pack, undefined).counters;
		const { groups } = indexOf(pack);
		const opened = Object.values(groups)
			.filter(({ services }) =>
				services.some((service) => service === "Locale" || service === "NumberFormat"),
			)
			.flatMap(({ files }) => Object.keys(files))
			.filter((file) => file === "und" || file === "en");
		// The index comes on top of the files it lists.
		expect(english.packFilesVerified! - hello.packFilesVerified!).toBe(opened.length + 1);

		// Nothing opens the files that the program doesn't link, so they can be missing.
		const copy = copiedPack();
		for (const [group, { files }] of Object.entries(groups))
			for (const file of Object.keys(files))
				if (file !== "und" && file !== "en")
					rmSync(path.join(path.dirname(copy), intlDataFile(group, file)));
		built(program(amount), copy, undefined);
		rmSync(path.join(path.dirname(copy), path.dirname(INTL_DATA_INDEX)), {
			recursive: true,
		});
		built(program("console.log(1);\n"), copy, "all");
	});

	test("a damaged file fails the build and keeps the last good executable", () => {
		const copy = copiedPack();
		const target = program('console.log(new Intl.NumberFormat("nl").format(1234.5));\n');
		built(target, copy, ["nl"]);
		const file = path.join(path.dirname(copy), intlDataFile("decimal", "nl"));
		const { atime, mtime } = statSync(file);
		const bytes = readFileSync(file);
		bytes[bytes.length - 1]! ^= 1;
		writeFileSync(file, bytes);
		utimesSync(file, atime, mtime);

		const failed = buildWith(target, copy, ["nl"]);
		expect(failed.status).not.toBe(0);
		expect(failed.stderr).toContain(`${file} is damaged`);
		expect(outputs(target).product).toBe("1.234,5\n");
	});

	test("other data in the same pack links the program again", () => {
		const copy = copiedPack();
		const directory = path.dirname(copy);
		const target = program('console.log(new Intl.NumberFormat("nl").format(1234.5));\n');
		const first = built(target, copy, ["nl"]);
		// German separators under the name of Dutch are valid data that formats the same number
		// and differs in its bytes.
		const [dutch, german] = ["nl", "de"].map((name) =>
			path.join(directory, intlDataFile("decimal", name)),
		);
		writeFileSync(dutch!, readFileSync(german!));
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
		expect(second.product!.digest).not.toBe(first.product!.digest);
	});

	test("reports the locales that the project names and the program leaves out", () => {
		const target = sourceProject({
			"main.js": `import "dependency";
const tag = ["fr", "FR"].join("-");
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
