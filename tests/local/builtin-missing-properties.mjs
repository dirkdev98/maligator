// A site reading names that objects own but strings, numbers and arrays lack, before
// and after scripts add those names to the builtin prototypes.
function kinds(values) {
	const seen = [];
	for (const value of values) seen.push(value.type, value.kind);
	return seen.join(",");
}
const plain = [{ type: "group", kind: 1 }, "text", ["part"], 7, true, { type: "line" }];
const log = [];
for (let round = 0; round < 3; round++) log.push(kinds(plain));

const ownType = ["own"];
ownType.type = "array-own";
const reparented = ["reparented"];
Object.setPrototypeOf(reparented, { type: "custom-proto" });
log.push(kinds([ownType, reparented, "text"]));

String.prototype.type = "string-proto";
log.push(kinds(plain));
Array.prototype.kind = "array-proto";
log.push(kinds(plain));
Object.prototype.type = "object-proto";
log.push(kinds(plain), kinds([1.5, false, []]));
delete String.prototype.type;
log.push(kinds(plain));

function readReturn(iterator) {
	return iterator.return;
}
const iterator = [1].values();
const iteratorPrototype = Object.getPrototypeOf(iterator);
log.push(readReturn(iterator), readReturn([2].values()));
iterator.return = "own";
log.push(readReturn(iterator));
iteratorPrototype.return = "inherited";
log.push(readReturn([3].values()), readReturn(iterator));
delete iteratorPrototype.return;
Object.setPrototypeOf(iterator, { return: "custom" });
delete iterator.return;
log.push(readReturn(iterator), readReturn([4].values()));

const realm = new ShadowRealm();
const readForeignReturn = realm.evaluate(
	'Object.getPrototypeOf([].values()).return = "foreign"; () => [].values().return',
);
log.push(readReturn([].values()), readForeignReturn());

const indexed = "abc";
log.push(indexed.length, indexed[1], [1, 2].length);

// Strings and arrays have a length of their own; other primitives ask their prototypes.
const lengths = (values) => values.map((value) => value.length).join(",");
const primitives = [7, 1.5, true, 3n, Symbol("s"), "text", [1, 2, 3]];
log.push(lengths(primitives), lengths(primitives));
Number.prototype.length = "number-proto";
log.push(lengths(primitives));
Object.prototype.length = "object-proto";
delete Number.prototype.length;
log.push(lengths(primitives));
delete Object.prototype.length;
log.push(lengths(primitives));

const ancestor = Object.create(Object.create(Object.create({})));
const records = [{ a: 1 }, { b: 2 }, { c: 3 }, { d: 4 }];
for (const record of records) Object.setPrototypeOf(record, ancestor);
for (let round = 0; round < 4; round++) {
	if (round === 2) {
		Object.setPrototypeOf(records[0], {
			get label() {
				return this.a;
			},
		});
	}
	if (round === 3) ancestor.label = "shared";
	for (const record of records) log.push(record.label);
}
// Typed arrays own only their elements, so a name they lack is the chain's answer until
// a prototype on it gains the name. Canonical numeric names stay element reads.
function readTag(value) {
	return value.tag;
}
function readNamed(value, name) {
	return value[name];
}
const views = [new Uint8Array(2), Buffer.alloc(2), new Float64Array(1)];
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const viewTags = () =>
	views.map((view) => `${readTag(view)}/${readNamed(view, "tag")}`).join(",");
log.push(viewTags(), viewTags());
Uint8Array.prototype.tag = "uint8";
log.push(viewTags());
Buffer.prototype.tag = "buffer";
log.push(viewTags());
delete Uint8Array.prototype.tag;
typedArrayPrototype.tag = "typed";
log.push(viewTags());
delete Buffer.prototype.tag;
const ownTag = new Float64Array(1);
ownTag.tag = "own";
log.push(viewTags(), readTag(ownTag));
delete typedArrayPrototype.tag;
log.push(viewTags());

const numericNames = [
	"-0",
	"1.5",
	"NaN",
	"Infinity",
	"-Infinity",
	"1e+21",
	"Infinityx",
	"Nope",
];
const plainNames = ["+1", "01", ".5", " 1", ""];
const readAll = () =>
	[...numericNames, ...plainNames]
		.map((name) => `${name}=${readNamed(views[0], name)}`)
		.join(",");
log.push(readAll(), readAll());
for (const name of [...numericNames, ...plainNames])
	Uint8Array.prototype[name] = `proto${name}`;
log.push(readAll());
for (const name of [...numericNames, ...plainNames]) delete Uint8Array.prototype[name];
log.push(readAll());

