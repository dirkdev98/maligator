// Ordinary objects keep data properties keyed by well-known symbols in their shapes,
// whether a literal or a plain assignment defines them. Every operation that reads
// such a symbol must find it there, also after warm sites cached its absence. Sloppy
// mode, since @@unscopables only matters to `with`.
const results = [];

function same(actual, expected) {
	return (
		actual.length === expected.length &&
		actual.every((value, index) => value === expected[index])
	);
}

function check(name, ok) {
	results.push([name, ok]);
}

function throwsTypeError(callback) {
	try {
		callback();
	} catch (error) {
		return error instanceof TypeError;
	}
	return false;
}

function convert(hint) {
	return hint === "number" ? 7 : hint === "string" ? "seven" : 70;
}
function* oneTwo() {
	yield 1;
	yield 2;
}
async function* threeFour() {
	yield 3;
	yield 4;
}
function isEven(value) {
	return value % 2 === 0;
}
const protocol = {
	flags: "g",
	match: (input) => "match:" + input,
	matchAll: (input) => "matchAll:" + input,
	replace: (input, replacement) => "replace:" + input + replacement,
	search: (input) => input.length,
	split: (input, limit) => [input, limit],
};
function SpeciesArray(length) {
	this.created = length;
}

const literals = {
	primitive: { a: 1, [Symbol.toPrimitive]: convert },
	iterable: { a: 1, [Symbol.iterator]: oneTwo },
	asyncIterable: { a: 1, [Symbol.asyncIterator]: threeFour },
	even: { a: 1, [Symbol.hasInstance]: isEven },
	tagged: { a: 1, [Symbol.toStringTag]: "Tagged" },
	spreadable: { length: 2, 0: "x", 1: "y", [Symbol.isConcatSpreadable]: true },
	matcher: {
		flags: protocol.flags,
		[Symbol.match]: protocol.match,
		[Symbol.matchAll]: protocol.matchAll,
		[Symbol.replace]: protocol.replace,
		[Symbol.search]: protocol.search,
		[Symbol.split]: protocol.split,
	},
	scope: { shadow: "inner", [Symbol.unscopables]: { shadow: true } },
	species: { a: 1, [Symbol.species]: SpeciesArray },
};
const assigned = {
	primitive: { a: 1 },
	iterable: { a: 1 },
	asyncIterable: { a: 1 },
	even: { a: 1 },
	tagged: { a: 1 },
	spreadable: { length: 2, 0: "x", 1: "y" },
	matcher: { flags: protocol.flags },
	scope: { shadow: "inner" },
	species: { a: 1 },
};
assigned.primitive[Symbol.toPrimitive] = convert;
assigned.iterable[Symbol.iterator] = oneTwo;
assigned.asyncIterable[Symbol.asyncIterator] = threeFour;
assigned.even[Symbol.hasInstance] = isEven;
assigned.tagged[Symbol.toStringTag] = "Tagged";
assigned.spreadable[Symbol.isConcatSpreadable] = true;
assigned.matcher[Symbol.match] = protocol.match;
assigned.matcher[Symbol.matchAll] = protocol.matchAll;
assigned.matcher[Symbol.replace] = protocol.replace;
assigned.matcher[Symbol.search] = protocol.search;
assigned.matcher[Symbol.split] = protocol.split;
assigned.scope[Symbol.unscopables] = { shadow: true };
assigned.species[Symbol.species] = SpeciesArray;

var shadow = "outer";
function readShadow(scope) {
	with (scope) {
		return shadow;
	}
}

function speciesMap(constructor) {
	const array = [1, 2, 3];
	array.constructor = constructor;
	return array.map((value) => value * 2);
}

async function collectAsync(iterable) {
	const values = [];
	for await (const value of iterable) values.push(value);
	return values;
}

async function checkProtocols(kind, objects) {
	const { primitive, iterable, even, tagged, spreadable, matcher, scope, species } =
		objects;
	check(
		`${kind} @@toPrimitive drives numeric, string and default conversion`,
		+primitive === 7 &&
			`${primitive}` === "seven" &&
			primitive == 70 &&
			+Object.create(primitive) === 7,
	);
	const forOf = [];
	for (const value of iterable) forOf.push(value);
	check(
		`${kind} @@iterator drives for-of and spread`,
		same(forOf, [1, 2]) && same([...iterable], [1, 2]),
	);
	check(
		`${kind} @@asyncIterator drives for-await`,
		same(await collectAsync(objects.asyncIterable), [3, 4]),
	);
	check(
		`${kind} @@hasInstance drives instanceof`,
		4 instanceof even && !(3 instanceof even),
	);
	check(
		`${kind} @@toStringTag names Object.prototype.toString`,
		Object.prototype.toString.call(tagged) === "[object Tagged]",
	);
	check(
		`${kind} @@isConcatSpreadable spreads an array-like into concat`,
		same([0].concat(spreadable), [0, "x", "y"]),
	);
	const split = "abc".split(matcher, 2);
	check(
		`${kind} String methods dispatch to @@match, @@matchAll, @@replace, @@search and @@split`,
		"abc".match(matcher) === "match:abc" &&
			"abc".matchAll(matcher) === "matchAll:abc" &&
			"abc".replace(matcher, "!") === "replace:abc!" &&
			"abc".search(matcher) === 3 &&
			split[0] === "abc" &&
			split[1] === 2,
	);
	check(`${kind} @@unscopables hides a with binding`, readShadow(scope) === "outer");
	const mapped = speciesMap(species);
	check(
		`${kind} @@species picks the ArraySpeciesCreate constructor`,
		mapped instanceof SpeciesArray && mapped.created === 3 && mapped[2] === 6,
	);
}

