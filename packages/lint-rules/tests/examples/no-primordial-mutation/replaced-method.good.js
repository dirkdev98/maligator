// A function of your own, exported from a module in a larger program, leaves Math alone.
function roundWithoutNegativeZero(value) {
	return Math.round(value) + 0;
}

console.log(roundWithoutNegativeZero(2.4), roundWithoutNegativeZero(-0.4));
