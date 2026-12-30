const state = require("./state.cjs");
const inner = (require) => require("./state.cjs");
{
	let require = (name) => `block ${name}`;
	module.exports = [require("./state.cjs"), inner((name) => `parameter ${name}`)];
}
module.exports.push(require("./state.cjs") === state);
