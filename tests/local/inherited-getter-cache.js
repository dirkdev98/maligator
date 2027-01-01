// Inherited getters read repeatedly from one site while the chain changes.

let calls = 0;

class Base {
	constructor(value) {
		this.value = value;
	}
	get doubled() {
		calls++;
		return this.value * 2;
	}
}

class Derived extends Base {
	get label() {
		calls++;
		if (this.value < 0) throw new RangeError(`negative ${this.value}`);
		return `v${this.value}`;
	}
}

function readDoubled(object) {
	return object.doubled;
}

function readKey(object, key) {
	return object[key];
}

const lines = [];
const items = [new Derived(1), new Derived(2), new Derived(3)];
let sum = 0;
for (let round = 0; round < 50; round++)
	for (const item of items) sum += readDoubled(item);
lines.push(`steady ${sum} calls ${calls}`);

Object.defineProperty(Base.prototype, "doubled", {
	get() {
		calls++;
		return this.value * 10;
	},
	configurable: true,
});
sum = 0;
for (const item of items) sum += readDoubled(item);
lines.push(`redefined ${sum} calls ${calls}`);

const shadowed = new Derived(4);
Object.defineProperty(shadowed, "doubled", { value: "own", configurable: true });
lines.push(`own ${readDoubled(shadowed)} ${readDoubled(new Derived(5))}`);

Object.defineProperty(Derived.prototype, "doubled", {
	value: "data on Derived",
	configurable: true,
});
lines.push(`intermediate ${readDoubled(new Derived(6))}`);
delete Derived.prototype.doubled;
lines.push(`restored ${readDoubled(new Derived(7))}`);

const other = {
	get doubled() {
		return "other prototype";
	},
};
const moved = new Derived(8);
lines.push(`before move ${readDoubled(moved)}`);
Object.setPrototypeOf(moved, other);
lines.push(`after move ${readDoubled(moved)}`);

const labels = [];
for (const value of [1, 2, -3, 4]) {
	try {
		labels.push(readKey(new Derived(value), "label"));
	} catch (error) {
		labels.push(`${error.name}:${error.message}`);
	}
}
lines.push(`labels ${labels.join(",")}`);
lines.push(
	`keys ${readKey(items[0], "doubled")} ${readKey(items[0], "value")} ${readKey(items[0], "label")}`,
);

const dictionaryPrototype = {};
for (let index = 0; index < 40; index++) dictionaryPrototype[`p${index}`] = index;
delete dictionaryPrototype.p3;
Object.defineProperty(dictionaryPrototype, "doubled", {
	get() {
		return "dictionary getter";
	},
	configurable: true,
});
const dictionaryChild = Object.create(dictionaryPrototype);
lines.push(`dictionary ${readDoubled(dictionaryChild)} ${readDoubled(dictionaryChild)}`);
Object.defineProperty(dictionaryPrototype, "doubled", { value: "dictionary data" });
lines.push(`dictionary redefined ${readDoubled(dictionaryChild)}`);

// One site alternating between a class and its subclass reaches the same inherited
// getter through two chains; a change on either chain reaches the site's next read.
class Account {
	constructor(value) {
		this.value = value;
	}
	get score() {
		return this.value + 1;
	}
}
class Premium extends Account {}
const accounts = [new Account(1), new Premium(2), new Account(3), new Premium(4)];
function scoreRound() {
	let scores = "";
	for (const account of accounts) scores += `${account.score},`;
	return scores;
}
const chainChanges = [
	["steady", () => {}],
	[
		"subclass override",
		() =>
			Object.defineProperty(Premium.prototype, "score", {
				get() {
					return this.value * 100;
				},
				configurable: true,
			}),
	],
	["subclass restored", () => delete Premium.prototype.score],
	[
		"base redefined",
		() =>
			Object.defineProperty(Account.prototype, "score", {
				get() {
					return -this.value;
				},
				configurable: true,
			}),
	],
];
for (const [name, change] of chainChanges) {
	change();
	let rounds = "";
	for (let round = 0; round < 20; round++) rounds = scoreRound();
	lines.push(`${name} ${rounds}`);
}

// One site reads a getter of a built-in class from its instances, while an instance, a class
// between them or the chain itself changes what the name means.
class Link extends URL {}
const links = [
	new URL("http://one.test/"),
	new URL("http://two.test/"),
	new Link("http://three.test/"),
];
const readHref = (value) => {
	try {
		return value.href;
	} catch (error) {
		return error.name;
	}
};
const linkChanges = [
	() => {},
	() => links.push(Object.create(URL.prototype)),
	() => Object.defineProperty(links[1], "href", { value: "own", configurable: true }),
	() => delete links[1].href,
	() => {
		Object.defineProperty(Link.prototype, "href", {
			get() {
				return `link ${this.host}`;
			},
			configurable: true,
		});
	},
	() => delete Link.prototype.href,
	() => Object.setPrototypeOf(links[0], null),
	() => Object.setPrototypeOf(links[0], URL.prototype),
];
for (const change of linkChanges) {
	change();
	for (let round = 0; round < 3; round++) lines.push(links.map(readHref).join(" "));
}

// One site reads an own field from most records and an inherited getter from one record
// whose field was deleted and whose prototype was replaced. Every read still calls the
// current getter once with that record as the receiver, also after its chain changes.
const records = [{ value: 1 }, { value: 2 }, { value: 3 }, { value: 4 }];
const getterRecord = records[3];
let recordGetterCalls = 0;
let wrongRecordReceivers = 0;
delete getterRecord.value;
Object.setPrototypeOf(getterRecord, {
	get value() {
		recordGetterCalls++;
		if (this !== getterRecord) wrongRecordReceivers++;
		return 7;
	},
});
function sumRecords() {
	let total = 0;
	for (let index = 0; index < records.length; index++) total += records[index].value;
	return total;
}
const alternatingRounds = 5000;
let alternating = 0;
if (process.env.MAL_PERF_CONTROL === "1") globalThis.__mal_reset_perf_stats();
for (let round = 0; round < alternatingRounds; round++) alternating += sumRecords();
lines.push(
	`alternating ${alternating} calls ${recordGetterCalls} wrong ${wrongRecordReceivers}`,
);
Object.defineProperty(Object.getPrototypeOf(getterRecord), "value", {
	get() {
		recordGetterCalls++;
		return 70;
	},
	configurable: true,
});
lines.push(
	`alternating redefined ${sumRecords()} ${sumRecords()} calls ${recordGetterCalls}`,
);
Object.defineProperty(getterRecord, "value", { value: 100, configurable: true });
lines.push(`alternating own ${sumRecords()} ${sumRecords()}`);
delete getterRecord.value;
lines.push(`alternating deleted ${sumRecords()} ${sumRecords()}`);
Object.setPrototypeOf(getterRecord, { value: 1000 });
lines.push(
	`alternating data prototype ${sumRecords()} ${sumRecords()} calls ${recordGetterCalls}`,
);

console.log(lines.join("\n"));
