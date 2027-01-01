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
console.log(log.join("\n"));
