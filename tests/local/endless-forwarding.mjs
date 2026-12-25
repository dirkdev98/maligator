// Recursion without an end through `call` and through `apply` of a rest array.
function endless() {
	return endless.call(null);
}
const endlessRest = (...rest) => endlessRest.apply(null, rest);
for (const recurse of [endless, () => endlessRest(1)])
	try {
		recurse();
	} catch (error) {
		console.log(error.name);
	}
