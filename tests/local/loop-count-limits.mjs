// Loops that count up to a limit, with so many turns that they poll several times on the way,
// and with limits and starts that no count gets to exactly or at all.
const TURNS = 3000;
const NEAR_INT32 = 2 ** 31 - TURNS;

function fromZero(limit) {
	const end = +limit;
	let sum = 0;
	let index = 0;
	for (; index < end; index++) {
		sum = (sum + index) | 0;
		if (index === 5000) break;
	}
	return [index, sum];
}
function from(start, limit) {
	const end = +limit;
	let turns = 0;
	let index = start | 0;
	for (; index < end; index++) if (++turns === 5000) break;
	return [index, turns];
}
function inSteps(limit) {
	const end = +limit;
	let turns = 0;
	let index = -7;
	for (; index < end; index += 700_000_000) if (++turns === 50) break;
	return [index, turns];
}
/** Takes the limit as it is, which can be no Number. */
function upTo(values, limit) {
	let sum = 0;
	for (let index = 0; index < limit; index++) {
		if (index === 2900) break;
		sum += values[index];
	}
	return sum;
}
function turnedAround(limit) {
	const end = +limit;
	let sum = 0;
	for (let index = 0; end > index; index += 3) sum += index;
	return sum;
}
function overLength(values) {
	let sum = 0;
	for (let index = 0; !(index >= values.length); index++) sum += values[index];
	return sum;
}
function changing(limit) {
	let end = +limit;
	let turns = 0;
	for (let index = 0; index < end; index++) {
		turns++;
		if (index === 2000) end = 2500;
	}
	return turns;
}
/** Goes on in the code without guesses from the middle of the loop. */
function leaving(values) {
	let sum = 0;
	for (let index = 0; index < values.length; index++) sum += values[index];
	return sum;
}
/** Has another use for the answer that ends the loop. */
function flagged(limit) {
	const end = +limit;
	const answers = [];
	let index = 0;
	let isBelow = true;
	while ((isBelow = index < end)) index++;
	answers.push(index, isBelow);
	return answers;
}
function short() {
	let sum = 0;
	for (let index = 0; index < 1000; index++) sum += index;
	for (let index = 5; index < 5; index++) sum += index;
	for (let index = 5; index < Number.NaN; index++) sum += index;
	return sum;
}

const numbers = Array.from({ length: TURNS }, (_, index) => index);
for (const limit of [
	TURNS,
	0,
	-0,
	-3,
	0.5,
	1024,
	1024.5,
	1025,
	2047.999,
	Number.NaN,
	Infinity,
	-Infinity,
	2 ** 31,
	2 ** 40,
	"2000",
	"none",
	null,
	undefined,
	true,
	[1500],
])
	console.log(String(limit), fromZero(limit), inSteps(limit), upTo(numbers, limit));

for (const start of [NEAR_INT32, -NEAR_INT32, -5, 7])
	for (const limit of [2 ** 31 - 1, 2 ** 31, 2 ** 31 + 0.5, start + TURNS, Infinity])
		console.log(start, limit, from(start, limit));

let conversions = 0;
const counting = { valueOf: () => (conversions++, 1100 + (conversions >> 1)) };
console.log(upTo(numbers, counting), conversions, upTo(numbers, 2000n));
try {
	upTo(numbers, Symbol("limit"));
} catch (error) {
	console.log(error.name);
}
console.log(turnedAround(4000), turnedAround(4000.5), turnedAround(Number.NaN));
console.log(changing(4000), flagged(3000), flagged(2.5));

console.log(overLength(numbers), overLength(Float64Array.from(numbers)), overLength([]));
for (const [at, value] of [
	[0, 0.5],
	[1023, 0.5],
	[1024, "a"],
	[1025, 2 ** 31 - 1],
	[2048, undefined],
	[TURNS - 1, { valueOf: () => 3 }],
])
	console.log(
		at,
		String(leaving(numbers.with(at, value))).slice(0, 40),
		leaving(numbers),
	);
console.log(short());
