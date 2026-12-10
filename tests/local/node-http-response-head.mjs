import { createServer } from "node:http";
import { connect } from "node:net";

const IMF_FIXDATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

const server = createServer((request, response) => {
	switch (request.url) {
		case "/no-date":
			response.sendDate = false;
			break;
		case "/own-date":
			response.setHeader("Date", "Mon, 01 Jan 2024 00:00:00 GMT");
			break;
		case "/own-framing":
			response.setHeader("content-length", 2);
			response.setHeader("connection", "close");
			break;
		case "/no-content":
			response.writeHead(204).end();
			return;
	}
	response.end("hi");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

// The raw response, with a current Date value masked: its format and clock are checked.
const exchange = (path, connection = "keep-alive") =>
	new Promise((resolve, reject) => {
		const socket = connect(server.address().port, "127.0.0.1", () => {
			socket.write(
				`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: ${connection}\r\n\r\n`,
			);
		});
		let received = "";
		socket.setEncoding("latin1");
		socket.on("error", reject);
		socket.on("data", (chunk) => {
			received += chunk;
			const headEnd = received.indexOf("\r\n\r\n");
			if (headEnd < 0) return;
			const length = /\r\ncontent-length: (\d+)/i.exec(received.slice(0, headEnd));
			if (received.length - headEnd - 4 >= Number(length?.[1] ?? 0)) socket.destroy();
		});
		socket.on("close", () => {
			resolve(
				received.replace(/\r\nDate: ([^\r]*)/, (field, value) =>
					IMF_FIXDATE.test(value) && Math.abs(Date.parse(value) - Date.now()) < 60_000
						? "\r\nDate: <now>"
						: field,
				),
			);
		});
	});

console.log("keep-alive", JSON.stringify(await exchange("/")));
console.log("close", JSON.stringify(await exchange("/", "close")));
console.log("sendDate false", JSON.stringify(await exchange("/no-date")));
console.log("own Date", JSON.stringify(await exchange("/own-date")));
console.log("own framing", JSON.stringify(await exchange("/own-framing")));
console.log("no content", JSON.stringify(await exchange("/no-content")));
server.keepAliveTimeout = 12_500;
console.log("keepAliveTimeout 12500", JSON.stringify(await exchange("/")));
server.keepAliveTimeout = 0;
console.log("keepAliveTimeout 0", JSON.stringify(await exchange("/")));
server.close();
