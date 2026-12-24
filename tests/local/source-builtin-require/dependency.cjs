const test = require("node:test");
const http2 = require("http2");
console.log(
	typeof test,
	test === process.getBuiltinModule("node:test"),
	test.test === test,
	typeof http2.connect,
	http2 === require("node:http2"),
);
