// Makes many instances of a class after the first few, in the way that the variable names.

class Item {
	constructor(at) {
		this.at = at;
		this.start = 1;
		this.end = 2;
	}
}
class Derived extends Item {}
/** Gives its instances their fields only after it made them, as a parser does with its result. */
function Result() {}
Result.prototype = { constructor: Result };
function Unnamed() {}
Unnamed.prototype = Object.create(null);

const scenario = process.env.LATER_INSTANCES ?? "alike";
const target = scenario === "of a derived class" ? Derived : Item;
const filled = (result, at) => {
	result.first = at;
	result.second = at;
	result.third = at;
	return result;
};
const create =
	scenario === "of a constructor"
		? (at) => filled(new Result(), at)
		: scenario === "of a constructor that its prototype doesn't name"
			? (at) => filled(new Unnamed(), at)
			: scenario === "alike" || scenario === "one of them large"
				? (at) => new Item(at)
				: (at) => Reflect.construct(Item, [at], target);

const first = Array.from({ length: 8 }, (_, at) => create(at));
for (let at = 0; at < 4; at++) first[at].later = at;
const fields = scenario === "one of them large" ? 9 : 1;
for (let field = 0; field < fields; field++) first[5]["later" + field] = field;

const kept = Array.from({ length: 20_000 }, (_, at) => create(at));
console.log(kept.length + Object.keys(first[5]).length);
