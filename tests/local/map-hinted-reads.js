const marker = {};
const keys = [0, NaN, "0", marker, 0n];
let calls = 0;
function makeLookup() {
	const map = new Map(keys.map((key, index) => [key, index + 1]));
	return {
		map,
		lookup(key) {
			calls++;
			return map.get(key);
		},
	};
}
const { map, lookup } = makeLookup();
const rounds = Number(process.argv[2]);
for (const key of [-0, ...keys]) {
	let sum = 0;
	for (let i = 0; i < rounds; i++) sum += lookup(key) + lookup(key);
	console.log(sum, calls);
	const old = lookup(key);
	map.set(key, old + 10);
	console.log(lookup(key), map.delete(key), lookup(key));
	map.set(key, old);
}

const strings = Array.from({ length: 64 }, (_, index) => "spilled-string-key:" + index);
const stringMap = new Map(strings.map((key, index) => [key, index]));
for (let index = 0; index < strings.length; index += 2) {
	const stored = strings[index];
	const equivalent = ("<" + stored + ">").slice(1, -1);
	const absent = stored + "?";
	console.log(
		stringMap.has(stored),
		stringMap.get(stored),
		stringMap.has(equivalent),
		stringMap.get(equivalent),
		stringMap.has(absent),
		stringMap.get(absent),
	);
	stringMap.delete(equivalent);
	console.log(stringMap.has(stored), stringMap.get(stored));
	stringMap.set(stored, index);
}
