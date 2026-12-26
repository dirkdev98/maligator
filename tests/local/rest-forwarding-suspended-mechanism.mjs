function ordered(a = 0, b = 0) {
	return a * 10 + b;
}
async function asyncForward(...values) {
	await 0;
	return ordered(...values);
}
function* generatorForward(...values) {
	yield 1;
	return ordered(...values);
}
async function* asyncGeneratorForward(...values) {
	await 0;
	yield 1;
	return ordered(...values);
}
for (let i = 0; i < 6; i++) {
	if ((await asyncForward(2, 3)) !== 23) throw Error("async argument order");
	const generator = generatorForward(2, 3);
	if (generator.next().value !== 1) throw Error("yield");
	const result = generator.next();
	if (!result.done || result.value !== 23) throw Error("generator argument order");
	const asyncGenerator = asyncGeneratorForward(2, 3);
	if ((await asyncGenerator.next()).value !== 1) throw Error("async yield");
	const asyncResult = await asyncGenerator.next();
	if (!asyncResult.done || asyncResult.value !== 23)
		throw Error("async generator argument order");
}
console.log("rest-forwarding-suspended-mechanism PASS");