// The first argument sets how many iterable literals the loop creates: the table
// counter test runs many, while the GC stress runs keep the default.
const LITERALS = Number(process.argv[2] ?? 64);
function range(limit) {
	return {
		[Symbol.iterator]() {
			let value = 0;
			return {
				next: () => (value < limit ? { value: value++, done: false } : { done: true }),
			};
		},
	};
}
let ranged = 0;
for (let round = 0; round < LITERALS; round++)
	for (const value of range(4)) ranged += value;
check("fresh iterable literals drive for-of", ranged === LITERALS * 6);

const marker = Symbol("marker");
const symbolFirstLiteral = { [Symbol.iterator]: oneTwo, a: 1, [marker]: 2, b: 3 };
const symbolFirstAssigned = {};
symbolFirstAssigned[Symbol.iterator] = oneTwo;
symbolFirstAssigned.a = 1;
symbolFirstAssigned[marker] = 2;
symbolFirstAssigned.b = 3;
for (const [kind, object] of [
	["literal", symbolFirstLiteral],
	["assigned", symbolFirstAssigned],
]) {
	check(
		`${kind} keys list strings before a leading well-known symbol`,
		same(Reflect.ownKeys(object), ["a", "b", Symbol.iterator, marker]) &&
			same(Object.getOwnPropertySymbols(object), [Symbol.iterator, marker]) &&
			same(Reflect.ownKeys({ ...object }), ["a", "b", Symbol.iterator, marker]) &&
			same([...object], [1, 2]),
	);
}

const prototype = { a: 1 };
const child = Object.create(prototype);
const target = Object.create({ b: 1 });
let warmTags = 0;
for (let round = 0; round < 64; round++) {
	if (`${child}` === "[object Object]") warmTags++;
	if (Object.prototype.toString.call(child) === "[object Object]") warmTags++;
	if (throwsTypeError(() => [...child])) warmTags++;
	if (throwsTypeError(() => 1 instanceof target)) warmTags++;
}
prototype[Symbol.toPrimitive] = () => "late";
prototype[Symbol.iterator] = oneTwo;
prototype[Symbol.toStringTag] = "Late";
Object.getPrototypeOf(target)[Symbol.hasInstance] = () => true;
check(
	"a well-known symbol added to a warm prototype reaches its heirs",
	warmTags === 64 * 4 &&
		`${child}` === "late" &&
		same([...child], [1, 2]) &&
		Object.prototype.toString.call(child) === "[object Late]" &&
		1 instanceof target,
);

const removable = {
	*[Symbol.iterator]() {
		yield 1;
	},
};
const beforeDelete = [...removable];
delete removable[Symbol.iterator];
const redefined = { a: 1, [Symbol.toPrimitive]: convert };
const beforeRedefine = +redefined;
Object.defineProperty(redefined, Symbol.toPrimitive, { get: () => () => 9 });
check(
	"deleting or redefining a shaped well-known symbol takes effect",
	same(beforeDelete, [1]) &&
		throwsTypeError(() => [...removable]) &&
		beforeRedefine === 7 &&
		+redefined === 9 &&
		`${redefined}` === "9",
);

function Plain() {}
const plain = new Plain();
class Static {
	static [Symbol.hasInstance](value) {
		return value === 1;
	}
}
let warmInstances = 0;
for (let round = 0; round < 64; round++) if (plain instanceof Plain) warmInstances++;
Plain[Symbol.hasInstance] = () => false;
const assignmentIgnored = plain instanceof Plain;
Object.defineProperty(Plain, Symbol.hasInstance, { value: () => false });
check(
	"functions honor a late own @@hasInstance",
	warmInstances === 64 &&
		assignmentIgnored &&
		!(plain instanceof Plain) &&
		1 instanceof Static &&
		!(2 instanceof Static),
);

checkProtocols("literal", literals)
	.then(() => checkProtocols("assigned", assigned))
	.then(() => {
		let passed = 0;
		for (const [name, ok] of results) {
			if (ok) passed++;
			else console.log("FAIL: " + name);
		}
		console.log("RESULT " + passed + "/" + results.length);
	});
