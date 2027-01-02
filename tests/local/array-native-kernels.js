const results = [];

function check(name, condition) {
	results.push([name, condition]);
}

function throws(error, fn) {
	try {
		fn();
		return false;
	} catch (thrown) {
		return thrown instanceof error;
	}
}

// A call with few arguments passes them in registers and a longer one in a list.
function concatenate(receiver, ...items) {
	const concat = Array.prototype.concat;
	if (items.length === 0) return concat.call(receiver);
	if (items.length === 1) return concat.call(receiver, items[0]);
	if (items.length === 2) return concat.call(receiver, items[0], items[1]);
	return Reflect.apply(concat, receiver, items);
}

function checkConcat() {
	const shared = { label: "birch" };
	const receiverHoles = [, shared, ,];
	const argumentHoles = [, shared];
	const holes = concatenate(receiverHoles, argumentHoles);
	check(
		"concat preserves receiver and argument holes",
		holes.length === receiverHoles.length + argumentHoles.length &&
			!(0 in holes) &&
			!(2 in holes) &&
			!(3 in holes) &&
			holes[1] === shared &&
			holes[4] === shared,
	);
	const refilled = [1, 2];
	delete refilled[0];
	refilled[0] = shared;
	const refilledCopy = concatenate(refilled, [3]);
	check(
		"concat copies refilled dense holes as present values",
		Object.hasOwn(refilledCopy, 0) && refilledCopy[0] === shared,
	);
	const nonspread = [1, 2];
	nonspread[Symbol.isConcatSpreadable] = false;
	const nonspreadArgument = concatenate([0], nonspread);
	check(
		"concat appends an explicitly nonspreadable Array argument",
		nonspreadArgument.length === 2 && nonspreadArgument[1] === nonspread,
	);
	const nonspreadReceiver = concatenate(nonspread, [3]);
	check(
		"concat appends an explicitly nonspreadable Array receiver",
		nonspreadReceiver.length === 2 &&
			nonspreadReceiver[0] === nonspread &&
			nonspreadReceiver[1] === 3,
	);
	const spreadable = { 1: shared, length: 3, [Symbol.isConcatSpreadable]: true };
	const spreadableCopy = concatenate([0], spreadable);
	check(
		"concat spreads an opted-in array-like while preserving its holes",
		spreadableCopy.length === 4 &&
			!(1 in spreadableCopy) &&
			spreadableCopy[2] === shared &&
			!(3 in spreadableCopy),
	);
	const boxed = Array.prototype.concat.call("ab", [1]);
	check(
		"concat boxes a primitive receiver without spreading its characters",
		boxed.length === 2 &&
			typeof boxed[0] === "object" &&
			Object.getPrototypeOf(boxed[0]) === String.prototype &&
			boxed[0].valueOf() === "ab" &&
			boxed[1] === 1,
	);
	const symbol = Symbol("concat-element");
	const mixed = concatenate([shared], undefined, null, true, 9, "ab", symbol, 1n, shared);
	check(
		"concat appends primitives and ordinary objects without coercion",
		mixed.length === 9 &&
			mixed[0] === shared &&
			mixed[1] === undefined &&
			mixed[2] === null &&
			mixed[3] === true &&
			mixed[4] === 9 &&
			mixed[5] === "ab" &&
			mixed[6] === symbol &&
			mixed[7] === 1n &&
			mixed[8] === shared,
	);
	const dense = [shared, 2, 3, 4];
	const primitiveArguments = concatenate(
		dense,
		undefined,
		null,
		true,
		9,
		"ab",
		symbol,
		1n,
	);
	check(
		"concat appends primitive arguments to clean dense Arrays",
		primitiveArguments.length === dense.length + 7 &&
			primitiveArguments[0] === shared &&
			primitiveArguments[4] === undefined &&
			primitiveArguments[5] === null &&
			primitiveArguments[6] === true &&
			primitiveArguments[7] === 9 &&
			primitiveArguments[8] === "ab" &&
			primitiveArguments[9] === symbol &&
			primitiveArguments[10] === 1n,
	);
	const noArguments = concatenate(dense);
	check(
		"concat without arguments returns a fresh shallow copy",
		noArguments !== dense &&
			noArguments.length === dense.length &&
			noArguments[0] === shared,
	);
	const copied = concatenate([], dense);
	copied[1] = 8;
	check(
		"concat clones a sole dense source into a fresh Array",
		copied !== dense &&
			copied[0] === shared &&
			copied.length === dense.length &&
			dense[1] === 2 &&
			Object.getPrototypeOf(copied) === Array.prototype,
	);
	for (const segments of [4, 20]) {
		const sources = [];
		for (let index = 1; index < segments; index++) sources.push(dense);
		const result = concatenate(dense, ...sources);
		let complete = result.length === dense.length * segments;
		for (let index = 0; index < dense.length * segments; index++) {
			if (!Object.hasOwn(result, index) || result[index] !== dense[index % dense.length])
				complete = false;
		}
		check(`concat copies ${segments * dense.length} dense elements`, complete);
	}
	const pair = concatenate(dense, dense, 5);
	check(
		"concat copies two arguments in order",
		pair.length === 9 && pair[0] === shared && pair[4] === shared && pair[8] === 5,
	);
	const named = [shared];
	named.label = "cedar";
	named[Symbol("unrelated")] = true;
	check(
		"concat preserves default spreading for Arrays with unrelated own keys",
		concatenate(named, [2])[0] === shared && concatenate([0], named)[1] === shared,
	);
	const unreadConstructor = [shared];
	Object.defineProperty(unreadConstructor, "constructor", {
		get() {
			throw new Error("argument constructor must not be read");
		},
	});
	check(
		"concat selects species only from the receiver",
		concatenate([0], unreadConstructor)[1] === shared,
	);
	let speciesCalls = 0;
	class ConcatResult extends Array {}
	class ConcatSource extends Array {
		static get [Symbol.species]() {
			speciesCalls++;
			return ConcatResult;
		}
	}
	const speciesResult = concatenate(new ConcatSource(shared, 2), [3]);
	check(
		"concat constructs an Array subclass species once",
		speciesCalls === 1 &&
			speciesResult instanceof ConcatResult &&
			speciesResult.length === 3 &&
			speciesResult[0] === shared &&
			speciesResult[2] === 3,
	);
	const events = [];
	const speciesReceiver = [1];
	speciesReceiver.constructor = {
		get [Symbol.species]() {
			events.push("species");
			speciesReceiver[0] = 7;
			return Array;
		},
	};
	const effectfulArgument = [2];
	Object.defineProperty(effectfulArgument, Symbol.isConcatSpreadable, {
		get() {
			events.push("spread");
			speciesReceiver[0] = 9;
			return true;
		},
	});
	const ordered = concatenate(speciesReceiver, effectfulArgument);
	check(
		"concat selects species before copying and reads later spreadability afterward",
		ordered[0] === 7 &&
			ordered[1] === 2 &&
			speciesReceiver[0] === 9 &&
			events.join() === "species,spread",
	);
	Object.defineProperty(Array.prototype, Symbol.isConcatSpreadable, {
		configurable: true,
		writable: true,
		value: false,
	});
	let protectedReceiver;
	let protectedArgument;
	try {
		protectedReceiver = concatenate(dense, [5]);
		const optedIn = [0];
		optedIn[Symbol.isConcatSpreadable] = true;
		protectedArgument = concatenate(optedIn, dense);
	} finally {
		delete Array.prototype[Symbol.isConcatSpreadable];
	}
	check(
		"concat observes inherited nonspreadability on receiver and arguments",
		protectedReceiver.length === 2 &&
			protectedReceiver[0] === dense &&
			protectedReceiver[1][0] === 5 &&
			protectedArgument.length === 2 &&
			protectedArgument[0] === 0 &&
			protectedArgument[1] === dense,
	);
	const originalSpecies = Object.getOwnPropertyDescriptor(Array, Symbol.species);
	let patchedSpeciesResult;
	Object.defineProperty(Array, Symbol.species, {
		configurable: true,
		get() {
			return ConcatResult;
		},
	});
	try {
		patchedSpeciesResult = concatenate(dense, [5]);
	} finally {
		Object.defineProperty(Array, Symbol.species, originalSpecies);
	}
	check(
		"concat observes a replaced intrinsic species getter",
		patchedSpeciesResult instanceof ConcatResult && patchedSpeciesResult[0] === shared,
	);
	const originalConstructor = Object.getOwnPropertyDescriptor(
		Array.prototype,
		"constructor",
	);
	let patchedConstructorResult;
	Object.defineProperty(Array.prototype, "constructor", {
		configurable: true,
		value: { [Symbol.species]: ConcatResult },
	});
	try {
		patchedConstructorResult = concatenate(dense, [5]);
	} finally {
		Object.defineProperty(Array.prototype, "constructor", originalConstructor);
	}
	check(
		"concat observes a replaced prototype constructor",
		patchedConstructorResult instanceof ConcatResult &&
			patchedConstructorResult[0] === shared,
	);
}

