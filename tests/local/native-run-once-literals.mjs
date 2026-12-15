let effects = "";
let evaluations = 0;
const input = {
	get first() {
		effects += "a";
		return ++evaluations;
	},
	get second() {
		effects += "b";
		return ++evaluations;
	},
	get broken() {
		effects += "x";
		throw new RangeError("broken");
	},
};

const left = { start: input.first, end: input.second };
const right = { start: input.first, end: input.second };
const table = [
	["alder", { start: input.first, end: input.second }],
	["ash", { start: input.first, end: input.second }],
	["aspen", { start: input.first, end: input.second }],
	["beech", { start: input.first, end: input.second }],
	["birch", { start: input.first, end: input.second }],
	["cedar", { start: input.first, end: input.second }],
	["elm", { start: input.first, end: input.second }],
	["fir", { start: input.first, end: input.second }],
	["hazel", { start: input.first, end: input.second }],
	["holly", { start: input.first, end: input.second }],
	["larch", { start: input.first, end: input.second }],
	["lime", { start: input.first, end: input.second }],
	["maple", { start: input.first, end: input.second }],
	["oak", { start: input.first, end: input.second }],
	["pine", { start: input.first, end: input.second }],
	["poplar", { start: input.first, end: input.second }],
	["spruce", { start: input.first, end: input.second }],
	["willow", { start: input.first, end: input.second }],
	["yew", , { start: input.first, end: input.second }],
];
try {
	console.log([{ start: input.first, end: input.broken }, input.second]);
} catch (error) {
	effects += error.message;
}

let checksum = 0;
for (let index = 0; index < 5; index++) {
	const row = { start: input.first, end: input.second };
	checksum += row.start + row.end;
}
console.log(
	JSON.stringify([left, right, table, 1 in table[table.length - 1], checksum, effects]),
);
