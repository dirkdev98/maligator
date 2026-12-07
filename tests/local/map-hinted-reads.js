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
