"use strict";

const tags_js_1 = require("./tags.cjs");

function name(tag) {
	switch (tag) {
		case tags_js_1.Tag.Lid:
			return "a lid";
		case tags_js_1.Tag.Jar:
			return "a jar";
		case tags_js_1.Tag.Box:
		case tags_js_1.Tag.Tin:
			return "a container";
		case tags_js_1.Tag.Bag:
			return "a bag";
		case tags_js_1.Tag.Cup:
			return "a cup";
		case tags_js_1.Tag.Pot:
			return "a pot";
		case tags_js_1.Tag.Pan:
			return "a pan";
		case tags_js_1.Tag.Urn:
			return "an urn";
		case tags_js_1.LIMIT + 1:
			return "one more";
		default:
			return "nothing";
	}
}

/** Loose comparisons convert `tag`, which can change what the next one reads. */
function loosely(tag) {
	if (tag == tags_js_1.Tag.Jar) return "a jar";
	if (tag == tags_js_1.Tag.Box) return "a box";
	if (tag == tags_js_1.Tag.Tin) return "a tin";
	return "nothing";
}

const names = () =>
	Array.from({ length: 12 }, (_, tag) => name(tag))
		.concat(["1", null, undefined, NaN, -0, 1.5].map(name))
		.join();

const scenarios = {
	constants: () => names(),
	enum() {
		const before = names();
		tags_js_1.Tag.Pot = 4;
		return [before, names()];
	},
	replaced() {
		const before = names();
		tags_js_1.Tag = { ...tags_js_1.Tag, Lid: 11 };
		return [before, names()];
	},
	getter() {
		const before = names();
		const reads = [];
		Object.defineProperty(tags_js_1.Tag, "Tin", {
			get() {
				reads.push("Tin");
				return 10;
			},
		});
		return [before, name(10), name(1), name(8), reads];
	},
	conversion() {
		const tag = {
			valueOf() {
				tags_js_1.Tag.Box = 40;
				return 40;
			},
		};
		return [loosely(2), loosely(tag), loosely(2)];
	},
};

console.log(JSON.stringify(scenarios[process.env.SWITCH_CASE]()));