// A collection, a date and a promise own no name by themselves, and a regular expression
// only the one that programs set.
const readHint = (value) => value.hint;
const readLast = (value) => String(value.lastIndex);
const unset = /b/g;
unset.lastIndex = undefined;
const keepers = [new Map(), new Set(), new Date(0), /a/g, Promise.resolve(1), unset];
const hints = () => keepers.map((value) => String(readHint(value))).join(",");
log.push(hints(), hints());
log.push(keepers.map(readLast).join(","), keepers.map(readLast).join(","));
log.push([/c/g, new Map(), /d/y].map(readLast).join(","));
Map.prototype.hint = "map";
RegExp.prototype.hint = "regexp";
log.push(hints());
keepers[3].hint = "own";
keepers[2].hint = "own";
delete Map.prototype.hint;
log.push(hints());
delete RegExp.prototype.hint;
log.push(hints());
class Hinted extends Date {
	get hint() {
		return "subclass";
	}
}
keepers.push(
	new Hinted(0),
	new Date(1),
	Object.setPrototypeOf(new Set(), { hint: "other" }),
);
log.push(hints(), hints());
Object.prototype.hint = "everywhere";
log.push(hints());
delete Object.prototype.hint;
log.push(hints());

// Words that the program puts together while it runs, which mostly name nothing. A proxy
// further up still hears of each one, and a word that becomes a name is found from then on.
const word = (index) => ["word", index * 7].join("-");
let asked = 0;
const wordHolders = [
	{ plain: 1 },
	Object.assign(Object.create(null), { plain: 1 }),
	Object.create({ plain: 1 }),
	Object.create(
		new Proxy(
			{},
			{
				get(target, name, receiver) {
					asked++;
					return Reflect.get(target, name, receiver);
				},
			},
		),
	),
	Object.create(["element"]),
	Object.create(new Map()),
	(function () {
		return arguments;
	})(1),
];
function readWords(from) {
	const found = wordHolders.map((holder) =>
		[0, 1, 2, 3].map((step) => holder[word(from + step)] ?? "-").join(""),
	);
	log.push(`${found.join(" ")} asked ${asked}`);
}
readWords(0);
wordHolders.forEach((holder, at) => {
	holder[word(10 + (at % 4))] = at;
});
readWords(10);
Object.prototype[word(21)] = "everywhere";
readWords(20);
delete Object.prototype[word(21)];
Object.getPrototypeOf(wordHolders[2])[word(32)] = "inherited";
readWords(20);
readWords(30);
Object.defineProperty(wordHolders[0], word(43), {
	get() {
		return `plain ${this.plain}`;
	},
});
readWords(40);

// Objects with internal state take a name of the program from one site, whatever an
// instance or a class between it and the built-in did with that name before.
class Job extends Request {
	set context(value) {
		this.heard = value;
	}
}
const stateful = [
	new Request("http://one.test/"),
	new Response("text"),
	new Headers(),
	new URL("http://two.test/"),
	new URLSearchParams("a=1"),
	new FormData(),
	new Blob([]),
	new EventTarget(),
	new AbortController().signal,
	new ReadableStream(),
	new Map(),
	new WeakMap(),
	new WeakSet(),
	new WeakRef(plain),
	new Date(0),
	[1].values(),
	new Map().entries(),
	new Intl.NumberFormat("en"),
	new Job("http://three.test/"),
	{},
];
function mark(value, context) {
	value.context = context;
}
function readContext(value) {
	return value.context;
}
function markAll(round) {
	const seen = stateful.map((value) => {
		let outcome = "";
		try {
			mark(value, round);
		} catch (error) {
			outcome = error.name;
		}
		const own = ["context", "heard", "stored"].filter((name) =>
			Object.hasOwn(value, name),
		);
		return `${outcome}${readContext(value)}:${own}`;
	});
	log.push(seen.join(" "));
}
markAll(1);
markAll(2);
for (const value of stateful) delete value.context;
Object.freeze(stateful[0]);
Object.preventExtensions(stateful[3]);
Object.defineProperty(stateful[1], "context", { value: "fixed", configurable: true });
Object.defineProperty(stateful[2], "context", {
	get() {
		return `read ${this.stored}`;
	},
	set(value) {
		this.stored = value;
	},
	configurable: true,
});
markAll(3);
markAll(4);
stateful[0] = new Request("http://four.test/");
Object.setPrototypeOf(stateful[0], Job.prototype);
Object.setPrototypeOf(stateful[18], Request.prototype);
Request.prototype.context = "inherited";
for (const value of stateful) Reflect.deleteProperty(value, "context");
log.push(stateful.map(readContext).join(" "));
markAll(5);
delete Request.prototype.context;
markAll(6);
console.log(log.join("\n"));
