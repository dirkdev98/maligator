"use strict";
// Methods in the fields of a literal, whose places the compiler knows, are called through `this`.
const parserOf = (options) => ({
	options,
	state: { at: 0, unit: "", seen: [], fields: 0, records: 0, quoted: false },
	parse(text) {
		const { state } = this;
		state.at = 0;
		while (state.at < text.length) {
			if (this.isDelimiter(text, state.at)) this.onField(text[state.at], "field");
			else if (text[state.at] === "\n") this.onField("|", "record");
			state.at++;
		}
		this.onField("$", "record");
		return state.seen.join("") + this.options.name + state.records + "/" + state.fields;
	},
	isDelimiter(text, at) {
		const { delimiters, quote } = this.options;
		if (text[at] === quote) this.state.quoted = !this.state.quoted;
		if (this.state.quoted) return false;
		for (let i = 0; i < delimiters.length; i++) {
			const delimiter = delimiters[i];
			let matches = 0;
			while (matches < delimiter.length && delimiter[matches] === text[at + matches])
				matches++;
			if (matches === delimiter.length) return true;
		}
		return false;
	},
	onField(unit, kind) {
		const { state } = this;
		if (kind === "record") {
			state.records++;
			if (state.records % 3 === 0) state.seen.push(";");
		} else state.fields += kind.length === 5 ? 1 : 2;
		if (state.seen.length > 5) state.seen.shift();
		state.unit = state.unit === unit ? unit.toUpperCase() : unit;
		state.seen.push(state.at + state.unit);
	},
});
const text = 'a,"b;",c;d;e\nf,g';
const comma = parserOf({ name: "x", delimiters: [","], quote: '"' });
const both = parserOf({ name: "y", delimiters: [",", ";d"], quote: "'" });
const results = [];
for (let i = 0; i < 40; i++) results.push([comma, both][i % 2].parse(text));
comma.isDelimiter = (_, at) => at === 2;
results.push(comma.parse(text), both.parse(text), Object.create(both).parse("q;d"));
comma.onField = () => comma.state.seen.push("own");
results.push(comma.parse(text));
console.log(results.slice(-7).join("\n"));
