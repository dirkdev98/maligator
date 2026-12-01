const assert = require("node:assert/strict");
const dns = require("node:dns");
const http = require("node:http");
const https = require("node:https");
const tls = require("node:tls");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { AsyncLocalStorage } = require("node:async_hooks");

const context = new AsyncLocalStorage();

function listen(server, host) {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, host, () => {
			server.removeListener("error", reject);
			assert.equal(context.getStore(), "listen-context");
			resolve(server.address());
		});
	});
}

function close(server) {
	return new Promise((resolve, reject) =>
		server.close((error) => (error ? reject(error) : resolve())),
	);
}

function exchange(protocol, address) {
	if (protocol === https) {
		return new Promise((resolve, reject) => {
			let response = "";
			const socket = tls.connect(
				{
					host: address.address,
					port: address.port,
					rejectUnauthorized: false,
				},
				() =>
					socket.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"),
			);
			socket.setEncoding("utf8");
			socket.on("data", (chunk) => {
				response += chunk;
			});
			socket.on("error", reject);
			socket.on("end", () => resolve(response.split("\r\n\r\n")[1]));
		});
	}
	return new Promise((resolve, reject) => {
		const request = protocol.get(
			{
				hostname: address.address,
				port: address.port,
			},
			(response) => {
				let body = "";
				response.setEncoding("utf8");
				response.on("data", (chunk) => {
					body += chunk;
				});
				response.on("end", () => resolve(body));
			},
		);
		request.on("error", reject);
	});
}

async function systemLookup() {
	for (const protocol of [http, https]) {
		const server =
			protocol === https
				? https.createServer(
						{
							key: readFileSync(
								join(__dirname, "../fixtures/tls/localhost-server-key.pem"),
							),
							cert: readFileSync(
								join(__dirname, "../fixtures/tls/localhost-server-cert.pem"),
							),
						},
						(_request, response) => response.end("hostname response"),
					)
				: http.createServer((_request, response) => response.end("hostname response"));
		try {
			const ready = context.run("listen-context", () => listen(server, "localhost"));
			assert.equal(server.address(), null);
			const address = await ready;
			assert.ok(["IPv4", "IPv6"].includes(address.family));
			assert.ok(address.port > 0);
			assert.equal(await exchange(protocol, address), "hostname response");
		} finally {
			await close(server);
		}
	}
}

const records = [{ address: "127.0.0.1", family: 4 }];
const cases = {
	system: systemLookup,
	async systemError(server) {
		let synchronous = true;
		await new Promise((resolve) => {
			server.once("error", (error) => {
				assert.equal(synchronous, false);
				assert.equal(error.code, "ENOTFOUND");
				assert.equal(error.syscall, "getaddrinfo");
				assert.equal(server.address(), null);
				resolve();
			});
			server.listen(0, "service.invalid");
			synchronous = false;
		});
	},
	async lookup(server) {
		let first;
		dns.lookup = function (host, options, done) {
			assert.equal(this, dns);
			assert.equal(host, "service.example");
			assert.deepEqual(options, { all: true });
			first = done;
		};
		server.listen({ host: "service.example", port: 0 });
		first(null, [{ address: "fe80::1", family: 6 }, ...records]);
		assert.equal(server.address().address, "127.0.0.1");
		await close(server);
	},
	async alreadyListening(server) {
		dns.lookup = (_host, _options, done) => done(null, records);
		server.listen(0, "service.example");
		assert.throws(() => server.listen(0, "other.example"), {
			code: "ERR_SERVER_ALREADY_LISTEN",
		});
		await close(server);
	},
	async supersede(server) {
		let first;
		dns.lookup = (_host, _options, done) => {
			first = done;
		};
		server.listen(0, "old.example");
		let second;
		dns.lookup = (_host, _options, done) => {
			second = done;
		};
		server.listen(0, "service.example");
		first(null, records);
		assert.equal(server.address(), null);
		second(null, records);
		assert.equal(server.address().address, "127.0.0.1");
		await close(server);
	},
	invalidPort(server) {
		let finish;
		dns.lookup = (_host, _options, done) => {
			finish = done;
		};
		server.listen(0, "service.example");
		assert.throws(() => server.listen(-1), { code: "ERR_SOCKET_BAD_PORT" });
		finish(null, records);
		assert.equal(server.address(), null);
	},
	async cancel(server) {
		let finish;
		dns.lookup = (_host, _options, done) => {
			finish = done;
		};
		server.listen(0, "service.example");
		const closed = new Promise((resolve) => server.close(resolve));
		finish(new Error("superseded"));
		assert.equal((await closed).code, "ERR_SERVER_NOT_RUNNING");
		assert.equal(server.address(), null);
	},
	async error(server) {
		const failure = new Error("unavailable");
		let received;
		server.once("error", (error) => {
			received = error;
		});
		dns.lookup = (_host, _options, done) => done(failure);
		assert.equal(server.listen(0, "service.example"), server);
		assert.equal(received, failure);
		assert.equal(server.address(), null);
	},
	thrownError(server) {
		const failure = new Error("unavailable");
		dns.lookup = () => {
			throw failure;
		};
		assert.throws(
			() => server.listen(0, "service.example"),
			(error) => error === failure,
		);
	},
};

async function main() {
	const selected = process.env.MAL_HTTP_HOSTNAME_CASE;
	const original = dns.lookup;
	for (const name of selected ? [selected] : Object.keys(cases)) {
		try {
			if (name === "system") await systemLookup();
			else
				for (const protocol of [http, https]) await cases[name](protocol.createServer());
		} finally {
			dns.lookup = original;
		}
	}
	console.log("HTTP HOSTNAME PASS");
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
