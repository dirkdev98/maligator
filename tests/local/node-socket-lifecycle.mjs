// Socket lifecycle as HTTP clients observe it: the order of end, finish and close for
// either side ending or destroying, writes refused after end or destroy, and the
// servername a tls.connect socket reports. Each peer logs separately, so the
// interleaving of the two cannot reorder output.
import * as net from "node:net";
import * as tls from "node:tls";

const CA = `-----BEGIN CERTIFICATE-----
MIIDHzCCAgegAwIBAgIULVaV44pPF1s2X4nIQVnkQ4gncQwwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MDcyNzIwMTQwNVoXDTM2MDcy
NDIwMTQwNVowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAugrG62LEZPIE0jvdNCQ1ewHN//t5XP1N8Nf9Bgepdbme
KUi/GbyQsMFYWaPPjLB4iEYPYFfBJ+HL4F3bYB37623e7027OYapo5hMiGwGHBGY
+HeFWaii1dMQWZ4FG+UZ0BXik+xR/InI/4vVCsU3c203WIGS89TrQ//6cnOmAsVZ
NXMBBIEA4sQybe7Np9BF6cnBirSqVySZm2sQv9X5l46lmGP3fgN9qdkj8hHmFms4
7NroYeuMonSkVbYKBiSCLNX6eU/P28mnWrX0tA+CNVnl6+mEAjlRJWye3dHlaPZa
hix9ygVOI39yHP/JvsCbT+Lf/QFHq/w2uhrb1By/EQIDAQABo2kwZzAdBgNVHQ4E
FgQUTmWkC3KciaaTX/Ixp1nQ1h71T1MwHwYDVR0jBBgwFoAUTmWkC3KciaaTX/Ix
p1nQ1h71T1MwDwYDVR0TAQH/BAUwAwEB/zAUBgNVHREEDTALgglsb2NhbGhvc3Qw
DQYJKoZIhvcNAQELBQADggEBAJvXM3BD+2roJIkg92dS3OzvtH1Y66ELLOsILjiT
Ezbx5bV5nc1yjybIhLU3eMuyarvXN/iwwKXbx6I4YrrIr7W35ZqlKWCiFJS4nivz
8M3t/RFX47gg6iclZs1DuvueWvwdrNU03UHxZ+gQYY6E86eTgpAXYSgJS2nGZqA2
QYSmRKz42+wFRwP1BftXt09ir5FmYbf4txAZDk7gj3XeiYk3g4+gNDHlCnYOMU6X
rpnz81gR4MniuDNqNTI+o6G0E7pPoCrMg9gxvztk62aecuNiM+sAh1FZeOgWcSuQ
pDa8gW5gZetuCUL0n2D7cqbUBMXAQhhzrXMTAHHTXawHiNs=
-----END CERTIFICATE-----
`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIDPTCCAiWgAwIBAgIUAKMihiwk4GFZURFNOuv3qe1ercswDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MDcyNzIwMjExNloXDTM2MDcy
NDIwMjExNlowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEA0C5Nflog96InamL2eDzDqN7nwP+t/RXYmYaHMyteqfQ9
3XQthDJV83CVyOeKKZVdk33Xvz6iAJemAFX1A5O+tUqVSwHnzm485Vl9ft+7zjaf
mZW+Lzl/jELfyzRfgt1BfoRn4cXHW15OWmIxBHYdPp4F22dXYNTeJAkpJrqbA4Xh
3MnLP9VjNKrR2EQoO8lfzRrfAM1edJvA/JJ3K/Fz6GE75MqU/ledAZse6loMuD+F
B3kETySVFbwweEa3zkDnCaSI26YLDP155Dhnrz0E0O0RFmq5nhAZqrINa319eyp/
h4MrMpxgk/4OtK2oF4SvbjhUNhSlqZPd/QCDI2O0XQIDAQABo4GGMIGDMBQGA1Ud
EQQNMAuCCWxvY2FsaG9zdDAJBgNVHRMEAjAAMAsGA1UdDwQEAwIFoDATBgNVHSUE
DDAKBggrBgEFBQcDATAdBgNVHQ4EFgQU2k6PyDIyt5yUfedSSssAZ3eJb9owHwYD
VR0jBBgwFoAUTmWkC3KciaaTX/Ixp1nQ1h71T1MwDQYJKoZIhvcNAQELBQADggEB
ALPzLUWd9J7f86BOo3GI1j+E38rKZ+YDPLFjs7TdHwCfc12yLHfnybvr+0N8WLpI
qodjDGwti/qkDe5ury8dfzrrDK+gtjWyY3e4rLTnARbrHgVvNsU7W8l9Z/Ym6RxJ
tvV4iYTf+s5JxFG5SjDi9AemnB+v9FPlTJtOla2PY3jdSShEZ16h3FfvVffzFnuh
EJ5JoUudcwMdL7Q5zJs9a4uSegyNDbC3EoyvJtu8Fiho5F1YuPg5kcDbsHFqP7vR
pCkYDc5++7/RNlsknlCo5aTDChq8Wg/WsM//3lVsIsDd4nvQsKEzR+j0Hk1Z4062
hcwKmXmF37fwjB2/JO/0WU8=
-----END CERTIFICATE-----
`;
const KEY = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDQLk1+WiD3oidq
YvZ4PMOo3ufA/639FdiZhoczK16p9D3ddC2EMlXzcJXI54oplV2Tfde/PqIAl6YA
VfUDk761SpVLAefObjzlWX1+37vONp+Zlb4vOX+MQt/LNF+C3UF+hGfhxcdbXk5a
YjEEdh0+ngXbZ1dg1N4kCSkmupsDheHcycs/1WM0qtHYRCg7yV/NGt8AzV50m8D8
kncr8XPoYTvkypT+V50Bmx7qWgy4P4UHeQRPJJUVvDB4RrfOQOcJpIjbpgsM/Xnk
OGevPQTQ7REWarmeEBmqsg1rfX17Kn+HgysynGCT/g60ragXhK9uOFQ2FKWpk939
AIMjY7RdAgMBAAECggEALu2FG/qqrE/CBVYWG7AM5hQLV4L7QE4Mo70C3JrF7ddI
G9PMz9w96lDCfwWMrEeGjtEjEXIHuEz3B2PZBauoJXtQ0JX3IF5SvVuRMciy7+75
xrgN5VzXfvFzO74MWrZQBXpI5Yi9IgBN9stkI86RVJRwGw9+T65kfeiPvXJ6r431
qI0P3J7XGorDP3xaSpQG98C6pFA6/rxHbQGdAfsQhpfyYCIAs3kWmeutiluc8jCi
1m5FFhBnnTeOeOo0kf6knxMhv+67q6X6usl/fkGo9lZaDdLvq1scwx/3cENMsYZg
oGnnQ9De9CSx/PFjkRNwASJLp9cURAKbMlYyN2rH0QKBgQD/hOIvaV/PAJWJvcoT
tU2gAnL8f1+kA80Lmldt4acTjxhXcJHSs7H63D0iVnvrbw9s39EJxOql8xDKRy7z
GX1YRBJl6bNfljNi16LxPAt3Guj1f9gk9soJ3jlXjvJNfwhb9sZLQoBghev7hXhD
ebl6GKUeVmYMAGIQy5huPsADbQKBgQDQkpw594TPrEf0RIF1Ff5VH/K7tdznQePK
UyHjTMajx8SlL5J59l1AHimJtKEN65TiwovQpqDI+KuwxBajUJIKBsUL9AgwrOz9
8sgrh5UV2Vf5z8h+lJI7YEa+ArkikSHazl7u5/MXYiRjljh9h/1vFt3B6aIc9m9K
+mPbWfrusQKBgQCj5WODz85ho9lHWdJlo9SfvxJsfXMmbD24pI5R7/zQIegWJiGT
CiouY9hezyR7VmiJiGK4JnPwcCGj7dbincX1uOwoLKgetuRNEU31+HLOOheVaSSG
STo87CrRy+IF7Wa6Pmbg3U4lG6HLWshSV6Ct/WLkO70HE7PTXBRxGpTlXQKBgGqI
F+e7t0hjlLT9MKpfO3K7SL373AL6sqCq6YoxstwAsz40GDrXTTXssga2DfUQORHB
kKxYD5PW/8rfvThZdN5OKuM6F9zU1o+3K+qf69QnGTptmNiehjpxqHBw76LqQkKC
Whbovk9ZP4DmP6BOj3HoWggrjzP/40SGs+5b/UFhAoGBAJXCBc5UmpvVUJPT/m63
ktYxaqcxn0QiVpnsM/Zug7Gc0PHU4EalsrOEfjXf4b4aHPbXLIvS3/9F2+ej5wwy
jHkmY8jH2C/sOc+wbUincCUcOfHQDn6Dr8iKenKiSSEBLtfcrBdLDvpcz0KbwRTk
Z29mJJ2qyw8fQwtM1g8cNba/
-----END PRIVATE KEY-----
`;