async function main() {
	checkConcat();
	const holes = new Array(3);
	const constructed = Array(1, 2, 3);
	check(
		"Array constructor length and values",
		holes.length === 3 && !(0 in holes) && constructed.join() === "1,2,3",
	);
	check("Array.isArray", Array.isArray(constructed) && !Array.isArray({ length: 3 }));
	check("Array.of", Array.of(4, 5, 6).join() === "4,5,6");

	let iteratorGets = 0;
	const iterable = [7, 8, 9];
	Object.defineProperty(iterable, Symbol.iterator, {
		configurable: true,
		get() {
			iteratorGets++;
			return Array.prototype.values;
		},
	});
	check(
		"Array.from observes iterator Get",
		Array.from(iterable).join() === "7,8,9" && iteratorGets === 1,
	);
	let setIteratorGets = 0;
	const iterableSet = new Set([10, 20, 30]);
	Object.defineProperty(iterableSet, Symbol.iterator, {
		configurable: true,
		get() {
			setIteratorGets++;
			return Set.prototype.values;
		},
	});
	check(
		"Array.from observes Set iterator Get once",
		Array.from(iterableSet).join() === "10,20,30" && setIteratorGets === 1,
	);
	let capturedIteratorGets = 0;
	const capturedIteratorSource = new Set([11, 22]);
	Object.defineProperty(capturedIteratorSource, Symbol.iterator, {
		configurable: true,
		get() {
			capturedIteratorGets++;
			return Set.prototype.values;
		},
	});
	function ReplacingArrayFromConstructor() {
		Object.defineProperty(capturedIteratorSource, Symbol.iterator, {
			configurable: true,
			value: function* () {
				yield 99;
			},
		});
	}
	const capturedIteratorResult = Array.from.call(
		ReplacingArrayFromConstructor,
		capturedIteratorSource,
	);
	check(
		"Array.from uses iterator method captured before construction",
		capturedIteratorGets === 1 &&
			capturedIteratorResult.length === 2 &&
			capturedIteratorResult[0] === 11 &&
			capturedIteratorResult[1] === 22,
	);
	const orderedSet = new Set([1, 2, 3]);
	orderedSet.delete(2);
	orderedSet.add(2);
	const objectKey = { id: 4 };
	orderedSet.add(objectKey);
	const orderedCopy = Array.from(orderedSet);
	check(
		"Array.from drains Set values in insertion order",
		orderedCopy.length === 4 &&
			orderedCopy[0] === 1 &&
			orderedCopy[1] === 3 &&
			orderedCopy[2] === 2 &&
			orderedCopy[3] === objectKey,
	);
	let escapedSetIterator;
	const escapedIteratorSource = {
		[Symbol.iterator]() {
			escapedSetIterator = orderedSet.values();
			return escapedSetIterator;
		},
	};
	check(
		"Array.from exhausts an escaped exact Set iterator",
		Array.from(escapedIteratorSource).length === 4 && escapedSetIterator.next().done,
	);
	const mutatedSet = new Set([1, 2, 3]);
	const mutatedCopy = Array.from(mutatedSet, (value, index) => {
		if (index === 0) {
			mutatedSet.delete(2);
			mutatedSet.add(4);
		}
		return value;
	});
	check("Array.from mapper observes Set mutation", mutatedCopy.join() === "1,3,4");
	const fromHoles = Array.from([, 1]);
	check(
		"Array.from materializes iterator holes",
		0 in fromHoles && fromHoles[0] === undefined && fromHoles[1] === 1,
	);
	const badIterator = [1];
	badIterator[Symbol.iterator] = 1;
	check(
		"Array.from rejects non-callable iterator",
		throws(TypeError, () => Array.from(badIterator)),
	);
	let lengthGets = 0;
	const arrayLike = {
		0: 3,
		1: 4,
		get length() {
			lengthGets++;
			return 2;
		},
	};
	check(
		"Array.from array-like length getter",
		Array.from(arrayLike, (value) => value * 2).join() === "6,8" && lengthGets === 1,
	);
	const mapperReceiver = { offset: 5 };
	const mapperCalls = [];
	const mappedArrayLike = Array.from(
		{ 0: 10, 1: 20, length: 2 },
		function (value, index) {
			mapperCalls.push([this, value, index]);
			return value + index + this.offset;
		},
		mapperReceiver,
	);
	check(
		"Array.from mapper preserves receiver and arguments",
		mappedArrayLike.join() === "15,26" &&
			mapperCalls.length === 2 &&
			mapperCalls[0][0] === mapperReceiver &&
			mapperCalls[0][1] === 10 &&
			mapperCalls[0][2] === 0 &&
			mapperCalls[1][1] === 20 &&
			mapperCalls[1][2] === 1,
	);
	const asyncCopy = await Array.fromAsync([1, 2, 3], async (value) => value + 4);
	check("Array.fromAsync", asyncCopy.join() === "5,6,7");

	const source = [1, 2, 3, 4, 5];
	let forEachSum = 0;
	source.forEach((value) => (forEachSum += value));
	check("map", source.map((value) => value * 2).join() === "2,4,6,8,10");
	check("forEach", forEachSum === 15);
	check("filter", source.filter((value) => (value & 1) === 1).join() === "1,3,5");
	const mutableFilterSource = [1, , 3, 4];
	let filterVisits = 0;
	const mutableFiltered = mutableFilterSource.filter((value, index, receiver) => {
		filterVisits++;
		if (index === 0) delete receiver[3];
		return value !== 1;
	});
	check(
		"filter compacts selections while observing source mutation",
		filterVisits === 2 && mutableFiltered.join() === "3",
	);
	let exposedFilterResult;
	class FilterSource extends Array {
		static get [Symbol.species]() {
			return class extends Array {
				constructor(length) {
					super(length);
					exposedFilterResult = this;
				}
			};
		}
	}
	const speciesFiltered = new FilterSource(1, 2).filter((value, index) => {
		if (index === 0) exposedFilterResult.push(99);
		return true;
	});
	check(
		"filter custom species result remains observable during callbacks",
		speciesFiltered.join() === "1,2",
	);
	const filterFailure = {};
	let filterGetterCallbacks = 0;
	const throwingFilterSource = new Proxy([1, 2, 3], {
		get(target, key, receiver) {
			if (key === "1") throw filterFailure;
			return Reflect.get(target, key, receiver);
		},
	});
	let caughtFilterFailure;
	try {
		throwingFilterSource.filter(() => {
			filterGetterCallbacks++;
			return true;
		});
	} catch (error) {
		caughtFilterFailure = error;
	}
	check(
		"filter stops after an abrupt indexed Get",
		caughtFilterFailure === filterFailure && filterGetterCallbacks === 1,
	);
	check("reduce", source.reduce((sum, value) => sum + value, 0) === 15);
	check("reduceRight", source.reduceRight((sum, value) => sum * 10 + value, 0) === 54321);
	check("find", source.find((value) => value > 3) === 4);
	check("findIndex", source.findIndex((value) => value > 3) === 3);
	check("findLast", source.findLast((value) => value < 5) === 4);
	check("findLastIndex", source.findLastIndex((value) => value < 5) === 3);
	check(
		"some",
		source.some((value) => value === 4),
	);
	check(
		"every",
		source.every((value) => value < 6),
	);
	check("flat", [1, [2, [3]]].flat(2).join() === "1,2,3");
	const flatWithHoles = [1, [2, , 3], , [4, 5]].flat();
	check(
		"flat dense depth one compacts outer and nested holes",
		flatWithHoles.length === 5 &&
			flatWithHoles.join() === "1,2,3,4,5" &&
			Object.keys(flatWithHoles).length === 5,
	);
	const speciesNested = [6, 7, 8];
	const speciesFlatSource = [speciesNested, 9];
	speciesFlatSource.constructor = {
		get [Symbol.species]() {
			speciesNested[0] = 10;
			delete speciesNested[1];
			return Array;
		},
	};
	check(
		"flat revalidates dense children after species effects",
		speciesFlatSource.flat().join() === "10,8,9",
	);
	let flatProxyHas = 0;
	let flatProxyGet = 0;
	const flatProxyChild = new Proxy([11, , 12], {
		has(target, key) {
			flatProxyHas++;
			return Reflect.has(target, key);
		},
		get(target, key, receiver) {
			flatProxyGet++;
			return Reflect.get(target, key, receiver);
		},
	});
	check(
		"flat falls back for proxy array children",
		[flatProxyChild].flat().join() === "11,12" && flatProxyHas >= 3 && flatProxyGet >= 3,
	);
	check("flatMap", source.flatMap((value) => [value, -value]).length === 10);
	const flatMappedHoles = [1, 2].flatMap((value) =>
		value === 1 ? [value, , value + 10] : [, value],
	);
	check(
		"flatMap dense mapped arrays compact holes",
		flatMappedHoles.length === 3 &&
			flatMappedHoles.join() === "1,11,2" &&
			Object.keys(flatMappedHoles).length === 3,
	);
	let exposedFlatMapResult;
	const aliasFlatMapSource = [1, 2];
	aliasFlatMapSource.constructor = {
		[Symbol.species]: function () {
			exposedFlatMapResult = [];
			return exposedFlatMapResult;
		},
	};
	const aliasedFlatMap = aliasFlatMapSource.flatMap((value, index) =>
		index === 0 ? [value] : exposedFlatMapResult,
	);
	check(
		"flatMap snapshots an aliased mapped result extent",
		aliasedFlatMap === exposedFlatMapResult && aliasedFlatMap.join() === "1,1",
	);
	let flatMapProxyHas = 0;
	let flatMapProxyGet = 0;
	const flatMapProxyChild = new Proxy([3, , 4], {
		has(target, key) {
			flatMapProxyHas++;
			return Reflect.has(target, key);
		},
		get(target, key, receiver) {
			flatMapProxyGet++;
			return Reflect.get(target, key, receiver);
		},
	});
	check(
		"flatMap falls back for proxy mapped arrays",
		[0].flatMap(() => flatMapProxyChild).join() === "3,4" &&
			flatMapProxyHas >= 3 &&
			flatMapProxyGet >= 3,
	);

	check("indexOf", source.indexOf(3) === 2);
	check("lastIndexOf", [1, 2, 1].lastIndexOf(1) === 2);
	function reverseSearch(array, needle) {
		return array.lastIndexOf(needle);
	}
	function reverseSearchFrom(array, needle, offset) {
		return array.lastIndexOf(needle, offset);
	}
	const reverseValues = [1, , undefined, -0, "same", NaN, 1, "same"];
	check(
		"dynamic reverse searches distinguish omitted and undefined offsets",
		reverseSearch(reverseValues, 1) === 6 &&
			reverseSearchFrom(reverseValues, 1, undefined) === 0 &&
			reverseSearchFrom(reverseValues, 1, NaN) === 0 &&
			reverseSearchFrom(reverseValues, 1, 5.9) === 0 &&
			reverseSearchFrom(reverseValues, 1, -2) === 6 &&
			reverseSearchFrom(reverseValues, 1, -Infinity) === -1 &&
			reverseSearchFrom(reverseValues, 1, Infinity) === 6 &&
			reverseSearchFrom(reverseValues, 1, -100) === -1,
	);
	check(
		"dynamic reverse searches preserve strict equality and skip holes",
		reverseSearch(reverseValues, undefined) === 2 &&
			reverseSearchFrom(reverseValues, undefined, 1) === -1 &&
			reverseSearch(reverseValues, 0) === 3 &&
			reverseSearch(reverseValues, NaN) === -1 &&
			reverseSearch(reverseValues, "same") === 7,
	);
	const reverseOverride = [1, 2, 1];
	reverseOverride.lastIndexOf = () => 42;
	check(
		"reverse search observes an own method override",
		reverseSearch(reverseOverride, 1) === 42,
	);
	check("includes", [, 2].includes(undefined) && source.includes(4));
	const denseSearch = [NaN, 1, , 2, 1, NaN];
	check(
		"dense searches preserve holes, offsets, and equality modes",
		denseSearch.indexOf(NaN) === -1 &&
			denseSearch.indexOf(1, 2) === 4 &&
			denseSearch.lastIndexOf(1, -2) === 4 &&
			denseSearch.includes(NaN) &&
			denseSearch.includes(undefined),
	);
	let emptySearchCoercions = 0;
	const emptySearchFromIndex = {
		valueOf() {
			emptySearchCoercions++;
			throw new Error("empty search coerced fromIndex");
		},
	};
	check(
		"empty searches do not coerce fromIndex",
		[].includes(1, emptySearchFromIndex) === false &&
			[].indexOf(1, emptySearchFromIndex) === -1 &&
			[].lastIndexOf(1, emptySearchFromIndex) === -1 &&
			emptySearchCoercions === 0,
	);
	const mixedNumericSearch = [0, -0, 1.5, NaN, Infinity, 1n, "1", { value: 1 }];
	check(
		"dense numeric searches preserve Number identity and type boundaries",
		mixedNumericSearch.indexOf(-0) === 0 &&
			mixedNumericSearch.lastIndexOf(0) === 1 &&
			mixedNumericSearch.indexOf(1.5) === 2 &&
			mixedNumericSearch.indexOf(NaN) === -1 &&
			mixedNumericSearch.includes(NaN) &&
			mixedNumericSearch.includes(Infinity) &&
			mixedNumericSearch.indexOf(1) === -1 &&
			[1, 2, 1].lastIndexOf(1, undefined) === 0 &&
			[1, 2, 1].lastIndexOf(1, Infinity) === 2 &&
			[1, 2, 1].lastIndexOf(1, -Infinity) === -1,
	);
	for (const [search, expected] of [
		[(values, from) => values.includes(9, from), true],
		[(values, from) => values.indexOf(9, from), 0],
		[(values, from) => values.lastIndexOf(9, from), 0],
	]) {
		const values = [1, 2, 3];
		let coercions = 0;
		const fromIndex = {
			valueOf() {
				coercions++;
				values[0] = 9;
				return 0;
			},
		};
		check(
			"dense numeric searches observe fromIndex coercion before scanning",
			search(values, fromIndex) === expected && coercions === 1,
		);
	}

	const pushed = [1, 2, 3];
	check("push", pushed.push(4, 5) === 5 && pushed.join() === "1,2,3,4,5");
	check("pop", pushed.pop() === 5 && pushed.join() === "1,2,3,4");
	check("shift", pushed.shift() === 1 && pushed.join() === "2,3,4");
	check("unshift", pushed.unshift(8, 9) === 5 && pushed.join() === "8,9,2,3,4");

	const slicedHole = [, 1].slice();
	check(
		"slice preserves holes",
		slicedHole.length === 2 && !(0 in slicedHole) && slicedHole[1] === 1,
	);
	const short = ["a", "b", "c", "d"];
	check(
		"short slices clamp their bounds",
		[
			short.slice(),
			short.slice(1),
			short.slice(-2),
			short.slice(1, -1),
			short.slice(3, 1),
			short.slice(-9, 9),
			short.slice(4),
			short.slice(1.5, 3),
			short.slice(0, undefined),
		]
			.map((part) => part.join(""))
			.join() === "abcd,bcd,cd,bc,,abcd,,bc,abcd",
	);
	const shortCopy = short.slice();
	shortCopy.push("e");
	check(
		"short slices copy",
		shortCopy !== short && short.length === 4 && shortCopy.length === 5,
	);
	class Sub extends Array {}
	check("short slices keep species", Sub.from(short).slice(1) instanceof Sub);
	Array.prototype[1] = "proto";
	const inheritedSlice = [, , 3].slice(0, 2);
	delete Array.prototype[1];
	check(
		"short slices read inherited elements",
		inheritedSlice.length === 2 &&
			!(0 in inheritedSlice) &&
			inheritedSlice[1] === "proto",
	);
	const spreadHoles = [...[, 1, , 2]];
	check(
		"short spreads read holes as undefined",
		spreadHoles.length === 4 && 0 in spreadHoles && spreadHoles[0] === undefined,
	);
	const fourteen = Array.from({ length: 14 }, (_, index) => index);
	const fifteen = Array.from({ length: 15 }, (_, index) => index);
	check(
		"short spreads copy every element",
		[...fourteen].join() === fourteen.join() &&
			[...fifteen].join() === fifteen.join() &&
			[...[]].length === 0,
	);
	const ownIterator = [1, 2];
	ownIterator[Symbol.iterator] = function* () {
		yield "own";
	};
	check("short spreads honor an own iterator", [...ownIterator].join() === "own");
	Array.prototype[0] = "inherited";
	const spreadInherited = [...[, 2]];
	delete Array.prototype[0];
	check("short spreads read inherited elements", spreadInherited[0] === "inherited");
	check(
		"short spreads create plain Arrays",
		Object.getPrototypeOf([...Sub.from(short)]) === Array.prototype,
	);
	check("concat", [1, 2].concat([3, 4], 5).join() === "1,2,3,4,5");
	const concatenatedHole = [0].concat([, 2]);
	check(
		"concat preserves holes",
		concatenatedHole.length === 3 &&
			concatenatedHole[0] === 0 &&
			!(1 in concatenatedHole) &&
			concatenatedHole[2] === 2,
	);
	const shrinkingSlice = [1, 2, 3];
	shrinkingSlice.constructor = {
		get [Symbol.species]() {
			shrinkingSlice.length = 1;
			return Array;
		},
	};
	const shrunkSlice = shrinkingSlice.slice(0, 3);
	check(
		"slice revalidates after species side effects",
		shrunkSlice.length === 3 &&
			shrunkSlice[0] === 1 &&
			!(1 in shrunkSlice) &&
			!(2 in shrunkSlice),
	);
	let objectSpeciesLength = -1;
	const objectSpeciesSource = [4, , 6];
	objectSpeciesSource.constructor = {
		[Symbol.species]: function (length) {
			objectSpeciesLength = length;
			return {};
		},
	};
	const objectSpeciesSlice = objectSpeciesSource.slice();
	check(
		"slice sets the final length on object species results",
		objectSpeciesLength === 3 &&
			objectSpeciesSlice.length === 3 &&
			objectSpeciesSlice[0] === 4 &&
			!(1 in objectSpeciesSlice) &&
			objectSpeciesSlice[2] === 6,
	);
	let occupiedGetterCalls = 0;
	const occupiedSpeciesSource = [7, 8];
	occupiedSpeciesSource.constructor = {
		[Symbol.species]: function (length) {
			const result = new Array(length);
			Object.defineProperty(result, 0, {
				configurable: true,
				get() {
					occupiedGetterCalls++;
					return 99;
				},
			});
			return result;
		},
	};
	const occupiedSpeciesSlice = occupiedSpeciesSource.slice();
	const occupiedDescriptor = Object.getOwnPropertyDescriptor(occupiedSpeciesSlice, 0);
	check(
		"slice does not bulk-copy into occupied species results",
		occupiedGetterCalls === 0 &&
			occupiedSpeciesSlice[0] === 7 &&
			occupiedSpeciesSlice[1] === 8 &&
			occupiedDescriptor.value === 7 &&
			occupiedDescriptor.get === undefined,
	);
	check("join", [1, null, undefined, 4].join(":") === "1:::4");
	check(
		"join dense strings, nullish values, and holes",
		["alpha", "beta", null, "gamma", undefined, "delta"].join(":") ===
			"alpha:beta::gamma::delta" &&
			["a", , "b"].join() === "a,,b" &&
			["", "only", ""].join("") === "only",
	);
	check(
		"join preserves mixed primitive text with compact and wide output",
		["café", true, -2147483648, null, , "Ā", 2147483647, false, undefined].join("|") ===
			"café|true|-2147483648|||Ā|2147483647|false|" &&
			["", false, 42, true, ""].join("") === "false42true",
	);
	let numericJoinSeparatorCoercions = 0;
	const numericJoinSeparator = {
		toString() {
			numericJoinSeparatorCoercions++;
			return " | ";
		},
	};
	let numericJoinFallbackCoercions = 0;
	const numericJoinFallback = {
		toString() {
			numericJoinFallbackCoercions++;
			return "object";
		},
	};
	check(
		"join formats dense int32 values and preserves generic numeric fallbacks",
		[-2147483648, -1024, -1, 0, 1, 1024, 2147483647].join(numericJoinSeparator) ===
			"-2147483648 | -1024 | -1 | 0 | 1 | 1024 | 2147483647" &&
			numericJoinSeparatorCoercions === 1 &&
			[-0, 0, 0.5, NaN, Infinity, -Infinity].join(":") ===
				"0:0:0.5:NaN:Infinity:-Infinity" &&
			[1, numericJoinFallback, 3].join(":") === "1:object:3" &&
			numericJoinFallbackCoercions === 1,
	);
	let mixedJoinConversions = 0;
	const mixedJoinObject = {
		toString() {
			mixedJoinConversions++;
			return "observed";
		},
	};
	check(
		"mixed join keeps later object conversion observable",
		["prefix", 7, null, mixedJoinObject, "\u0100"].join(":") ===
			"prefix:7::observed:\u0100" && mixedJoinConversions === 1,
	);
	let deepRope = "rope";
	for (let index = 0; index < 128; index++) {
		deepRope += String.fromCharCode(65 + (index % 26));
	}
	const ropeJoined = ["prefix", deepRope, "\ud83d\ude00", "suffix"].join("|");
	check(
		"join copies rope leaves into the result",
		ropeJoined.length === deepRope.length + 17 &&
			ropeJoined.startsWith("prefix|ropeA") &&
			ropeJoined.endsWith("|\ud83d\ude00|suffix"),
	);
	const reversed = [1, , 3, 4];
	reversed.reverse();
	check(
		"reverse preserves holes",
		reversed.length === 4 && reversed[0] === 4 && !(2 in reversed) && reversed[3] === 1,
	);
	class StopWideReverse extends Error {}
	let wideReverseGets = 0;
	const wideReverse = {
		get 9007199254740990() {
			wideReverseGets++;
			throw new StopWideReverse();
		},
		length: 2 ** 53 + 2,
	};
	check(
		"reverse observes ToLength indices above uint32",
		throws(StopWideReverse, () => Array.prototype.reverse.call(wideReverse)) &&
			wideReverseGets === 1,
	);
	const filled = [1, , 3, 4];
	filled.fill(7, 1, 3);
	check("fill", filled.join() === "1,7,7,4");
	check("at", source.at(-2) === 4);

	const defaultSorted = [10, 2, undefined, 1, , 20];
	defaultSorted.sort();
	check(
		"sort default order and holes",
		defaultSorted[0] === 1 &&
			defaultSorted[1] === 10 &&
			defaultSorted[2] === 2 &&
			defaultSorted[3] === 20 &&
			defaultSorted[4] === undefined &&
			!(5 in defaultSorted),
	);
	const mixedPrimitiveSorted = [true, null, false, 10, 2, 1n];
	mixedPrimitiveSorted.sort();
	check(
		"sort reuses non-observable primitive string keys",
		mixedPrimitiveSorted.map((value) => String(value)).join(",") ===
			"1,10,2,false,null,true",
	);
	const primitiveStringSorted = ["pear", "apple", "orange", "banana", "plum", "grape"];
	primitiveStringSorted.sort();
	check(
		"sort compares primitive strings directly",
		primitiveStringSorted.join(",") === "apple,banana,grape,orange,pear,plum",
	);
	let compareCoercions = 0;
	const comparatorSorted = [3, 1, 2];
	comparatorSorted.sort((left, right) => ({
		valueOf() {
			compareCoercions++;
			return left - right;
		},
	}));
	check(
		"sort comparator ToNumber",
		comparatorSorted.join() === "1,2,3" && compareCoercions > 0,
	);
	let stringCoercions = 0;
	const objectSorted = [
		{
			toString() {
				stringCoercions++;
				return "b";
			},
		},
		{
			toString() {
				stringCoercions++;
				return "a";
			},
		},
	];
	objectSorted.sort();
	check(
		"sort default ToString",
		objectSorted[0].toString() === "a" && stringCoercions >= 3,
	);

	const spliced = [1, 2, 3, 4, 5];
	const removed = spliced.splice(1, 3, 8, 9);
	check("splice", removed.join() === "2,3,4" && spliced.join() === "1,8,9,5");
	const spliceHoleSource = [, 1, 2];
	const spliceHoleRemoved = spliceHoleSource.splice(0, 2);
	check(
		"splice preserves removed holes",
		spliceHoleRemoved.length === 2 &&
			!(0 in spliceHoleRemoved) &&
			spliceHoleRemoved[1] === 1 &&
			spliceHoleSource.join() === "2",
	);
	const zeroDeleteSource = [1, 2];
	const zeroDeleteRemoved = zeroDeleteSource.splice(1, 0);
	check(
		"splice zero deletion returns fresh empty array",
		zeroDeleteRemoved.length === 0 &&
			zeroDeleteRemoved !== zeroDeleteSource &&
			zeroDeleteSource.join() === "1,2",
	);
	const shrinkingSplice = [1, 2, 3];
	shrinkingSplice.constructor = {
		get [Symbol.species]() {
			shrinkingSplice.length = 1;
			return Array;
		},
	};
	const shrunkSpliceRemoved = shrinkingSplice.splice(0, 3);
	check(
		"splice revalidates after species side effects",
		shrunkSpliceRemoved.length === 3 &&
			shrunkSpliceRemoved[0] === 1 &&
			!(1 in shrunkSpliceRemoved) &&
			!(2 in shrunkSpliceRemoved) &&
			shrinkingSplice.length === 0,
	);
	let occupiedSpliceGetterCalls = 0;
	const occupiedSpliceSource = [7, 8];
	occupiedSpliceSource.constructor = {
		[Symbol.species]: function (length) {
			const result = new Array(length);
			Object.defineProperty(result, 0, {
				configurable: true,
				get() {
					occupiedSpliceGetterCalls++;
					return 99;
				},
			});
			return result;
		},
	};
	const occupiedSpliceRemoved = occupiedSpliceSource.splice(0, 1);
	check(
		"splice does not bulk-copy into occupied species results",
		occupiedSpliceGetterCalls === 0 &&
			occupiedSpliceRemoved[0] === 7 &&
			occupiedSpliceSource.join() === "8",
	);
	const lengthSetterSplice = [1, 2, 3];
	let removedLength = -1;
	lengthSetterSplice.constructor = {
		[Symbol.species]: function () {
			return {
				set length(value) {
					removedLength = value;
					lengthSetterSplice[2] = 99;
				},
			};
		},
	};
	const lengthSetterRemoved = lengthSetterSplice.splice(0, 1);
	check(
		"splice sets removed length before source mutation",
		removedLength === 1 &&
			lengthSetterRemoved[0] === 1 &&
			lengthSetterSplice.join() === "2,99",
	);
	const aliasSplice = [1, 2, 3];
	aliasSplice.constructor = {
		[Symbol.species]: function () {
			return aliasSplice;
		},
	};
	const aliasSpliceRemoved = aliasSplice.splice(1, 1);
	check(
		"splice preserves aliased species result behavior",
		aliasSpliceRemoved === aliasSplice &&
			aliasSplice.length === 2 &&
			aliasSplice[0] === 2 &&
			!(1 in aliasSplice),
	);
	const copiedWithin = [1, 2, 3, 4, 5];
	copiedWithin.copyWithin(1, 3);
	check("copyWithin", copiedWithin.join() === "1,4,5,4,5");
	check("with", source.with(2, 9).join() === "1,2,9,4,5");
	const withHole = [, 1].with(1, 2);
	check(
		"with materializes holes",
		0 in withHole && withHole[0] === undefined && withHole[1] === 2,
	);
	const copyHole = [, 1].toReversed();
	check(
		"toReversed densifies holes",
		copyHole.length === 2 &&
			copyHole[0] === 1 &&
			1 in copyHole &&
			copyHole[1] === undefined,
	);
	check("toSorted", [3, 1, 2].toSorted((a, b) => a - b).join() === "1,2,3");
	check("toSpliced", source.toSpliced(1, 2, 8, 9).join() === "1,8,9,4,5");
	const splicedHole = [, 1].toSpliced(1, 0, 2);
	check(
		"toSpliced materializes copied holes",
		0 in splicedHole && splicedHole[0] === undefined && splicedHole.join() === ",2,1",
	);
	check("toString", [1, 2, 3].toString() === "1,2,3");
	check("toLocaleString", [1, 2, 3].toLocaleString() === "1,2,3");

	check("keys", Array.from(source.keys()).join() === "0,1,2,3,4");
	check("values", Array.from(source.values()).join() === "1,2,3,4,5");
	check(
		"entries",
		Array.from(source.entries())
			.map((entry) => entry.join(":"))
			.join() === "0:1,1:2,2:3,3:4,4:5",
	);

	const nonExtensibleReverse = [, 1];
	Object.preventExtensions(nonExtensibleReverse);
	check(
		"reverse non-extensible hole throws",
		throws(TypeError, () => nonExtensibleReverse.reverse()),
	);
	const nonExtensibleFill = [, 1];
	Object.preventExtensions(nonExtensibleFill);
	check(
		"fill non-extensible hole throws",
		throws(TypeError, () => nonExtensibleFill.fill(3)),
	);
	const nonExtensibleShift = [, 1];
	Object.preventExtensions(nonExtensibleShift);
	check(
		"shift non-extensible hole throws",
		throws(TypeError, () => nonExtensibleShift.shift()),
	);

	Array.prototype[1] = 41;
	const inheritedHole = new Array(3);
	check(
		"prototype indexed value remains observable",
		inheritedHole.map((value) => value)[1] === 41 && inheritedHole.includes(41),
	);
	delete Array.prototype[1];

	const tinySparseShrink = [];
	for (const index of [4294967294, 4096, 2147483649, 2048, 8192]) {
		tinySparseShrink[index] = index;
	}
	Object.defineProperty(tinySparseShrink, "4096", { configurable: false });
	check(
		"tiny sparse shrink stops after deleting higher unsigned indices",
		!Reflect.defineProperty(tinySparseShrink, "length", { value: 0 }) &&
			tinySparseShrink.length === 4097 &&
			tinySparseShrink[2048] === 2048 &&
			tinySparseShrink[4096] === 4096 &&
			!(8192 in tinySparseShrink) &&
			!(2147483649 in tinySparseShrink) &&
			!(4294967294 in tinySparseShrink),
	);

	const sparseShrink = [];
	sparseShrink[1] = { value: 17 };
	sparseShrink.metadata = "keep";
	sparseShrink["4294967295"] = "not an array index";
	for (let i = 0; i < 257; i++) {
		const index = 4096 + ((i * 73) % 257) * 4099;
		sparseShrink[index] = { index };
	}
	sparseShrink.length = 42;
	let sparseRemoved = true;
	for (let i = 0; i < 257; i++) {
		if (4096 + i * 4099 in sparseShrink) sparseRemoved = false;
	}
	check(
		"sparse length shrink removes scrambled indices and keeps other properties",
		sparseRemoved &&
			sparseShrink.length === 42 &&
			sparseShrink[1].value === 17 &&
			sparseShrink.metadata === "keep" &&
			sparseShrink["4294967295"] === "not an array index" &&
			!(17 in sparseShrink),
	);

	const blockedShrink = [];
	let blockedGetterCalls = 0;
	for (const index of [2147483649, 2048, 4294967294, 4096, 7000, 8192]) {
		blockedShrink[index] = index;
	}
	for (let i = 0; i < 32; i++) {
		const index = 9000 + ((i * 13) % 32) * 301;
		blockedShrink[index] = index;
	}
	Object.defineProperty(blockedShrink, "4096", { configurable: false });
	Object.defineProperty(blockedShrink, "7000", {
		configurable: false,
		get() {
			blockedGetterCalls++;
			return 7000;
		},
	});
	const blockedResult = Reflect.defineProperty(blockedShrink, "length", {
		value: 0,
		writable: false,
	});
	let higherIndicesRemoved = true;
	for (let i = 0; i < 32; i++) {
		if (9000 + i * 301 in blockedShrink) higherIndicesRemoved = false;
	}
	check(
		"sparse shrink orders unsigned indices and stops at the highest fixed element",
		!blockedResult &&
			higherIndicesRemoved &&
			blockedShrink.length === 7001 &&
			blockedShrink[2048] === 2048 &&
			blockedShrink[4096] === 4096 &&
			7000 in blockedShrink &&
			!(8192 in blockedShrink) &&
			!(2147483649 in blockedShrink) &&
			!(4294967294 in blockedShrink) &&
			!Object.getOwnPropertyDescriptor(blockedShrink, "length").writable &&
			blockedGetterCalls === 0,
	);

	for (const [name, passed] of results) {
		if (!passed) console.log("FAIL: " + name);
	}
	console.log(
		"RESULT " + results.filter(([, passed]) => passed).length + "/" + results.length,
	);
}

main().catch((error) => {
	console.log("FAIL: " + error);
	console.log("RESULT 0/1");
});
