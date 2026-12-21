const { createRequire } = require("node:module");

const results = [];
function check(name, ok) {
	results.push([name, !!ok]);
}

const localRequire = createRequire("/tmp/application/entry.js");
check("createRequire returns a callable", typeof localRequire === "function");
check("require exposes resolve", typeof localRequire.resolve === "function");

let failure;
try {
	localRequire.resolve("dynamic-package");
} catch (error) {
	failure = error;
}
check(
	"an unresolvable request throws MODULE_NOT_FOUND",
	failure?.code === "MODULE_NOT_FOUND" &&
		failure.message.startsWith("Cannot find module 'dynamic-package'"),
);

for (const [name, ok] of results) {
	if (!ok) console.log(`FAIL: ${name}`);
}
console.log(`RESULT ${results.filter(([, ok]) => ok).length}/${results.length}`);
