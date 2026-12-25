const http = require("node:http");

const port = Number(process.env.MAL_HTTP_EARLY_CLOSE_PORT);
let responseEnded = false;

const request = http.request(
	{
		hostname: "127.0.0.1",
		port,
		path: "/early-close",
		method: "POST",
		headers: { "Content-Length": String(32 * 1024) },
	},
	(response) => {
		if (response.statusCode !== 413) throw new Error("early close status");
		response.on("data", () => {
			throw new Error("early close body");
		});
		response.on("end", () => {
			responseEnded = true;
		});
	},
);

// The answer is complete, so the upload it cuts off is no error, which would end a program
// without a listener for it.
request.on("close", () => {
	if (!responseEnded) throw new Error("early close response completion");
	console.log("HTTP CLIENT EARLY CLOSE PASS");
});
request.write("hello");
