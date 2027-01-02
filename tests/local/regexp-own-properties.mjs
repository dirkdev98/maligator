// A pattern is an object like any other: its own properties sit beside `lastIndex`, and
// everything that changes an object also applies to it.
const report = (label, run) => {
	let result;
	try {
		result = run();
	} catch (error) {
		result = `${error.name}`;
	}
	console.log(label, typeof result === "string" ? result : JSON.stringify(result));
};
const keys = (value) => Reflect.ownKeys(value).map(String);

const extend = (pattern, count) => {
	for (let at = 0; at < count; at++) pattern[`extra${at}`] = { at, text: `own ${at}` };
	return pattern;
};
for (const count of [1, 2, 3, 4, 9, 80]) {
	const pattern = extend(/a(b)?/g, count);
	pattern.exec("-ab-ab");
	report(`${count} added`, () => [
		pattern.lastIndex,
		pattern.test("-ab-ab"),
		pattern.lastIndex,
		Object.keys(pattern).length,
		pattern[`extra${count - 1}`],
		keys(pattern).slice(0, 4),
	]);
}

// The same code sees patterns with and without additions, and objects that only look
// like one.
const advance = (value, by) => {
	value.lastIndex += by;
	return value.lastIndex;
};
const sticky = /b/y;
const many = [
	sticky,
	extend(/b/y, 1),
	extend(/b/y, 5),
	{ lastIndex: 3 },
	Object.create(sticky),
];
for (let round = 0; round < 3; round++)
	report(`advance ${round}`, () => many.map((value) => advance(value, round + 1)));
report("inherited write leaves the prototype", () => [
	sticky.lastIndex,
	Object.hasOwn(many[4], "lastIndex"),
]);

class Scanner extends RegExp {
	#steps = 0;
	label = "scanner";
	constructor(source, flags, origin) {
		super(source, flags);
		this.origin = origin;
	}
	exec(text) {
		this.#steps++;
		return super.exec(text);
	}
	get steps() {
		return this.#steps;
	}
}
report("subclass", () => {
	const scanner = new Scanner("\\w+", "g", { file: "input" });
	const found = "one two three".match(scanner);
	return [
		found,
		scanner.steps,
		scanner.label,
		scanner.origin,
		scanner.lastIndex,
		keys(scanner),
	];
});
report("subclass without fields", () => {
	class Plain extends RegExp {}
	const plain = new Plain("x", "g");
	return [
		plain.test("axbx"),
		plain.lastIndex,
		plain.test("axbx"),
		plain.lastIndex,
		keys(plain),
	];
});

report("deleted and added again", () => {
	const pattern = extend(/c/g, 3);
	delete pattern.extra1;
	pattern.extra1 = "again";
	pattern.test("abcabc");
	return [keys(pattern), pattern.extra1, pattern.lastIndex, delete pattern.extra0];
});
report("lastIndex stays", () => delete /x/.lastIndex);
report("frozen", () => {
	const frozen = Object.freeze(extend(/d/g, 2));
	return [Object.isFrozen(frozen), frozen.extra1, frozen.test("none")];
});
report("frozen match", () => Object.freeze(/d/g).test("d"));
report("sealed", () => {
	const sealed = Object.seal(extend(/d/g, 2));
	sealed.extra0 = 1;
	return [sealed.test("dd"), sealed.lastIndex, sealed.extra0];
});
report("lastIndex made read-only", () => {
	const pattern = /e/g;
	Object.defineProperty(pattern, "lastIndex", { value: 1, writable: false });
	const before = [pattern.lastIndex, pattern.flags];
	try {
		pattern.test("eee");
	} catch (error) {
		before.push(error.name);
	}
	return [before, pattern.lastIndex];
});
report("lastIndex of another kind", () => {
	const pattern = /f/g;
	pattern.lastIndex = { valueOf: () => 2 };
	return [pattern.test("fffff"), pattern.lastIndex];
});

report("another prototype", () => {
	const pattern = extend(/g/g, 1);
	const base = Object.create(RegExp.prototype, {
		shout: { value: () => "shout" },
	});
	Object.setPrototypeOf(pattern, base);
	return [
		pattern.shout(),
		pattern.test("gg"),
		pattern.lastIndex,
		pattern instanceof RegExp,
	];
});
report("compiled again", () => {
	const pattern = extend(/h/g, 2);
	pattern.test("h");
	pattern.compile("i", "y");
	return [
		pattern.source,
		pattern.flags,
		pattern.lastIndex,
		pattern.extra1,
		keys(pattern),
	];
});
report("copied", () => {
	const pattern = extend(/j/g, 2);
	pattern.lastIndex = 4;
	return [{ ...pattern }, Object.assign({}, pattern), Object.entries(pattern).length];
});
report("accessor", () => {
	const pattern = /k/g;
	Object.defineProperty(pattern, "twice", {
		get() {
			return this.lastIndex * 2;
		},
		enumerable: true,
	});
	pattern.test("-k");
	return [pattern.twice, keys(pattern)];
});
report("numbered", () => {
	const pattern = /l/g;
	pattern[0] = "zero";
	pattern[3] = "three";
	return [pattern[0], pattern[3], pattern[1], keys(pattern)];
});

// Additions have to survive collections, and so do the values they replace.
const kept = [];
for (let at = 0; at < 400; at++) {
	const pattern = extend(new RegExp(`m${at % 7}`, "g"), at % 6);
	pattern.test(`-m${at % 7}`);
	if (at % 10 === 0) kept.push(pattern);
}
report("kept", () =>
	kept.map((pattern) => [
		pattern.source,
		pattern.lastIndex,
		...Object.values(pattern).map((v) => v.text),
	]),
);
