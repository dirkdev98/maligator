const assert = require("node:assert/strict");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");

const transport = process.env.AGENT_TLS === "1" ? https : http;
const endpoint = {
	host: transport === https ? "localhost" : "127.0.0.1",
	port: Number(process.env.AGENT_PORT),
};
const origin = transport.globalAgent.getName(endpoint);

function start(agent, extra = {}) {
	let request;
	const response = new Promise((resolve, reject) => {
		request = transport.get({ ...endpoint, ...extra, agent }, resolve);
		request.on("error", reject);
	});
	return { request, response };
}

async function consume(exchange) {
	const res = await exchange.response;
	let text = "";
	await new Promise((resolve, reject) => {
		res.on("data", (chunk) => {
			text += chunk.toString();
		});
		res.on("end", resolve);
		res.on("error", reject);
	});
	await new Promise((resolve) => setImmediate(resolve));
	return text;
}

async function isolation() {
	const first = new transport.Agent({ keepAlive: true });
	const second = new transport.Agent({ keepAlive: true });
	const one = start(first);
	const id = await consume(one);
	let free;
	second.once("free", (socket, options) => {
		free = socket;
		assert.equal(second.getName(options), origin);
	});
	const two = start(second);
	const other = await consume(two);
	assert.notEqual(other, id);
	assert.equal(two.request.reusedSocket, false);
	assert.equal(second.freeSockets[origin][0], free);
	assert.equal(free, two.request.socket);
	assert.equal(first.destroy(), undefined);
	assert.equal(first.freeSockets[origin][0], one.request.socket);
	assert.equal(one.request.socket.destroyed, true);
	await new Promise((resolve) => one.request.socket.once("close", resolve));
	assert.equal(first.totalSocketCount, 0);
	const again = start(second);
	assert.equal(await consume(again), other);
	assert.equal(again.request.reusedSocket, true);
	assert.equal(again.request.socket, free);
	const active = start(first);
	active.request.on("socket", () => first.destroy());
	await assert.rejects(active.response, { code: "ECONNRESET" });
	assert.equal(await consume(start(second)), other);
	second.destroy();
}

async function connecting() {
	const agent = new transport.Agent({ keepAlive: true, keepAliveMsecs: 3100 });
	assert.equal(agent.keepAliveMsecs, 3100);
	let request;
	const response = new Promise((resolve, reject) => {
		request = transport.request({ ...endpoint, agent }, resolve);
		request.once("error", reject);
		assert.equal(request.socket, null);
		request.on("socket", (socket) => {
			assert.ok(socket instanceof net.Socket);
			assert.equal(request.socket, socket);
			assert.equal(agent.sockets[origin][0], socket);
			assert.equal(socket.connecting, true);
			socket.on("connect", () => {
				assert.equal(socket.connecting, false);
				assert.equal(socket.remotePort, endpoint.port);
				request.end();
			});
		});
	});
	const res = await response;
	assert.equal(res.socket, request.socket);
	await consume({ response });
	agent.destroy();
}

async function queue() {
	const agent = new transport.Agent({ keepAlive: true, maxSockets: 1 });
	const a = start(agent);
	const paused = await a.response;
	const b = start(agent);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(b.request.socket, null);
	assert.equal(agent.requests[origin][0], b.request);
	assert.equal(agent.sockets[origin][0], paused.socket);
	assert.equal(agent.freeSockets[origin], undefined);
	const id = await consume(a);
	assert.equal(await consume(b), id);
	assert.equal(b.request.socket, a.request.socket);
	assert.equal(b.request.reusedSocket, false);
	assert.equal(agent.requests[origin], undefined);
	agent.destroy();
}

async function schedule() {
	for (const policy of ["lifo", "fifo"]) {
		const agent = new transport.Agent({
			keepAlive: true,
			scheduling: policy,
			maxSockets: 2,
		});
		const a = start(agent);
		const b = start(agent);
		const first = await consume(a);
		const second = await consume(b);
		assert.notEqual(first, second);
		const next = start(agent);
		assert.equal(await consume(next), policy === "fifo" ? first : second);
		assert.equal(next.request.reusedSocket, true);
		agent.destroy();
	}
}

async function numericName() {
	class NumericAgent extends transport.Agent {
		getName() {
			return "12";
		}
	}
	const agent = new NumericAgent({ keepAlive: true });
	const freed = new Promise((resolve) => agent.once("free", resolve));
	await consume(start(agent));
	assert.deepEqual(agent.freeSockets[12], [await freed]);
	agent.destroy();
}

