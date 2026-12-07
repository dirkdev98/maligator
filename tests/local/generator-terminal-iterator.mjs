const items = [1, 2];
let calls = Number(process.argv[2] ?? "0");
items[Symbol.iterator] = function* () {
	yield ++calls;
};
const observed = [];
for (const item of items) observed.push(item);
const iterator = items[Symbol.iterator]();
observed.push(iterator.next("ignored").value, iterator.next().done);
console.log(JSON.stringify(observed));
