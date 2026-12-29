// Loops over arrays and with Numbers that are variables of the module or of a function around
// them, before and after those have their values.
const attempt = (run) => {
	try {
		return run();
	} catch (error) {
		return `${error.constructor.name}: ${error.message.length > 0}`;
	}
};
const report = (name) =>
	console.log(
		name,
		attempt(weigh),
		attempt(count),
		attempt(() => scale([1, 2, 3])),
		attempt(() => tally([1, 2.5, 3])),
		attempt(() => gather([1, 2.5, 3])),
	);

function weigh() {
	let sum = 0;
	for (let index = 0; index < weights.length; index++) sum += weights[index] * factor;
	return sum;
}
function count() {
	let found = 0;
	for (const each of weights) if (each === wanted) found++;
	return found;
}
function scale(list) {
	const scaled = list.map((each) => each * factor + offset);
	return scaled.join();
}

function tally(list) {
	for (let index = 0; index < list.length; index++) total += list[index] * 2;
	return total;
}
function gather(list) {
	let sum = 0;
	const seen = { last: () => last };
	list.forEach((each) => {
		sum += each;
		last = each;
	});
	let last = 0;
	return `${sum} ${seen.last()}`;
}
function gathered(list) {
	let sum = 0;
	let last;
	const seen = { last: () => last };
	list.forEach((each) => {
		sum += each;
		last = each;
	});
	return `${sum} ${seen.last()}`;
}

report("before");
console.log(
	"nothing to weigh",
	attempt(() => scale([])),
);
export const weights = [1, 2.5, 3, 2.5];
report("with weights");
export const factor = Number(process.argv[9] ?? 2);
report("with a factor");
const wanted = process.argv[9];
report("with undefined to find");
export let offset = 1;
for (let round = 0; round < 3; round++) report("with all");
offset = "!";
report("another offset");
offset = 10n;
report("no Number for an offset");
offset = 0;
weights.push(4, undefined);
report("more weights");
weights[4] = "5";
report("text among the weights");
delete weights[1];
report("a weight missing");

export let total = 0;
for (let round = 0; round < 3; round++) report("with a total");
total = "text";
report("text for a total");
total = undefined;
report("no total");
for (const list of [
	[1, 2],
	[1, 2],
	[],
	[1, "2", 3],
	[1, , 3],
	[1, 2n],
	[{ valueOf: () => 4 }],
])
	console.log(
		"gathered",
		attempt(() => gathered(list)),
	);
