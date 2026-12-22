// `[a = +/x/, b]` reads a generator while `Symbol.toPrimitive` converts every regular
// expression, so the log places the conversion among the steps and the cleanup.
function destructure(convert) {
	const log = [];
	const steps = function* () {
		try {
			log.push("first");
			yield;
			log.push("second");
			yield 2;
			log.push("third");
		} finally {
			log.push("finally");
		}
	};
	RegExp.prototype[Symbol.toPrimitive] = (hint) => {
		log.push(hint);
		return convert();
	};
	let outcome;
	try {
		const [a = +/x/, b] = steps();
		outcome = [a, b];
	} catch (error) {
		outcome = error.name + ": " + error.message;
	} finally {
		delete RegExp.prototype[Symbol.toPrimitive];
	}
	return { log, outcome };
}

const strict = (function () {
	return this === undefined;
})();
const converted = destructure(() => 7);
const thrown = destructure(() => {
	throw new RangeError("convert");
});
console.log(JSON.stringify({ strict, converted, thrown }));
