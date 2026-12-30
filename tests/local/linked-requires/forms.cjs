const state = require("./state.cjs");
const later = () => require("./state.cjs");
module.exports = [
	require("./state.cjs", "extra") === state,
	require?.("./state.cjs") === state,
	(0, require)("./state.cjs") === state,
	require.call(null, "./state.cjs") === state,
	require(`./state.cjs`) === state,
	later() === state,
];
