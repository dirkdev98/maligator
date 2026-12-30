const state = require("./state.cjs");
exports.attempt = ++state.loads;
if (state.loads < 3) throw new Error(`failed ${state.loads}`);
