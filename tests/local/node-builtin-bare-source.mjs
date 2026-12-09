// A source built-in the program names reaches computed loads under its bare spelling too.
import http2 from "node:http2";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const bare = ["http", "2"].join("");
const load = (get) => {
	try {
		return get() === http2;
	} catch (error) {
		return error.message;
	}
};
console.log(
	JSON.stringify({
		require: load(() => require(bare)),
		prefixedRequire: load(() => require(`node:${bare}`)),
		getBuiltinModule: load(() => process.getBuiltinModule(bare)),
		prefixedGetBuiltinModule: load(() => process.getBuiltinModule(`node:${bare}`)),
	}),
);
