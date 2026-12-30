/* Modules that only call `require` with known names, next to ones where something else sees it. */
const path = require("node:path");
const state = require("./state.cjs");
state.print("entry", require.main === module, module.children.map(state.nameOf));
state.print("only calls", require("./only-calls.cjs"));
state.print("passed-on", require("./passed-on.cjs"));
state.print("replaced", require("./replaced.cjs"));
state.print("shadowed", require("./shadowed.cjs"));
state.print("resolves", require("./resolves.cjs"));
state.print("forms", require("./forms.cjs"));
state.print("cycle", require("./cycle-first.cjs"), require("./cycle-second.cjs"));

const failures = [];
for (let attempt = 0; attempt < 3; attempt++)
	try {
		failures.push(require("./fails-twice.cjs").attempt);
	} catch (error) {
		failures.push(error.message);
	}
state.print("loads again after a throw", failures);
state.print("a getter on the path of the child", require("./watches-child.cjs"));
state.print(
	"missing",
	state.codeOf(() => require("./missing.cjs")),
);
state.print(
	"children",
	module.children.map(state.nameOf),
	path.basename(module.filename),
	module.loaded,
);
