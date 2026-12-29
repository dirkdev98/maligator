import { isMainThread } from "node:worker_threads";

globalThis.dispatchCount = (globalThis.dispatchCount ?? 0) + 1;
if (globalThis.dispatchCount !== 1) throw new Error("worker globals were shared");

function name() {}
function Ω() {
	return new Error().stack;
}
const other = { name() {}, Ω() {}, 0() {} };
if (!Ω()?.includes("Ω")) throw new Error("a named worker frame lost its name");
const properties = { [name.name]: 1, [Ω.name]: 2 };
const indexed = [];
indexed[other[0].name] = 3;
if (
	properties[other.name.name] !== 1 ||
	properties[other.Ω.name] !== 2 ||
	indexed.length !== 1
)
	throw new Error("function names did not resolve to the same worker property keys");

if (isMainThread) await import("./workers/main.mjs");
else await import(process.argv[1]);
