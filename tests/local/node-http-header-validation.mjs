import {
	createServer,
	get,
	IncomingMessage,
	ServerResponse,
	request,
	validateHeaderName,
	validateHeaderValue,
} from "node:http";

const selection = process.env.MAL_TEST_HTTP_HEADER_CASE;

function report(label, call) {
	try {
		call();
		console.log(label, "accepted");
	} catch (error) {
		if (selection === "status" || selection === "options")
			console.log(label, error.name, error.code);
		else console.log(label, error.name, error.code, JSON.stringify(error.message));
	}
}

const response = () => new ServerResponse(new IncomingMessage(null));
const cases = {
	names() {
		for (const name of ["bad name", "", "naéme", 5, null]) {
			report(`setHeader(${JSON.stringify(name)})`, () => response().setHeader(name, "1"));
		}
		report("appendHeader", () => response().appendHeader("bad name", "1"));
		report("validateHeaderName", () => validateHeaderName("bad name"));
	},
	values() {
		report("control character", () => response().setHeader("x-bad", "a\nb"));
		report("code unit above 0xff", () => response().setHeader("x-wide", "Ā"));
		report("array element", () => response().setHeader("x-list", ["ok", "a\rb"]));
		report("undefined", () => response().setHeader("x-missing", undefined));
		report("appendHeader", () => response().appendHeader("x-bad", "a\nb"));
		report("validateHeaderValue", () => validateHeaderValue("x-bad", "a\nb"));
		report("validateHeaderValue undefined", () =>
			validateHeaderValue("x-bad", undefined),
		);
		report("validateHeaderValue ignores the name", () =>
			validateHeaderValue("bad name", "ok"),
		);
	},
	async writeHead() {
		const server = createServer((incoming, response) => {
			report("object name", () => response.writeHead(200, { "bad name": "1" }));
			report("object value", () => response.writeHead(200, { "x-bad": "a\nb" }));
			report("list name", () => response.writeHead(200, ["bad name", "1"]));
			report("list value", () => response.writeHead(200, ["x-bad", "a\nb"]));
			report("undefined value", () =>
				response.writeHead(200, { "x-missing": undefined }),
			);
			report("status message", () => response.writeHead(200, "a\nb"));
			response.statusMessage = undefined;
			response.end();
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		await new Promise((resolve) =>
			get({ host: "127.0.0.1", port: server.address().port }, (response) => {
				response.resume();
				response.on("end", resolve);
			}),
		);
		server.close();
	},
	async status() {
		const server = createServer((_request, response) => {
			for (const status of [99, 1000, "abc"])
				report(`writeHead(${status})`, () => response.writeHead(status));
			for (const status of [42, "xx"]) {
				report(`statusCode ${status}`, () => {
					response.statusCode = status;
					response.end();
				});
			}
			response.statusCode = 200;
			response.end();
		});
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		await new Promise((resolve) =>
			get({ host: "127.0.0.1", port: server.address().port }, (response) => {
				console.log(response.statusCode);
				response.resume();
				response.on("end", resolve);
			}),
		);
		server.close();
	},
	options() {
		const options = { host: "127.0.0.1", port: 9 };
		report("url", () => request("nope"));
		report("path", () => request({ ...options, path: "/a b" }));
		report("method token", () => request({ ...options, method: "A B" }));
		report("method type", () => request({ ...options, method: 5 }));
		report("host", () => request({ ...options, host: 5 }));
		report("hostname", () => request({ ...options, hostname: {} }));
		report("port", () => request({ ...options, port: 99999 }));
	},
	request() {
		const options = { host: "127.0.0.1", port: 9 };
		report("object name", () => request({ ...options, headers: { "bad name": "1" } }));
		report("object value", () => request({ ...options, headers: { "x-bad": "a\nb" } }));
		report("list name", () => request({ ...options, headers: ["bad name", "1"] }));
		report("list value", () => request({ ...options, headers: ["x-bad", "a\nb"] }));
	},
};
await cases[selection]();