function state(socket) {
	return `destroyed=${socket.destroyed} readyState=${socket.readyState} writable=${socket.writable} readable=${socket.readable} writableEnded=${socket.writableEnded} writableFinished=${socket.writableFinished} readableEnded=${socket.readableEnded}`;
}

function watch(log, label, socket) {
	for (const name of ["end", "finish", "close", "error"]) {
		socket.on(name, (arg) => {
			const extra =
				name === "error"
					? ` ${arg.code ?? arg.message}`
					: name === "close"
						? ` hadError=${arg}`
						: "";
			log.push(`${label} ${name}${extra} ${state(socket)}`);
		});
	}
	socket.resume();
}

async function listen(secure, onSocket) {
	const server = secure
		? tls.createServer({ key: KEY, cert: CERT }, onSocket)
		: net.createServer(onSocket);
	server.listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	return server;
}

function connect(secure, port) {
	return secure
		? tls.connect({ port, host: "127.0.0.1", ca: CA, servername: "localhost" })
		: net.connect({ port, host: "127.0.0.1" });
}

// Both peers exchange a message first, so each side's handshake is complete before
// the scenario acts.
async function closeOrder(name, secure, act) {
	const serverLog = [];
	const clientLog = [];
	let pending = 2;
	let done;
	const finished = new Promise((resolve) => (done = resolve));
	const settle = () => {
		if (--pending === 0) done();
	};
	const server = await listen(secure, (socket) => {
		watch(serverLog, "server", socket);
		socket.on("close", settle);
		socket.once("data", () => {
			socket.write("ok");
			act.server?.(socket);
		});
	});
	const client = connect(secure, server.address().port);
	watch(clientLog, "client", client);
	client.on("close", settle);
	client.once(secure ? "secureConnect" : "connect", () => client.write("hi"));
	client.once("data", () => act.client?.(client));
	await finished;
	server.close();
	console.log(`-- ${secure ? "tls" : "net"} ${name}`);
	for (const line of [...clientLog, ...serverLog]) console.log(line);
}

