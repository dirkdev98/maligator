const before = require("./state.cjs");
const original = require;
require = (name) => `replaced ${name}`;
module.exports = [require("./state.cjs"), original("./state.cjs") === before];
