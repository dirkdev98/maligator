const state = require("./state.cjs");
module.exports = `ran with ${state.nameOf(module.parent)}`;
