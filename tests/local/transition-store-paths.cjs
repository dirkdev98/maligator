// Stores that add a property to an ordinary receiver, through sites that have seen many
// receivers of one shape. Every receiver that is not a fresh, extensible, young object
// with room for the field must still get the full [[Set]]. A call inlined at a new site
// gets caches of its own, so each case stores into the receiver it checks from the loop
// that stored into the fresh ones.

function Point(x, y) {
	this.x = x;
	this.y = y;
}

function addZ(object, value) {
	object.z = value;
}

function addZStrict(object, value) {
	"use strict";
	object.z = value;
}

function readZ(object) {
	return object.z;
}

function storeAfterFresh(make, store, receiver) {
	const receivers = [];
	for (let i = 0; i < 64; i++) receivers.push(make(i));
	receivers.push(receiver);
	for (let i = 0; i < receivers.length; i++) store(receivers[i], i);
}

let points = 0;
for (let i = 0; i < 1000; i++) {
	const point = new Point(i, -i);
	addZ(point, i * 2);
	points += point.x + point.y + point.z;
}
console.log("points", points, Object.keys(new Point(1, 2)).join());

class Particle {
	kind = "particle";
	charge;
	constructor(mass, charge) {
		this.mass = mass;
		this.charge = charge;
		this.spin = mass > 2 ? "up" : "down";
	}
}
let particles = "";
for (let i = 0; i < 5; i++) {
	const particle = new Particle(i, -i);
	particles += `${particle.kind}:${particle.mass}:${particle.charge}:${particle.spin} `;
}
console.log("particles", particles.trim());

function fillWide(object, base) {
	object.a = base;
	object.b = base + 1;
	object.c = base + 2;
	object.d = base + 3;
	object.e = base + 4;
	object.f = base + 5;
	object.g = base + 6;
	object.h = base + 7;
	object.i = base + 8;
	object.j = base + 9;
	object.k = base + 10;
	object.l = base + 11;
	object.m = base + 12;
	object.n = base + 13;
	object.o = { nested: base };
	object.p = `text${base}`;
	return object;
}
let wide = 0;
for (let i = 0; i < 200; i++) {
	const object = fillWide({}, i);
	wide += object.a + object.n + object.o.nested + object.p.length;
}
const lastWide = fillWide({}, 7);
console.log("wide", wide, Object.keys(lastWide).length, lastWide.p, lastWide.o.nested);

const closed = Object.preventExtensions(new Point(5, 6));
storeAfterFresh((i) => new Point(i, i), addZ, closed);
console.log("non-extensible", readZ(closed), Object.hasOwn(closed, "z"));
try {
	storeAfterFresh((i) => new Point(i, i), addZStrict, closed);
	console.log("non-extensible strict", "stored");
} catch (error) {
	console.log("non-extensible strict", error.constructor.name);
}

const parent = new Point(1, 2);
const child = Object.create(parent);
for (let i = 0; i < 8; i++) readZ(child);
storeAfterFresh((i) => new Point(i, 0), addZ, parent);
console.log("prototype receiver", readZ(child), Object.hasOwn(child, "z"));

function Base(x, y) {
	this.x = x;
	this.y = y;
}
Base.prototype.label = "base";
function readLabel(object) {
	return object.label;
}
function addLabel(object, value) {
	object.label = value;
}
const middle = new Base(1, 2);
const below = Object.create(middle);
for (let i = 0; i < 8; i++) readLabel(below);
storeAfterFresh((i) => new Base(i, 0), addLabel, middle);
console.log("shadowing prototype receiver", readLabel(below), readLabel(new Base(0, 0)));

function Account(owner) {
	this.owner = owner;
	this.balance = 0;
}
const deposits = [];
let account;
for (let i = 0; i <= 64; i++) {
	if (i === 64) {
		Object.defineProperty(Account.prototype, "balance", {
			get() {
				return deposits.length;
			},
			set(value) {
				deposits.push(value);
			},
			configurable: true,
		});
	}
	account = new Account(`owner${i}`);
}
console.log(
	"prototype setter",
	account.balance,
	Object.hasOwn(account, "balance"),
	deposits.join(),
);

function Ledger(owner) {
	"use strict";
	this.owner = owner;
	this.entries = [];
}
try {
	for (let i = 0; i <= 64; i++) {
		if (i === 64) {
			Object.defineProperty(Ledger.prototype, "entries", {
				value: "frozen",
				writable: false,
			});
		}
		new Ledger(`owner${i}`);
	}
	console.log("read-only prototype", "stored");
} catch (error) {
	console.log("read-only prototype", error.constructor.name);
}

function installFrom(target, from) {
	target.from = from;
}
function viaFrom(constructor) {
	return constructor.from([1, 2, 3]);
}
const typedConstructors = [Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array];
for (const constructor of typedConstructors) viaFrom(constructor);
for (const constructor of typedConstructors) {
	installFrom(constructor, (items) => `${constructor.name} ${items.length}`);
}
console.log("watched constructors", typedConstructors.map(viaFrom).join());

function Cell(id) {
	this.id = id;
}
function attach(cell, payload) {
	cell.payload = payload;
}
function churn(rounds) {
	let keep = null;
	for (let i = 0; i < rounds; i++) keep = { i, next: keep, text: `garbage${i}` };
	return keep === null ? 0 : keep.i;
}
const oldCells = [];
for (let i = 0; i < 300; i++) oldCells.push(new Cell(i));
churn(8192);
for (const cell of oldCells)
	attach(cell, { value: cell.id * 3, label: `cell${cell.id}` });
churn(8192);
let payloads = 0;
for (const cell of oldCells) payloads += cell.payload.value + cell.payload.label.length;
const youngCells = [];
for (let i = 0; i < 300; i++) {
	const cell = new Cell(i);
	attach(cell, { value: i, label: `young${i}` });
	youngCells.push(cell);
}
churn(8192);
for (const cell of youngCells) payloads += cell.payload.value + cell.payload.label.length;
console.log("payloads", payloads);
