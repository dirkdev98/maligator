const results = [];
function record(label, value) {
	results.push(`${label}=${value}`);
}

const OPERATORS = ["lt", "lte", "gt", "gte", "eq", "ne", "in", "contains"];
function knownOperators(value) {
	const found = [];
	for (const op of OPERATORS) if (op in value) found.push(op);
	return found.join("|");
}
const condition = JSON.parse('{"gte":500}');
class Condition {
	static gte = 500;
}
const repeatedCalls = 2000;
let repeated = "";
let repeatedOnClass = "";
const kind = Symbol.for("kind");
const chainEnds = [Function.prototype, Object.prototype];
for (let i = 0; i < repeatedCalls; i++) {
	repeated = knownOperators(condition);
	repeatedOnClass = knownOperators(Condition);
	for (const end of chainEnds) if (kind in end) repeated += "|kind";
}
record("repeated", repeated);
record("repeatedOnClass", repeatedOnClass);
record("repeatedMisses", repeatedCalls * (2 * (OPERATORS.length - 1) + chainEnds.length));

function has(object, key) {
	return key in object;
}
function warm(object, key) {
	let last = false;
	for (let i = 0; i < 64; i++) last = has(object, key);
	return last;
}

const plain = { a: 1 };
record("ownPresent", warm(plain, "a"));
record("inherited", warm(plain, "toString"));
record("missingBefore", warm(plain, "addedLater"));
Object.prototype.addedLater = 1;
record("missingAfterPrototypeAdd", warm(plain, "addedLater"));
delete Object.prototype.addedLater;
record("missingAfterPrototypeDelete", warm(plain, "addedLater"));

class Base {
	method() {}
}
class Derived extends Base {}
const instance = new Derived();
record("classMethod", warm(instance, "method"));
record("classMissing", warm(instance, "extra"));
Base.prototype.extra = 2;
record("classAfterBaseAdd", warm(instance, "extra"));
delete Base.prototype.method;
record("classAfterBaseDelete", warm(instance, "method"));

class Labelled {
	static [kind] = "labelled";
}
class Unlabelled {}
function holdersOfKind() {
	return [class extends Labelled {}, Unlabelled, Array, [], "text"].map((value) => {
		let holders = "";
		// Few rounds, since the test counts the answers from the cache that the loop above gets.
		for (let round = 0; round < 3; round++) {
			holders = "";
			for (let link = Object(value); link !== null; link = Object.getPrototypeOf(link))
				holders += has(link, kind) ? "y" : "n";
		}
		return holders;
	});
}
record("kindBefore", holdersOfKind());
for (const holder of [Object.prototype, Function.prototype, Array.prototype, Array]) {
	holder[kind] = "added";
	record("kindAdded", holdersOfKind());
	delete holder[kind];
	record("kindDeleted", holdersOfKind());
}
Object.setPrototypeOf(Function.prototype, Labelled.prototype);
Object.setPrototypeOf(Labelled.prototype, { [kind]: "above" });
record("kindAboveFunctions", warm(Function.prototype, kind));
Object.setPrototypeOf(Labelled.prototype, null);
record("kindGoneAboveFunctions", warm(Function.prototype, kind));
Object.setPrototypeOf(Function.prototype, Object.prototype);

class Column {
	static shared = 1;
}
class TextColumn extends Column {
	static own = 1;
}
const columnNames = ["own", "shared", "toString", "extra", "prototype", "name"];
const describeColumn = () => columnNames.map((name) => warm(TextColumn, name)).join();
record("classKeys", describeColumn());
Column.extra = 1;
record("classKeysAfterParentAdd", describeColumn());
delete Column.shared;
record("classKeysAfterParentDelete", describeColumn());
delete TextColumn.own;
delete TextColumn.name;
record("classKeysAfterOwnDelete", describeColumn());
Object.setPrototypeOf(TextColumn, null);
record("classKeysAfterReparent", describeColumn());

function legacy() {}
const functionNames = ["prototype", "caller", "arguments", "length", "name", "late"];
for (const [label, target] of Object.entries({
	sloppyFunction: legacy,
	arrow: () => {},
	bound: legacy.bind(null),
	native: Math.max,
	constructor: Map,
	functionPrototype: Function.prototype,
	objectPrototype: Object.prototype,
})) {
	const describe = () => functionNames.map((name) => warm(target, name)).join();
	record(`${label}Keys`, describe());
	Object.prototype.late = 1;
	record(`${label}KeysAfterAdd`, describe());
	delete Object.prototype.late;
	record(`${label}KeysAfterDelete`, describe());
}
Function.prototype.late = 1;
record("functionPrototypeOwnKey", warm(Function.prototype, "late"));
delete Function.prototype.late;
record("functionPrototypeWithoutKey", warm(Function.prototype, "late"));

const reparented = { own: 1 };
record("beforeReparent", warm(reparented, "special"));
Object.setPrototypeOf(reparented, { special: true });
record("afterReparent", warm(reparented, "special"));
Object.setPrototypeOf(Object.getPrototypeOf(reparented), null);
record("afterGrandparentCut", warm(reparented, "toString"));

const sameShapeA = { x: 1 };
const sameShapeB = Object.create({ x: 0, y: 0 });
sameShapeB.x = 1;
record("sameShapeOtherPrototype", `${warm(sameShapeA, "y")},${warm(sameShapeB, "y")}`);

const nullPrototype = Object.create(null);
nullPrototype.k = 1;
record("nullPrototype", `${warm(nullPrototype, "k")},${warm(nullPrototype, "toString")}`);

let trapCalls = 0;
const proxied = Object.create(
	new Proxy(
		{},
		{
			has(target, key) {
				trapCalls++;
				return key === "virtual";
			},
		},
	),
);
record(
	"proxyChain",
	`${warm(proxied, "virtual")},${warm(proxied, "other")},${trapCalls}`,
);

let getterCalls = 0;
const withGetter = {
	get lazy() {
		getterCalls++;
		return 1;
	},
};
record("getterNotRun", `${warm(withGetter, "lazy")},${getterCalls}`);

const prefix = "gt";
const fresh = `${prefix}e`;
record("nonAtomKey", `${warm(condition, fresh)},${warm(condition, prefix)}`);
record(
	"indexKey",
	`${warm({ 0: "zero" }, "0")},${warm([1, 2], "1")},${warm([1, 2], "2")}`,
);
const defaultArray = new Array(1_024);
record("arrayHoleBeforePrototypeDefine", warm(defaultArray, 511));
Object.defineProperty(Array.prototype, "511", { value: 3, configurable: true });
record("arrayHoleAfterPrototypeDefine", warm(defaultArray, 511));
delete Array.prototype[511];
record("arrayHoleAfterPrototypeDelete", warm(defaultArray, 511));
const symbol = Symbol("tag");
record("symbolKey", `${warm({ [symbol]: 1 }, symbol)},${warm({}, symbol)}`);

const deleted = { a: 1, b: 2 };
warm(deleted, "b");
delete deleted.b;
record("afterOwnDelete", warm(deleted, "b"));

let threw = "";
try {
	has(1, "a");
} catch (error) {
	threw = error instanceof TypeError;
}
record("primitiveThrows", threw);

try {
	record("numericOperands", typeof (0 in 1));
} catch (error) {
	record("numericOperands", error.name);
}

console.log(results.join("\n"));
