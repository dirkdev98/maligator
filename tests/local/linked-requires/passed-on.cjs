const load = require;
const state = load("./state.cjs");
module.exports = [
	state === require("./state.cjs"),
	arguments[1] === require,
	require.name,
	require.length,
	state.nameOf(require.main),
];