async function totalLimit() {
	const agent = new transport.Agent({ keepAlive: true, maxTotalSockets: 1 });
	const a = start(agent);
	const b = start(agent, { family: 4 });
	const key = agent.getName({ ...endpoint, family: 4 });
	assert.notEqual(origin, key);
	assert.equal(agent.requests[key][0], b.request);
	const id = await consume(a);
	assert.notEqual(await consume(b), id);
	assert.equal(await consume(start(agent)), id);
	agent.destroy();
}

async function freeLimit() {
	const bounded = new transport.Agent({ keepAlive: true, maxFreeSockets: 1 });
	const one = start(bounded);
	const two = start(bounded);
	await consume(one);
	await consume(two);
	assert.equal(bounded.freeSockets[origin].length, 1);
	assert.equal(bounded.freeSockets[origin][0], one.request.socket);
	bounded.destroy();
}

async function globals() {
	const previous = transport.globalAgent;
	const agent = new transport.Agent({ keepAlive: true });
	transport.globalAgent = agent;
	try {
		const first = start(undefined);
		const id = await consume(first);
		assert.equal(first.request.agent, agent);
		assert.equal(await consume(start(undefined)), id);
		agent.keepAlive = false;
		await consume(start(undefined));
		assert.notEqual(await consume(start(undefined)), id);
	} finally {
		transport.globalAgent = previous;
		agent.destroy();
	}
}

async function activeTimeout() {
	const agent = new transport.Agent({ keepAlive: true, timeout: 50 });
	const slow = start(agent, { path: "/slow" });
	let timedOut = false;
	slow.request.once("timeout", () => {
		timedOut = true;
	});
	await consume(slow);
	assert.ok(timedOut);
	agent.destroy();
}

async function idleTimeout() {
	const agent = new transport.Agent({ keepAlive: true, timeout: 100 });
	const first = start(agent);
	const id = await consume(first);
	const socket = first.request.socket;
	await new Promise((resolve, reject) => {
		const deadline = setTimeout(() => reject(new Error("idle socket stayed open")), 3000);
		socket.once("close", () => {
			clearTimeout(deadline);
			resolve();
		});
	});
	assert.equal(agent.totalSocketCount, 0);
	assert.equal(agent.freeSockets[origin], undefined);
	assert.notEqual(await consume(start(agent)), id);
	agent.destroy();
}

async function fetchPool() {
	const agent = new transport.Agent({ keepAlive: true });
	const url =
		(transport === https ? "https://" : "http://") + endpoint.host + ":" + endpoint.port;
	const fetched = await (await fetch(url)).text();
	await new Promise((resolve) => setImmediate(resolve));
	const nodeId = await consume(start(agent));
	assert.notEqual(nodeId, fetched);
	agent.destroy();
	assert.equal(await (await fetch(url)).text(), fetched);
}

async function names() {
	const agent = new transport.Agent();
	const options = { ...endpoint, localAddress: "127.0.0.1", family: 4 };
	if (transport === http) console.log(agent.getName(options));
	if (transport === https) {
		const tls = {
			servername: "other.example",
			ca: "ca",
			rejectUnauthorized: false,
			pfx: [{ buf: "cert", passphrase: "pass" }],
			sigalgs: "sig",
		};
		const key = agent.getName({ ...options, ...tls });
		assert.equal(key, agent.getName({ ...tls, ...options }));
		for (const field of Object.keys(tls)) {
			assert.notEqual(
				key,
				agent.getName({ ...options, ...tls, [field]: undefined }),
				field,
			);
		}
		const a = new https.Agent({ keepAlive: true });
		const cert = require("node:fs").readFileSync(process.env.NODE_EXTRA_CA_CERTS, "utf8");
		const plain = start(a);
		const id = await consume(plain);
		const pinned = start(a, { ca: cert });
		assert.notEqual(await consume(pinned), id);
		assert.equal(await consume(start(a)), id);
		a.destroy();
	}
}

const cases = {
	fetchPool,
	isolation,
	connecting,
	queue,
	schedule,
	totalLimit,
	freeLimit,
	globals,
	activeTimeout,
	idleTimeout,
	names,
	numericName,
};
cases[process.env.AGENT_CASE]()
	.then(() => console.log("PASS"))
	.catch((error) => {
		console.error(error.stack);
		process.exitCode = 1;
	});
