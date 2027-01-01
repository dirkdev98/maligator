// Object literals whose objects get more names from other code than the literal shows.
const kept = [];
const names = Array.from({ length: 40 }, (_, index) => `later${index}`);
function grow(object, count) {
	for (let index = 0; index < count; index++) object[names[index]] = index;
	return object;
}
const describe = (object) =>
	`${Object.keys(object).length}:${Object.entries(object)
		.map(
			([key, value]) =>
				`${key}=${typeof value === "object" && value ? "{}" : String(value)}`,
		)
		.join()}:${"missing" in object}`;

const makers = {
	empty: "() => ({})",
	one: "(i) => ({ a: i })",
	two: "(i) => ({ a: i, b: i / 2 })",
	three: "(i) => ({ a: `s${i}`, b: [i], c: undefined })",
	seven: '(i) => ({ a: i, b: -0, c: null, d: i + 0.25, e: true, f: { i }, g: "g" })',
	order: "(i) => ({ z: 1, y: i, x: 3 })",
	thirteen:
		"(i) => ({ a: i, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8, i: 9, j: 10, k: 11, l: 12, m: 13 })",
};
// Each maker is one site per amount, since a site learns only from its first objects.
for (const extra of [1, 2, 5, 9, 11, 20, 38]) {
	const sites = Object.fromEntries(
		Object.entries(makers).map(([name, make]) => [
			name,
			new Function(`return ${make}`)(),
		]),
	);
	for (const [name, make] of Object.entries(sites)) {
		let last;
		for (let i = 0; i < 400; i++) {
			last = grow(make(i), extra);
			if (i % 97 === 0) kept.push(last);
		}
		console.log(extra, name, describe(last));
	}
}

// The compiler knows these sites.
function bare(i) {
	return grow({}, 6 + (i & 1));
}
function point(x, y) {
	const made = { x, y };
	grow(made, 7);
	return made;
}
function mixed(i) {
	const made = { value: i * 1.5, list: [i], text: `n${i}` };
	return grow(made, i < 6 ? 3 : 12);
}
function later(i) {
	return { first: i, second: i + 1 };
}
const early = [];
for (let i = 0; i < 20; i++) early.push(later(i));
// The first objects of `later` grow after others were made.
for (const object of early) grow(object, 8);
for (let round = 0; round < 3; round++) {
	for (let i = 0; i < 20_000; i++) {
		const all = [bare(i), point(i, i / 3), mixed(i), grow(later(i), 8)];
		if (i % 1_999 === 0) kept.push(...all);
	}
	console.log(
		round,
		[bare(7), point(1, 2.5), mixed(9), later(3)].map(describe).join("\n"),
	);
}
// Names that an object doesn't have yet must read as absent, whatever its cell held before.
for (let i = 0; i < 1_000; i++) {
	const object = later(i);
	if (
		object.later0 !== undefined ||
		"later5" in object ||
		Object.keys(object).length !== 2
	)
		throw new Error(`object ${i} begins with more than its literal`);
}
// Changes of the prototype, of attributes and of the order reach these objects like any other.
class Base {
	get later3() {
		return "inherited";
	}
}
const moved = Object.setPrototypeOf(later(1), Base.prototype);
console.log(moved.later3, Object.getPrototypeOf(later(1)) === Object.prototype);
const frozen = Object.freeze(later(2));
console.log(
	Object.isFrozen(frozen),
	Object.isExtensible(later(2)),
	Reflect.set(frozen, "first", 9),
);
const without = grow(later(5), 8);
delete without.second;
without.second = "back";
console.log(describe(without));
console.log(kept.map(describe).join("\n"));
