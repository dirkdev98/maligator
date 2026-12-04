"use strict";

const gc = globalThis.__mal_collect_garbage;
if (typeof gc !== "function") {
	throw new Error("object-rest-shaped requires MAL_HOST_GC=1");
}

let passed = 0;
function check(name, condition) {
	if (!condition) throw new Error("FAIL " + name);
	passed++;
}

function omitStatic(source) {
	const { omitted, ...rest } = source;
	return [omitted, rest];
}

const shapedSource = { omitted: 1, alpha: 2, beta: 3, gamma: 4 };
for (let i = 0; i < 32; i++) {
	const [omitted, rest] = omitStatic(shapedSource);
	check(
		"shaped copy " + i,
		omitted === 1 &&
			rest.alpha === 2 &&
			rest.beta === 3 &&
			rest.gamma === 4 &&
			!("omitted" in rest),
	);
}

const [, shapedRest] = omitStatic(shapedSource);
const alphaDescriptor = Object.getOwnPropertyDescriptor(shapedRest, "alpha");
check(
	"result contract",
	Object.getPrototypeOf(shapedRest) === Object.prototype &&
		Object.keys(shapedRest).join(",") === "alpha,beta,gamma" &&
		alphaDescriptor.value === 2 &&
		alphaDescriptor.writable === true &&
		alphaDescriptor.enumerable === true &&
		alphaDescriptor.configurable === true,
);

function omitComputed(source, key) {
	const { [key]: omitted, ...rest } = source;
	return [omitted, rest];
}

let coercions = 0;
const computedKey = {
	toString() {
		coercions++;
		gc();
		return ["omit", "ted"].join("");
	},
};
const [computedOmitted, computedRest] = omitComputed(shapedSource, computedKey);
check(
	"computed exclusion survives collection",
	coercions === 1 &&
		computedOmitted === 1 &&
		computedRest.alpha === 2 &&
		!("omitted" in computedRest),
);

const indexedSource = { 0: "drop", keep: "indexed" };
const { 0: indexedOmitted, ...indexedRest } = indexedSource;
check(
	"indexed fallback",
	indexedOmitted === "drop" && indexedRest.keep === "indexed" && !("0" in indexedRest),
);

const symbol = Symbol("copied");
const symbolSource = { omitted: 1, keep: 2, ["__proto__"]: 4, [symbol]: 3 };
const [, symbolRest] = omitStatic(symbolSource);
check(
	"rest copies the symbol",
	symbolRest.keep === 2 &&
		symbolRest[symbol] === 3 &&
		Object.getOwnPropertySymbols(symbolRest)[0] === symbol,
);

let hiddenReads = 0;
Object.defineProperty(symbolSource, "hidden", {
	configurable: true,
	get() {
		return ++hiddenReads;
	},
});
function copyWithPrefix(source) {
	return { prefix: 1, ...source };
}
for (const enumerable of [false, true, false]) {
	Object.defineProperty(symbolSource, "hidden", { enumerable });
	const before = hiddenReads;
	const [, rest] = omitComputed(symbolSource, symbol);
	const spread = copyWithPrefix(symbolSource);
	check(
		"copy rechecks overflow enumerability and respects symbol exclusions",
		hiddenReads === before + (enumerable ? 2 : 0) &&
			Object.hasOwn(rest, "hidden") === enumerable &&
			Object.hasOwn(spread, "hidden") === enumerable &&
			!Object.hasOwn(rest, symbol) &&
			spread[symbol] === 3,
	);
}

const [, proxyRest] = omitComputed(new Proxy(symbolSource, {}), "omitted");
for (const rest of [symbolRest, proxyRest]) {
	const descriptor = Object.getOwnPropertyDescriptor(rest, "__proto__");
	check(
		"object rest defines an own __proto__ data property",
		Object.getPrototypeOf(rest) === Object.prototype &&
			descriptor?.value === 4 &&
			descriptor.writable &&
			descriptor.enumerable &&
			descriptor.configurable &&
			Reflect.ownKeys(rest).map(String).join(",") === "keep,__proto__,Symbol(copied)",
	);
}

let getterCalls = 0;
const accessorSource = { omitted: 1, keep: 2 };
Object.defineProperty(accessorSource, "observed", {
	enumerable: true,
	get() {
		getterCalls++;
		gc();
		return 3;
	},
});
Object.defineProperty(accessorSource, "hidden", {
	enumerable: false,
	value: 4,
});
const [, accessorRest] = omitStatic(accessorSource);
check(
	"descriptor fallback",
	getterCalls === 1 &&
		accessorRest.keep === 2 &&
		accessorRest.observed === 3 &&
		!("hidden" in accessorRest),
);

function copyAcrossMutation(layout, spread) {
	const target = layout === "shaped" ? { omitted: 1 } : { omitted: 1, first: 0 };
	Object.defineProperty(target, "first", {
		enumerable: true,
		get() {
			delete target.removed;
			target.added = 4;
			Object.defineProperty(target, "wasHidden", { enumerable: true });
			gc();
			return 5;
		},
	});
	target.removed = 2;
	target.kept = 3;
	Object.defineProperty(target, "wasHidden", { configurable: true, value: 6 });
	const source = layout === "proxy" ? new Proxy(target, {}) : target;
	const copy = spread ? { ...source } : omitStatic(source)[1];
	const keys = spread ? "omitted,first,kept,wasHidden" : "first,kept,wasHidden";
	check(
		"copy snapshots keys and rechecks descriptors " + layout + " " + spread,
		Object.keys(copy).join(",") === keys &&
			copy.first === 5 &&
			copy.kept === 3 &&
			copy.wasHidden === 6,
	);
}
for (const layout of ["shaped", "dictionary", "proxy"]) {
	copyAcrossMutation(layout, false);
	copyAcrossMutation(layout, true);
}

const wideSource = { omitted: "drop" };
for (let i = 0; i < 40; i++) wideSource["field-" + i] = i;
const [, wideRest] = omitStatic(wideSource);
check(
	"wide fallback",
	Object.keys(wideRest).length === 40 &&
		wideRest["field-0"] === 0 &&
		wideRest["field-39"] === 39,
);

gc();
check(
	"results survive collection",
	shapedRest.gamma === 4 &&
		computedRest.beta === 3 &&
		indexedRest.keep === "indexed" &&
		symbolRest[symbol] === 3 &&
		accessorRest.observed === 3 &&
		wideRest["field-20"] === 20,
);

console.log("object-rest-shaped PASS " + passed + "/" + passed);