const big = () => Buffer.alloc(1 << 20, 97);
const closeScenarios = [
	["client end", { client: (c) => c.end() }],
	["server end", { server: (s) => s.end() }],
	["client destroy", { client: (c) => c.destroy() }],
	["client destroy(err)", { client: (c) => c.destroy(new Error("boom")) }],
	["server destroy", { server: (s) => s.destroy() }],
	["client pending write then end", { client: (c) => c.end(big()) }],
	["server pending write then end", { server: (s) => s.end(big()) }],
];

async function refusedWrite(name, secure, act) {
	const log = [];
	const server = await listen(secure, (socket) => {
		socket.on("error", () => {});
		socket.once("data", () => socket.write("ok"));
		socket.resume();
	});
	const client = connect(secure, server.address().port);
	const view = () =>
		`destroyed=${client.destroyed} writable=${client.writable} writableEnded=${client.writableEnded}`;
	client.on("error", (error) =>
		log.push(`error ${error.code} ${error.message} ${view()}`),
	);
	client.on("finish", () => log.push(`finish ${view()}`));
	await new Promise((resolve) => {
		client.once(secure ? "secureConnect" : "connect", () => client.write("hi"));
		client.once("data", () => {
			const returned = act(client, (error) =>
				log.push(`callback ${error?.code} ${view()}`),
			);
			log.push(`returned ${returned} ${view()}`);
			setTimeout(() => client.destroy(), 100);
		});
		client.on("close", (hadError) => {
			log.push(`close hadError=${hadError} ${view()}`);
			resolve();
		});
	});
	server.close();
	console.log(`-- ${secure ? "tls" : "net"} ${name}`);
	for (const line of log) console.log(line);
}

