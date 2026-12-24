// The events of one client exchange, with what `res`, `req` and `destroyed` say at each.
const { once } = require("node:events");
const http = require("node:http");

async function exchange(keepAlive, body, heard) {
	console.log(`keepAlive=${keepAlive} body=${body.length} heard=${heard}`);
	const server = http.createServer((request, response) => response.end(body));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const agent = new http.Agent({ keepAlive });
	const request = http.get({ port: server.address().port, host: "127.0.0.1", agent });
	const log = (event) =>
		console.log(
			`${event}: res=${request.res && "message"} complete=${request.res?.complete}`,
			`destroyed=${request.destroyed},${request.res?.destroyed}`,
			`socket=${request.res && request.res.socket !== null}`,
		);
	log("created");
	for (const event of ["finish", "close"])
		request.on(event, () => log(`request ${event}`));
	if (heard)
		request.on("response", (response) => {
			log(`response same=${response === request.res} back=${response.req === request}`);
			for (const event of ["end", "close"])
				response.on(event, () => log(`response ${event}`));
			response.resume();
		});
	await once(request, "close");
	agent.destroy();
	server.close();
	await once(server, "close");
}

void (async () => {
	for (const keepAlive of [false, true])
		for (const body of ["", "hello"])
			for (const heard of [true, false]) await exchange(keepAlive, body, heard);
	const server = http.createServer((request, response) => {
		console.log("server response knows its request", response.req === request);
		response.end();
	});
	server.listen(0, "127.0.0.1", () =>
		http.get({ port: server.address().port, agent: false }, (response) =>
			response.resume().on("close", () => server.close()),
		),
	);
})();
