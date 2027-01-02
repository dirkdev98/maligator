const wide = "Σ😀";
const long = "0123456789".repeat(26);
let rope = "r";
for (let index = 0; index < 20; index++) rope += String(index);
const observed = [];
const converted = [];
const object = {
	toString() {
		converted.push(observed.length);
		return "object";
	},
};
const holes = ["a", "b", "c"];
delete holes[1];
const lists = {
	empty: [],
	sole: ["sole"],
	soleAmongEmpty: ["", null, "sole", undefined],
	strings: ["a", "seventeen units!!", "", "sixteen units 16"],
	compact: Array.from({ length: 15 }, (_, index) => (index % 2 ? "é" : "a").repeat(16)),
	numbers: [0, -1, 2147483647, -2147483648, 10, 100],
	mixed: ["beta", 2, true, false, null, undefined, "x"],
	doubles: [1.5, -0, NaN, 1e21],
	flattened: [rope, long.slice(3, 9), long.slice(0, 200)],
	wide: ["a", wide, 7, true],
	holes,
	nested: [1, [2, ["x", 3]], object],
};
// Around the longest text that fits in one cell.
for (const length of [238, 239, 240, 241, 242])
	lists[length] = ["x", long.slice(0, length - 2), 5];
for (const separator of [undefined, "", ",", " - ", "é", "Σ", long.slice(0, 20), 5, null])
	for (const [name, list] of Object.entries(lists))
		observed.push([name, list.join(separator)]);
const circular = [1, "x"];
circular.push(circular);
observed.push(circular.join("/"));
for (const list of [
	["a", Symbol("x")],
	[
		1,
		{
			toString() {
				throw new RangeError("stop");
			},
		},
	],
])
	try {
		list.join();
	} catch (error) {
		observed.push(error.name);
	}
for (const list of Object.values(lists)) observed.push(list.join());
// A text inside a join of the same Array is empty, and one of another Array isn't.
const reentered = ["a", "b"];
const other = ["c", 4];
reentered.push({
	toString() {
		reentered.length = 2;
		return `<${reentered.join()}${reentered.join("-")}${other.join("-")}>`;
	},
});
observed.push(reentered.join(), reentered.join());
observed.push(Array.prototype.join.call({ length: 3, 0: "p", 2: 4 }, "+"));
console.log(JSON.stringify([observed, converted]));
