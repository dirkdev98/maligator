// A module that writes `module.require` gets what it wrote.
module.require = (name) => `hooked ${name}`;
module.exports = module.require("./missing.cjs");