const refusedScenarios = [
	["write after end", (c, callback) => (c.end(), c.write("x", callback))],
	["write after destroy", (c, callback) => (c.destroy(), c.write("x", callback))],
	[
		"end(chunk) after destroy",
		(c, callback) => (c.destroy(), c.end("x", callback) === c),
	],
	["end(chunk) after end", (c, callback) => (c.end(), c.end("x", callback) === c)],
	["end(callback) after destroy", (c, callback) => (c.destroy(), c.end(callback) === c)],
];

// A socket written once it has closed, as a handler finishing late does, refuses the
// write without throwing.
async function writeAfterClose(secure) {
	const log = [];
	let written;
	const server = await listen(secure, (socket) => {
		socket.on("error", (error) => log.push(`error ${error.code}`));
		socket.on("close", () =>
			setTimeout(() => {
				const returned = socket.write("x", (error) => {
					log.push(`callback ${error?.code}`);
					written();
				});
				log.push(`returned ${returned} destroyed=${socket.destroyed}`);
			}, 10),
		);
		socket.resume();
	});
	await new Promise((resolve) => {
		written = resolve;
		const client = connect(secure, server.address().port);
		client.once(secure ? "secureConnect" : "connect", () => client.end());
		client.resume();
	});
	server.close();
	console.log(`-- ${secure ? "tls" : "net"} write after close`);
	for (const line of log) console.log(line);
}

async function servernames() {
	const lookup = (host, options, callback) =>
		options.all
			? callback(null, [{ address: "127.0.0.1", family: 4 }])
			: callback(null, "127.0.0.1", 4);
	const server = await listen(true, (socket) => {
		console.log(`server servername=${JSON.stringify(socket.servername)}`);
		socket.end();
	});
	const port = server.address().port;
	const cases = [
		["servername option", { servername: "localhost", host: "127.0.0.1", ca: CA }],
		["host name", { host: "localhost", ca: CA }],
		["ip host", { host: "127.0.0.1", rejectUnauthorized: false }],
		["resolved host", { host: "app.test", rejectUnauthorized: false, lookup }],
		["empty servername", { host: "localhost", ca: CA, servername: "" }],
	];
	console.log("-- tls servername");
	for (const [name, options] of cases) {
		const socket = tls.connect({ port, ...options });
		const own = Object.hasOwn(socket, "servername");
		console.log(
			`${name} created servername=${JSON.stringify(socket.servername)} own=${own}`,
		);
		socket.on("secureConnect", () =>
			console.log(
				`${name} secureConnect servername=${JSON.stringify(socket.servername)}`,
			),
		);
		socket.resume();
		await new Promise((resolve) => socket.on("close", resolve));
	}
	server.close();
}

for (const secure of [false, true]) {
	for (const [name, act] of closeScenarios) await closeOrder(name, secure, act);
	for (const [name, act] of refusedScenarios) await refusedWrite(name, secure, act);
	await writeAfterClose(secure);
}
await servernames();
