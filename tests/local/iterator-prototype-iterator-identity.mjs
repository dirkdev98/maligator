// %IteratorPrototype%[@@iterator] returns its this value unchanged, for any receiver,
// with no brand check, and every iterator prototype and generator inherits it.
const method = Iterator.prototype[Symbol.iterator];
const log = [];

function direct(receiver) {
	return method.call(receiver);
}
function inherited(iterator) {
	return iterator[Symbol.iterator]();
}
function* generator() {
	yield 1;
}
function same(receiver) {
	return Object.is(direct(receiver), receiver);
}

function main() {
	const receivers = [
		undefined,
		null,
		0,
		-0,
		NaN,
		"text",
		true,
		10n,
		Symbol.for("iterator"),
		{},
		[1, 2],
		() => 1,
	];
	for (const receiver of receivers) log.push(`${typeof receiver} ${same(receiver)}`);

	const sources = [
		[1, 2].values(),
		[1, 2].entries(),
		new Map([[1, 2]]).keys(),
		new Set([1]).values(),
		"ab"[Symbol.iterator](),
		"a1b2".matchAll(/\d/g),
		generator(),
		Iterator.from({ next: () => ({ done: true }) }),
		[1].values().map((x) => x),
	];
	for (const source of sources) log.push(`inherited ${inherited(source) === source}`);

	function loop(count) {
		let identical = 0;
		let last;
		for (let i = 0; i < count; i++) {
			last = [i, i + 1].values();
			if (direct(last) === last && inherited(last) === last) identical++;
		}
		return `loop ${identical} ${[...direct(last)].join(",")}`;
	}
	log.push(loop(2000));

	// A shadowing own method or a replaced prototype method is called instead.
	const shadowed = [3].values();
	shadowed[Symbol.iterator] = () => "own";
	log.push(`own ${inherited(shadowed)}`);
	const arrayIteratorPrototype = Object.getPrototypeOf([].values());
	Object.defineProperty(arrayIteratorPrototype, Symbol.iterator, {
		configurable: true,
		value() {
			return "replaced";
		},
	});
	log.push(`replaced ${inherited([4].values())} ${direct(7)}`);
	delete arrayIteratorPrototype[Symbol.iterator];
	log.push(
		`restored ${inherited(shadowed) === "own"} ${inherited(sources[0]) === sources[0]}`,
	);
}
main();
console.log(log.join("\n"));
