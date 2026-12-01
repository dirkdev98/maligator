const assert = require("node:assert/strict");
const fs = require("node:fs");
const https = require("node:https");
const tls = require("node:tls");

const cert = fs.readFileSync("tests/fixtures/tls/localhost-server-cert.pem", "utf8");
const key = fs.readFileSync("tests/fixtures/tls/localhost-server-key.pem", "utf8");
const ca = fs.readFileSync("tests/fixtures/tls/localhost-cert.pem", "utf8");
const context = tls.createSecureContext({ cert, key });
const agent = new https.Agent({ ca, keepAlive: false });
const server = https.createServer(
	{
		SNICallback(name, done) {
			assert.equal(name, "localhost");
			setImmediate(() => done(null, context));
		},
	},
	(_req, res) => res.end("ok"),
);

function request(port) {
	return new Promise((resolve, reject) => {
		const req = https.get(
			{ host: "127.0.0.1", port, servername: "localhost", agent },
			(res) => {
				let body = "";
				res.on("data", (chunk) => {
					body += chunk;
				});
				res.on("end", () => {
					assert.equal(body, "ok");
					assert.equal(req.reusedSocket, false);
					resolve(req.socket.isSessionReused());
				});
			},
		);
		req.on("error", reject);
	});
}
server.listen(0, "127.0.0.1", async () => {
	try {
		const port = server.address().port;
		assert.equal(await request(port), false);
		assert.equal(await request(port), true);
		console.log("PASS");
	} catch (error) {
		console.error(error.stack);
		process.exitCode = 1;
	} finally {
		agent.destroy();
		server.close();
	}
});
