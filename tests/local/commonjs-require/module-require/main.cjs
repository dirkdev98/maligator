// Only `module.require` asks for the files here, so each form has to bundle its own.
console.log("literal", module.require("./literal.cjs"));
console.log("quoted", module["require"]("./quoted.cjs"));
console.log("optional", module?.require?.("./optional.cjs"));
console.log("built-in", module.require("node:path").basename("/a/b"));
const load = module.require;
console.log("value", load("node:path").basename("/a/c"));
if (typeof module === "object" && module.require)
	console.log("guarded", module.require("./guarded.cjs"));
const computed = (name) => module.require(`./${name}.cjs`);
module.require("./computed.cjs");
console.log("computed", computed("computed"));
try {
	computed("missing");
} catch (error) {
	console.log("missing", error.code, error.message.split("\n")[0]);
}
console.log(
	"parameter",
	((module) => module.require("./missing.cjs"))({ require: (name) => `own ${name}` }),
);
console.log("written", require("./hooked.cjs"));
