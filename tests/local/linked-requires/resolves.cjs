const state = require("./state.cjs");
const { resolve } = require;
module.exports = [
	resolve("./state.cjs") === module.children[0].filename,
	resolve("./state.cjs") === resolve("./state.cjs"),
	resolve("events"),
	state.codeOf(() => resolve("./missing.cjs")),
];
