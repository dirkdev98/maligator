import { runInNewContext } from "node:vm";

const node = process.argv.includes("--node-oracle");
const compile = RegExp.prototype.compile;
const source = Object.getOwnPropertyDescriptor(RegExp.prototype, "source").get;
const remote = runInNewContext("/remote/g");

const local = /local/;
Object.setPrototypeOf(local, Object.getPrototypeOf(remote));
console.log(compile.call(local, remote) === local, source.call(local));

const remoteCompile = remote.compile;
Object.setPrototypeOf(remote, RegExp.prototype);
console.log(remoteCompile.call(remote, "sameRealm") === remote, source.call(remote));

let conversions = 0;
let error;
try {
	compile.call(remote, {
		toString() {
			conversions++;
			return "crossRealm";
		},
	});
} catch (caught) {
	error = caught.constructor;
}
// Node 26 accepts a foreign receiver. The legacy RegExp proposal rejects it before coercion.
if (
	error !== (node ? undefined : TypeError) ||
	conversions !== (node ? 1 : 0) ||
	source.call(remote) !== (node ? "crossRealm" : "sameRealm")
) {
	throw new Error("RegExp compile receiver realm check");
}
