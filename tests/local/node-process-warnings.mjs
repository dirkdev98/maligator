import process from "node:process";
const original = new Error("original");
process.removeAllListeners("warning");
process.on("warning", (warning) => {
	console.log(
		JSON.stringify([
			warning === original,
			warning.name,
			warning.message,
			warning.code,
			warning.detail,
		]),
	);
});
process.emitWarning("plain");
process.emitWarning("options", {
	type: "PackageWarning",
	code: "PKG001",
	detail: "use the new option",
});
process.emitWarning("legacy", "LegacyWarning", "PKG002");
process.emitWarning(original);
process.noDeprecation = true;
process.emitWarning("suppressed", { type: "DeprecationWarning" });
for (const args of [[{}], ["invalid type", 1], ["invalid code", { code: 1 }]]) {
	try {
		process.emitWarning(...args);
	} catch (error) {
		console.log(error.code);
	}
}
console.log("queued");
