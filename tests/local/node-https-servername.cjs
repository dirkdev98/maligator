const assert = require("node:assert/strict");
const https = require("node:https");

const port = Number(process.env.HTTPS_PORT);
function request(host, options = {}) {
	return new Promise((resolve, reject) => {
		const req = https.request({ host, port, agent: false, ...options }, (res) => {
			let body = "";
			res.on("data", (chunk) => {
				body += chunk;
			});
			res.on("end", () => {
				const [serverName, connection] = JSON.parse(body);
				resolve({ serverName, connection, clientName: req.socket.servername });
			});
		});
		req.on("error", reject);
		req.end();
	});
}

async function names() {
	for (const [options, expected] of [
		[{}, "localhost"],
		[{ servername: "" }, false],
		[{ servername: "LOCALHOST" }, "LOCALHOST"],
	]) {
		const reply = await request("localhost", options);
		assert.equal(reply.serverName, expected);
		assert.equal(reply.clientName, expected);
	}
	const agent = new https.Agent({ servername: "localhost" });
	try {
		const reply = await request("127.0.0.1", { agent, servername: "wrong.example" });
		assert.equal(reply.serverName, "localhost");
	} finally {
		agent.destroy();
	}
}

async function verification() {
	for (const [host, options, expectedHost] of [
		["127.0.0.1", {}, "127.0.0.1"],
		["127.0.0.1", { servername: "" }, "127.0.0.1"],
		["localhost", { servername: "wrong.example" }, "wrong.example"],
	]) {
		await assert.rejects(request(host, options), {
			code: "ERR_TLS_CERT_ALTNAME_INVALID",
			host: expectedHost,
		});
	}
	assert.throws(
		() => https.request({ host: "localhost", port, servername: "127.0.0.1" }),
		{ code: "ERR_INVALID_ARG_VALUE" },
	);
	assert.throws(() => https.request({ host: "localhost", port, servername: true }), {
		code: "ERR_INVALID_ARG_TYPE",
	});
}

async function pool() {
	const agent = new https.Agent({ keepAlive: true });
	try {
		const host = "127.0.0.1";
		const first = await request(host, { agent, servername: "localhost" });
		const second = await request(host, { agent, headers: { Host: "LOCALHOST:" + port } });
		assert.equal(first.serverName, "localhost");
		assert.equal(second.serverName, "LOCALHOST");
		assert.notEqual(second.connection, first.connection);
		await assert.rejects(request(host, { agent, servername: "wrong.example" }), {
			code: "ERR_TLS_CERT_ALTNAME_INVALID",
			host: "wrong.example",
		});
		assert.equal(
			(await request(host, { agent, headers: { Host: "localhost" } })).connection,
			first.connection,
		);
		assert.equal(
			(await request(host, { agent, servername: "LOCALHOST" })).connection,
			second.connection,
		);
	} finally {
		agent.destroy();
	}
}

const cases = { names, verification, pool };
cases[process.env.HTTPS_CASE]()
	.then(() => console.log("PASS"))
	.catch((error) => {
		console.error(error.stack);
		process.exitCode = 1;
	});
