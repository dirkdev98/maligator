// A write through a mapped `arguments` object reaches the parameter that a closure reads. One
// such function leaves every captured binding of its file without known kinds, so this case
// has a file of its own.
function probe(value) {
	const read = () => value + 1;
	arguments[0] = "mapped";
	return read();
}
console.log(probe(7));
