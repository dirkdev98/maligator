// Text written with an encoding, on a server response and on a client request.
const { once } = require("node:events");
const http = require("node:http");

const samples = [
	["68656c6c6f", "hex"],
	["aGVsbG8=", "base64"],
	["aGVsbG8", "base64url"],
	["h\u00e9llo", "latin1"],
	["h\u00e9llo", "UTF-8"],
	["h\u00e9llo", "utf16le"],
	["h\u00e9llo", null],
];
const writers = {
	write(message, text, encoding) {
		message.write("<");
		message.write(text, encoding);
		message.end(">");
	},
	end: (message, text, encoding) => message.end(text, encoding),
	sized(message, text, encoding) {
		message.setHeader("Content-Length", Buffer.byteLength(text, encoding ?? "utf8"));
		message.write(text, encoding);
		message.end();
	},
};
const read = async (message) => Buffer.concat(await message.toArray()).toString("latin1");

void (async () => {
	let respond;
	const server = http.createServer(async (request, response) => {
		console.log("  request body ", JSON.stringify(await read(request)));
		respond(response);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const open = () =>
		http.request({ port: server.address().port, method: "POST", agent: false });
	for (const [name, writer] of Object.entries(writers))
		for (const [text, encoding] of samples) {
			console.log(name, encoding);
			respond = (response) => writer(response, text, encoding);
			const request = open();
			writer(request, text, encoding);
			const [response] = await once(request, "response");
			console.log("  response body", JSON.stringify(await read(response)));
		}
	respond = (response) => {
		for (const method of ["write", "end"])
			try {
				response[method]("text", "no-such-encoding");
			} catch (error) {
				console.log(method, error.name, error.code, error.message);
			}
		response.destroy();
	};
	const refused = open();
	refused.on("error", () => server.close());
	refused.end();
})();
