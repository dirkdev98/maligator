// Callbacks at array methods in source that the program compiles while it runs.
const source = `(function outer(list, seen) {
	const total = list.reduce(function add(sum, item) { return sum + item; }, 0);
	return list.map(function inner(item, at) {
		seen.push(at);
		return item.missing.name + total;
	});
})`;
const names = (error) =>
	[...error.stack.matchAll(/^\s+at (?:new )?(\w+) /gm)]
		.map(([, name]) => name)
		.filter((name) => ["outer", "inner", "add"].includes(name));

for (const outer of [(0, eval)(source), new Function(`return ${source}`)()])
	for (const list of [[1, 2], [], new Proxy([1, 2], {}), [{ missing: { name: "a" } }]]) {
		const seen = [];
		try {
			console.log(JSON.stringify(outer(list, seen)), seen);
		} catch (error) {
			console.log(error.name, error.message, names(error), seen);
		}
	}

console.log((0, eval)("let sum = 0; [1, , 3].forEach((item) => { sum += item; }); sum"));
