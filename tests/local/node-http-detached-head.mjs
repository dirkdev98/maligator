import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";

const request = new IncomingMessage(new Socket());
request.method = "GET";
request.httpVersionMajor = 1;
request.httpVersionMinor = 1;
const response = new ServerResponse(request);
response.sendDate = false;
try {
	const result = response.writeHead(202, { "Content-Length": "0", "X-Example": "ready" });
	console.log(
		result === response,
		response.socket,
		response.statusCode,
		response.headersSent,
	);
	try {
		response.writeHead(203);
	} catch (error) {
		console.log(error.code, error.message);
	}
} catch (error) {
	console.log(error.code, error.message);
}
