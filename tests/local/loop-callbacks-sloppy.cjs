module.exports = function replaceThroughArguments(callback, replacement) {
	const seen = [];
	for (let index = 0; index < 3; index++) {
		seen.push(callback(index));
		if (index === 0) arguments[0] = replacement;
	}
	return seen;
};
