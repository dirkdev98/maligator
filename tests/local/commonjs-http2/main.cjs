const { connect, constants } = require("./client.cjs");
console.log(
	typeof connect,
	constants.HTTP2_HEADER_PATH,
	require("http2").connect === connect,
);
