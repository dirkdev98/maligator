// Texts that ICU and ICU4X split the same way, in every form that a string has.
const texts = {
	empty: "",
	one: "q",
	ascii: "Plain words, and 3.5 more.",
	"line ends": "a\r\nb\n\rc\r\n\r\n\r",
	"Latin-1": "caf\u00e9\u00ad \u00a9\u00ae \u00bfqu\u00e9?",
	marks: "e\u0301a\u0300\u0323 n\u0303",
	emoji:
		"\u{1F468}\u200d\u{1F469}\u200d\u{1F467} \u{1F44D}\u{1F3FD} \u{1F1F3}\u{1F1F1}\u{1F1E7}\u{1F1EA}",
	Hangul: "\u1112\u1161\u11ab \uae00",
	"one surrogate": "x\ud83dy",
	sentences: "First one. Second one? Third!",
	long: "na\u00efve \u{1F600} text ".repeat(40),
};
const shapes = {
	flat: (text) => text,
	rope: (text) => `${text.slice(0, text.length >> 1)}${text.slice(text.length >> 1)}`,
	part: (text) => `<${text}>`.slice(1, -1),
};
const segmenters = Object.fromEntries(
	["grapheme", "word", "sentence"].map((granularity) => [
		granularity,
		new Intl.Segmenter("en", { granularity }),
	]),
);

const results = {};

for (const [granularity, segmenter] of Object.entries(segmenters))
	for (const [name, text] of Object.entries(texts))
		results[`${granularity} segments of ${name} text`] = Object.values(shapes).map(
			(shape) =>
				[...segmenter.segment(shape(text))].map((data) => ({
					...data,
					input: data.input === text,
				})),
		);

results["containing finds the segment of every index"] = Object.values(segmenters).map(
	(segmenter) => {
		const segments = segmenter.segment("ab \u{1F468}\u200d\u{1F469} c\r\nd.");
		return [-1, 0, 1, 2, 3, 5, 7, 9, 10, 11, 12, 13, 14, NaN, 1.9, "4", undefined].map(
			(index) => segments.containing(index) ?? "none",
		);
	},
);

results["a segment is an ordinary object of its own"] = (() => {
	const segments = segmenters.word.segment("to be");
	const [first] = segments;
	const described = Object.entries(Object.getOwnPropertyDescriptors(first));
	first.segment = "changed";
	first.extra = true;
	delete first.index;
	return [
		described,
		Object.getPrototypeOf(first) === Object.prototype,
		Object.keys(first),
		[...segments][0],
		segments.containing(0),
	];
})();

results["iterators of the same segments keep their own place"] = (() => {
	const segments = segmenters.grapheme.segment("abc");
	const [one, other] = [segments[Symbol.iterator](), segments[Symbol.iterator]()];
	const steps = [
		one.next(),
		one.next(),
		other.next(),
		one.next(),
		one.next(),
		one.next(),
	];
	return [
		steps,
		[...other].map(({ segment }) => segment),
		other.next(),
		one[Symbol.iterator]() === one,
		Object.prototype.toString.call(one),
	];
})();

results["a loop that stops early can go on with the same iterator"] = (() => {
	const iterator = segmenters.word.segment("one two three")[Symbol.iterator]();
	const seen = [];
	for (const { segment, isWordLike } of {
		[Symbol.iterator]: () => ({ next: () => iterator.next() }),
	}) {
		if (!isWordLike) break;
		seen.push(segment);
	}
	for (const { segment } of iterator) seen.push(segment);
	return seen;
})();

results["a loop calls the next method that the program gave an iterator"] = (() => {
	const iterator = segmenters.word.segment("a b")[Symbol.iterator]();
	const { next } = iterator;
	let calls = 0;
	iterator.next = function () {
		calls++;
		return next.call(this);
	};
	return [[...iterator].map(({ segment }) => segment), calls];
})();

results["methods refuse other receivers"] = (() => {
	const segments = segmenters.word.segment("a b");
	const iterator = segments[Symbol.iterator]();
	return [
		() => iterator.next.call(segments),
		() => segments.containing.call(iterator, 0),
		() => segments[Symbol.iterator].call(segmenters.word),
		() => segmenters.word.segment.call(segments, ""),
	].map((call) => {
		try {
			return call();
		} catch (error) {
			return error.constructor.name;
		}
	});
})();

console.log(JSON.stringify(results));
