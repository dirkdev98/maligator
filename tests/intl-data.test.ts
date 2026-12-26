import { describe, expect, test } from "vitest";
import { selectIntlData } from "../src/driver/intl-data.ts";
import type { IntlDataIndex } from "../src/driver/intl-data.ts";

const files = (...names: ReadonlyArray<string>) =>
	Object.fromEntries(names.map((name) => [name, [1, name] as const]));

const index: IntlDataIndex = {
	groups: {
		locale: { services: ["Locale", "Segmenter"], files: files("und") },
		number: { services: ["NumberFormat"], files: files("und", "en", "nl", "no", "zh") },
		segmentation: { services: ["Segmenter"], files: files("und", "und-han", "en") },
	},
	shared: { "und-han": ["zh"] },
	languages: {
		bal: { tags: ["bal-Latn", "bal-Latn-PK"] },
		en: { tags: ["en", "en-GB"] },
		nl: { tags: ["nl", "nl-BE", "nl-NL"] },
		nb: { tags: ["nb", "nb-NO"], parents: ["no"] },
		no: { tags: ["no"] },
		zh: {
			tags: ["zh", "zh-CN", "zh-Hans", "zh-Hant", "zh-Hant-HK", "zh-TW"],
			implied: { "zh-CN": "zh-Hans-CN", "zh-TW": "zh-Hant-TW" },
		},
	},
};

const paths = (services: ReadonlyArray<string>, languages: "all" | Array<string>) =>
	selectIntlData(index, services, languages).files.map(({ path }) => path);
const tags = (...languages: Array<string>) =>
	selectIntlData(index, ["Locale"], languages).tags;

describe("the locales a selection offers", () => {
	test.each([
		["no language is English with its regions", [], ["en", "en-GB"]],
		["a language brings its regions", ["nl"], ["en", "en-GB", "nl", "nl-BE", "nl-NL"]],
		[
			"a region brings only itself and its language",
			["nl-BE"],
			["en", "en-GB", "nl", "nl-BE"],
		],
		[
			"a script brings the regions that imply it",
			["zh-Hant"],
			["en", "en-GB", "zh", "zh-Hant", "zh-Hant-HK", "zh-TW"],
		],
		[
			"a region brings the script it implies",
			["zh-TW"],
			["en", "en-GB", "zh", "zh-Hant", "zh-TW"],
		],
		[
			"a language without a tag of its own brings those with a script",
			["bal"],
			["bal-Latn", "bal-Latn-PK", "en", "en-GB"],
		],
		[
			"a language doesn't offer the one whose data it reads",
			["nb"],
			["en", "en-GB", "nb", "nb-NO"],
		],
	])("%s", (_name, languages, expected) => {
		expect(tags(...languages)).toEqual(expected);
	});

	test("a language or region without data is a configuration error", () => {
		expect(() => tags("tlh")).toThrow(/(?=.*engine\.intl\.languages)(?=.*\btlh\b)/);
		expect(() => tags("nl-DE")).toThrow(
			/(?=.*engine\.intl\.languages)(?=.*\bnl-DE\b)(?=.*\bnl-BE\b)(?=.*\bnl-NL\b)/,
		);
	});
});

describe("the files a selection reads", () => {
	test("are those of its services and languages", () => {
		expect(paths(["Locale", "NumberFormat"], ["nl"])).toEqual([
			"intl/locale/und.postcard",
			"intl/number/en.postcard",
			"intl/number/nl.postcard",
			"intl/number/und.postcard",
		]);
	});

	test("include the language that another one falls back to", () => {
		expect(paths(["NumberFormat"], ["nb"])).toContain("intl/number/no.postcard");
	});

	test("include a segmentation dictionary only with a language that needs it", () => {
		const dictionary = "intl/segmentation/und-han.postcard";
		expect(paths(["Segmenter"], ["nl"])).not.toContain(dictionary);
		expect(paths(["Segmenter"], ["zh"])).toContain(dictionary);
	});

	test("are all files of the services for every language", () => {
		expect(paths(["NumberFormat"], "all").toSorted()).toEqual(
			Object.keys(index.groups.number!.files)
				.map((tag) => `intl/number/${tag}.postcard`)
				.sort(),
		);
	});
});
