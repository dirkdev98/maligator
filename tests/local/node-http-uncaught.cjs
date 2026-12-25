// Throws from each callback of an HTTP exchange. With HTTP_UNCAUGHT_CASE only that one runs, and
// nothing handles its exception.
const http = require("node:http");
const { once } = require("node:events");
const { setTimeout: later } = require("node:timers/promises");

const only = process.env.HTTP_UNCAUGHT_CASE;
let log = [];
const fail = (name) => () => {
	log.push(`in ${name}`);
	throw new Error(`thrown in ${name}`);
};
const answerLater = (response) => setTimeout(() => response.end("later"), 5);

/** What a handler has to do itself is part of its case; the rest of the exchange goes on alone. */
const cases = {
	request: {
		server(_, response) {
			answerLater(response);
			fail("request")();
		},
	},
	"request after a write": {
		server(_, response) {
			response.write("part ");
			answerLater(response);
			fail("request")();
		},
	},
	"request close": {
		server(request, response) {
			request.resume().on("close", fail("request close"));
			response.end("ok");
		},
	},
	"response write callback": {
		server(_, response) {
			response.write("a", fail("write callback"));
			answerLater(response);
		},
	},
	"response finish": {
		server(_, response) {
			response.on("finish", fail("finish")).end("ok");
		},
	},
	"response close": {
		server(_, response) {
			response.on("close", fail("response close")).end("ok");
		},
	},
	connection: { setup: (server) => server.on("connection", fail("connection")) },
	"server close": { setup: (server) => server.on("close", fail("server close")) },
	"client response data": {
		client: (request) =>
			request.on("response", (response) => response.on("data", fail("data"))),
	},
	"client response end": {
		client: (request) =>
			request.on("response", (response) => response.on("end", fail("end"))),
	},
	"client close": { client: (request) => request.on("close", fail("close")) },
	"client error": {
		server: (request) => request.socket.destroy(),
		client: (request) => request.on("error", fail("error")),
	},
};

const answer = (_, response) => response.end("ok");

async function run({ server: handler = answer, setup = () => {}, client = () => {} }) {
	const server = http.createServer(handler);
	setup(server);
	await once(server.listen(0, "127.0.0.1"), "listening");
	const request = http.get({
		port: server.address().port,
		host: "127.0.0.1",
		agent: false,
	});
	let body = "";
	request.on("response", (response) => {
		response.on("data", (chunk) => {
			body += chunk;
		});
		response.on("end", () => log.push(`got ${response.statusCode} ${body}`));
	});
	request.on("error", (error) => log.push(`error ${error.code}`));
	client(request);
	// Node emits no 'close' after an 'error' listener that throws.
	await new Promise((resolve) => {
		request.prependListener("close", resolve).prependListener("error", resolve);
	});
	server.closeAllConnections();
	server.close();
	await later(15);
}

(async () => {
	if (only) return run(cases[only]);
	process.on("uncaughtException", (error) => log.push(error.message));
	for (const [name, exchange] of Object.entries(cases)) {
		log = [];
		await run(exchange);
		// The two sides of a connection share one process, so their order is up to the kernel.
		console.log(name, JSON.stringify(log.sort()));
	}
})();
