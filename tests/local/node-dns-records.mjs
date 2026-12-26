import dgram from "node:dgram";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import { dnsReply, readQuestion, u16, u32 } from "./node-dns-loopback.mjs";

function check(value, message) {
	if (!value) throw new Error(message);
}

function thrown(callback) {
	try {
		callback();
	} catch (error) {
		return error;
	}
	return undefined;
}

function encodeName(name) {
	const parts = [];
	for (const label of name.split(".")) {
		parts.push(label.length, ...Buffer.from(label, "latin1"));
	}
	parts.push(0);
	return parts;
}

function characterStrings(...texts) {
	return texts.flatMap((text) => [text.length, ...Buffer.from(text, "latin1")]);
}

const TYPES = {
	A: 1,
	NS: 2,
	CNAME: 5,
	SOA: 6,
	PTR: 12,
	MX: 15,
	TXT: 16,
	AAAA: 28,
	SRV: 33,
	NAPTR: 35,
	TLSA: 52,
	CAA: 257,
};

// Record data served for each type; every answer's owner name points back at the question.
const ANSWERS = {
	[TYPES.A]: [
		[192, 0, 2, 10],
		[192, 0, 2, 20],
	],
	[TYPES.AAAA]: [
		[0x20, 1, 0x0d, 0xb8, ...Array(11).fill(0), 0x10],
		[0x20, 1, 0x0d, 0xb8, ...Array(11).fill(0), 0x20],
	],
	[TYPES.SRV]: [
		[...u16(0), ...u16(5), ...u16(27017), ...encodeName("a.cluster.test")],
		[...u16(1), ...u16(0), ...u16(27018), ...encodeName("b.cluster.test")],
	],
	[TYPES.TXT]: [
		characterStrings("authSource=admin", "replicaSet=rs0"),
		characterStrings("caf\xe9"),
	],
	[TYPES.MX]: [[...u16(10), ...encodeName("mx1.mail.test")]],
	[TYPES.CNAME]: [encodeName("target.test")],
	[TYPES.NS]: [encodeName("ns1.test"), encodeName("ns2.test")],
	[TYPES.PTR]: [encodeName("host.test")],
	[TYPES.NAPTR]: [
		[
			...u16(100),
			...u16(10),
			...characterStrings("s", "SIP+D2U", ""),
			...encodeName("_sip._udp.test"),
		],
	],
	[TYPES.SOA]: [
		[
			...encodeName("ns1.test"),
			...encodeName("hostmaster.test"),
			...u32(4000000000),
			...u32(7200),
			...u32(3600),
			...u32(1209600),
			...u32(300),
		],
	],
	[TYPES.CAA]: [
		[0, 5, ...Buffer.from("issue"), ...Buffer.from("letsencrypt.org")],
		[128, 5, ...Buffer.from("iodef"), ...Buffer.from("mailto:x@test")],
	],
	[TYPES.TLSA]: [[3, 1, 1, 0xde, 0xad, 0xbe, 0xef]],
};

const RCODES = { "nxdomain.test": 3, "servfail.test": 2, "refused.test": 5 };

function respond(query, forcedRcode) {
	const question = readQuestion(query);
	const { name, type } = question;
	const rcode = forcedRcode ?? RCODES[name] ?? 0;
	const records = rcode === 0 && name !== "nodata.test" ? (ANSWERS[type] ?? []) : [];
	return dnsReply(query, question, records, rcode);
}

function plain(value) {
	return JSON.stringify(value, (key, item) =>
		item instanceof ArrayBuffer
			? Buffer.from(item).toString("hex")
			: item === undefined
				? "<undefined>"
				: item,
	);
}

function errorShape(error) {
	return plain({
		keys: Object.keys(error),
		errno: error.errno,
		code: error.code,
		syscall: error.syscall,
		hostname: error.hostname,
		message: error.message,
	});
}

const server = dgram.createSocket("udp4");
server.on("message", (message, remote) =>
	server.send(respond(message), remote.port, remote.address),
);
await new Promise((resolve) => server.bind(0, "127.0.0.1", resolve));
const address = `127.0.0.1:${server.address().port}`;
const refusers = [];
for (let index = 0; index < 15; index++) {
	const refuser = dgram.createSocket("udp4");
	refuser.on("message", (message, remote) =>
		refuser.send(respond(message, 5), remote.port, remote.address),
	);
	await new Promise((resolve) => refuser.bind(0, "127.0.0.1", resolve));
	refusers.push(refuser);
}
const servers = [
	...refusers.map((socket) => `127.0.0.1:${socket.address().port}`),
	address,
];
dns.setServers(servers);
check(
	JSON.stringify(dns.getServers()) === JSON.stringify(servers),
	"all DNS servers round-trip",
);
const invalidServers = thrown(() => dns.setServers([...servers, "invalid-address"]));
check(
	invalidServers?.code === "ERR_INVALID_IP_ADDRESS",
	"invalid final DNS server rejects the update",
);
check(
	JSON.stringify(dns.getServers()) === JSON.stringify(servers),
	"failed DNS update preserves all servers",
);
dnsPromises.setServers(servers);
check(
	JSON.stringify(dnsPromises.getServers()) === JSON.stringify(servers),
	"promise DNS servers round-trip",
);
const callbackResolve = (method, name, ...options) =>
	new Promise((resolve) =>
		dns[method](name, ...options, (error, result) => resolve(error ?? result)),
	);

const expected = {
	resolveSrv:
		'[{"name":"a.cluster.test","port":27017,"priority":0,"weight":5,"type":"SRV"},{"name":"b.cluster.test","port":27018,"priority":1,"weight":0,"type":"SRV"}]',
	resolveTxt: '[["authSource=admin","replicaSet=rs0"],["café"]]',
	resolveMx: '[{"exchange":"mx1.mail.test","priority":10,"type":"MX"}]',
	resolveCname: '["target.test"]',
	resolveNs: '["ns1.test","ns2.test"]',
	resolvePtr: '["host.test"]',
	resolveNaptr:
		'[{"flags":"s","service":"SIP+D2U","regexp":"","replacement":"_sip._udp.test","order":100,"preference":10,"type":"<undefined>"}]',
	resolveSoa:
		'{"nsname":"ns1.test","hostmaster":"hostmaster.test","serial":4000000000,"refresh":7200,"retry":3600,"expire":1209600,"minttl":300,"type":"<undefined>"}',
	resolveCaa:
		'[{"critical":0,"type":"CAA","issue":"letsencrypt.org"},{"critical":128,"type":"CAA","iodef":"mailto:x@test"}]',
	resolveTlsa: '[{"certUsage":3,"selector":1,"match":1,"data":"deadbeef"}]',
};
check(
	plain(await dnsPromises.resolveSrv("records.test")) === expected.resolveSrv,
	"query reaches the final server beyond the inline snapshot",
);
dns.setServers([address]);
await Promise.all(
	refusers.map((socket) => new Promise((resolve) => socket.close(resolve))),
);
for (const [method, shape] of Object.entries(expected)) {
	const viaCallback = plain(await callbackResolve(method, "records.test"));
	check(viaCallback === shape, `${method}: ${viaCallback}`);
	const viaPromise = plain(await dnsPromises[method]("records.test"));
	check(viaPromise === shape, `promises.${method}: ${viaPromise}`);
}
const rrtype = plain(
	await new Promise((resolve) =>
		dns.resolve("records.test", "MX", (e, r) => resolve(e ?? r)),
	),
);
check(rrtype === expected.resolveMx, `resolve MX: ${rrtype}`);
check(
	plain(await dnsPromises.resolve("records.test", "SRV")) === expected.resolveSrv,
	"promises.resolve SRV",
);

const errors = [
	[
		"resolveSrv",
		"nxdomain.test",
		'{"keys":["errno","code","syscall","hostname"],"errno":"<undefined>","code":"ENOTFOUND","syscall":"querySrv","hostname":"nxdomain.test","message":"querySrv ENOTFOUND nxdomain.test"}',
	],
	[
		"resolveTxt",
		"nodata.test",
		'{"keys":["errno","code","syscall","hostname"],"errno":"<undefined>","code":"ENODATA","syscall":"queryTxt","hostname":"nodata.test","message":"queryTxt ENODATA nodata.test"}',
	],
	[
		"resolveMx",
		"servfail.test",
		'{"keys":["errno","code","syscall","hostname"],"errno":"<undefined>","code":"ESERVFAIL","syscall":"queryMx","hostname":"servfail.test","message":"queryMx ESERVFAIL servfail.test"}',
	],
	[
		"resolveNaptr",
		"refused.test",
		'{"keys":["errno","code","syscall","hostname"],"errno":"<undefined>","code":"EREFUSED","syscall":"queryNaptr","hostname":"refused.test","message":"queryNaptr EREFUSED refused.test"}',
	],
	[
		"resolveSoa",
		"nodata.test",
		'{"keys":["errno","code","syscall","hostname"],"errno":"<undefined>","code":"ENODATA","syscall":"querySoa","hostname":"nodata.test","message":"querySoa ENODATA nodata.test"}',
	],
];
for (const [method, name, shape] of errors) {
	const viaCallback = errorShape(await callbackResolve(method, name));
	check(viaCallback === shape, `${method} ${name}: ${viaCallback}`);
	const viaPromise = await dnsPromises[method](name).then(
		() => "resolved",
		(error) => errorShape(error),
	);
	check(viaPromise === shape, `promises.${method} ${name}: ${viaPromise}`);
}

const resolver = new dns.Resolver();
const promiseResolver = new dnsPromises.Resolver();
const alternateServers = [];
const ipv6ReverseSuffix = `${"0.".repeat(23)}8.b.d.0.1.0.0.2.ip6.arpa`;
for (const [serverIndex, owner] of [resolver, promiseResolver].entries()) {
	const alternate = dgram.createSocket("udp4");
	const records = new Map([
		[TYPES.A, [[192, 0, 2, 30 + serverIndex]]],
		[TYPES.AAAA, [[0x20, 1, 0x0d, 0xb8, ...Array(11).fill(0), 0x30 + serverIndex]]],
		[TYPES.PTR, [encodeName(`resolver-${serverIndex}.test`)]],
	]);
	const answeredPtr = ["40.2.0.192.in-addr.arpa", `1.${ipv6ReverseSuffix}`][serverIndex];
	const withheldPtr = ["41.2.0.192.in-addr.arpa", `2.${ipv6ReverseSuffix}`][serverIndex];
	let cancelOnArrival = true;
	alternate.on("message", (query, remote) => {
		const question = readQuestion(query);
		if (question.type === TYPES.PTR && question.name === withheldPtr) {
			if (cancelOnArrival) {
				cancelOnArrival = false;
				owner.cancel();
			}
			return;
		}
		const answer =
			question.type === TYPES.PTR && question.name !== answeredPtr
				? []
				: (records.get(question.type) ?? []);
		alternate.send(dnsReply(query, question, answer), remote.port, remote.address);
	});
	await new Promise((resolve) => alternate.bind(0, "127.0.0.1", resolve));
	alternateServers.push(alternate);
	owner.setServers([`127.0.0.1:${alternate.address().port}`]);
}
check(plain(dns.getServers()) === plain([address]), "module servers remain independent");
for (const [index, owner] of [resolver, promiseResolver].entries()) {
	check(
		plain(owner.getServers()) ===
			plain([`127.0.0.1:${alternateServers[index].address().port}`]),
		`Resolver ${index} keeps its own server`,
	);
}
const firstModuleServers = dns.getServers();
const previousPromiseResolve4 = dnsPromises.resolve4;
dnsPromises.setServers(promiseResolver.getServers());
check(
	plain(await callbackResolve("resolve4", "records.test")) ===
		'["192.0.2.10","192.0.2.20"]',
	"the promise setter leaves the callback resolver bound to its server",
);
check(
	plain(await dnsPromises.resolve4("records.test")) === '["192.0.2.31"]',
	"the promise setter rebinds promise queries",
);
check(
	plain(await previousPromiseResolve4("records.test")) === '["192.0.2.10","192.0.2.20"]',
	"an extracted promise query retains its server",
);
dns.setServers(resolver.getServers());
check(
	plain(await dnsPromises.resolve4("records.test")) === '["192.0.2.30"]',
	"the callback setter rebinds promise queries",
);
dns.setServers(firstModuleServers);
check(
	plain(
		await new Promise((resolve) =>
			resolver.reverse("192.0.2.40", (error, value) => resolve(error ?? value)),
		),
	) === '["resolver-0.test"]',
	"callback PTR uses its resolver",
);
check(
	plain(await promiseResolver.reverse("2001:db8::1")) === '["resolver-1.test"]',
	"promise IPv6 PTR uses its resolver",
);
const pendingReverse = [
	new Promise((resolve) =>
		resolver.reverse("192.0.2.41", (error) => resolve(error?.code)),
	),
	promiseResolver.reverse("2001:db8::2").catch((error) => error.code),
];
const reverseErrors = plain(await Promise.all(pendingReverse));
check(
	reverseErrors === '["ECANCELLED","ECANCELLED"]',
	`PTR cancellation: ${reverseErrors}`,
);
for (const [type, method, addresses] of [
	["A", "resolve4", ["192.0.2.10", "192.0.2.20"]],
	["AAAA", "resolve6", ["2001:db8::10", "2001:db8::20"]],
]) {
	const hostname = "records.test";
	const ttl = { ttl: true };
	const withTtl = addresses.map((ip, index) => ({ address: ip, ttl: 60 + index }));
	check(
		plain(await callbackResolve(method, hostname, ttl)) === plain(withTtl),
		`callback ${type} TTL`,
	);
	check(
		plain(await dnsPromises[method](hostname, ttl)) === plain(withTtl),
		`promise ${type} TTL`,
	);
	check(
		plain(
			await new Promise((resolve) =>
				resolver.resolve(hostname, type, (error, result) => resolve(error ?? result)),
			),
		) === plain([type === "A" ? "192.0.2.30" : "2001:db8::30"]),
		`Resolver ${type}`,
	);
	check(
		plain(await promiseResolver.resolve(hostname, type)) ===
			plain([type === "A" ? "192.0.2.31" : "2001:db8::31"]),
		`promise Resolver ${type}`,
	);
}
check(
	plain(await callbackResolve("resolve", "records.test")) ===
		'["192.0.2.10","192.0.2.20"]',
	"callback resolve defaults to A",
);
check(
	(await dnsPromises.resolve4("nxdomain.test").catch((error) => error.code)) ===
		"ENOTFOUND",
	"A preserves the DNS result code",
);
check(
	(await dnsPromises.resolve6("nodata.test").catch((error) => error.code)) === "ENODATA",
	"AAAA distinguishes an empty answer",
);
check(
	typeof resolver.resolveSrv === "function" &&
		typeof promiseResolver.resolveCaa === "function",
	"Resolver methods",
);

const nameType = thrown(() => dns.resolveSrv(1, () => {}));
check(
	nameType?.code === "ERR_INVALID_ARG_TYPE" &&
		nameType.message.startsWith('The "name" argument'),
	"name type",
);
check(
	thrown(() => dns.resolveTxt("x"))?.code === "ERR_INVALID_ARG_TYPE",
	"missing callback",
);
const rrtypeType = thrown(() => dns.resolve("x", 5, () => {}));
check(
	rrtypeType?.message ===
		'The "rrtype" argument must be of type string. Received type number (5)',
	"rrtype type",
);
check(
	thrown(() => dns.resolve("x", undefined, () => {}))?.code === "ERR_INVALID_ARG_TYPE",
	"undefined rrtype",
);
check(
	thrown(() => dnsPromises.resolve("x", 5))?.code === "ERR_INVALID_ARG_TYPE",
	"promise rrtype type",
);
check(
	thrown(() => dns.resolve("x", "BOGUS", () => {}))?.code === "ERR_INVALID_ARG_VALUE",
	"unknown rrtype",
);

for (const alternate of alternateServers) alternate.close();
server.close();

// A reply must echo the query's id, QR bit and question; a datagram that only guesses
// the id must not answer it. The resolver keeps waiting for the genuine reply.
function forged(query, change) {
	// Forged records differ from the genuine ones, so accepting them is observable.
	const genuine = ANSWERS[TYPES.MX];
	ANSWERS[TYPES.MX] = [[...u16(1), ...encodeName("evil.test")]];
	const reply = respond(query);
	ANSWERS[TYPES.MX] = genuine;
	const forgedReply = Buffer.from(reply);
	if (change === "name") forgedReply[13] ^= 0x01;
	else if (change === "type") forgedReply[reply.indexOf(0, 12) + 2] ^= 0x01;
	else if (change === "query") forgedReply[2] &= 0x7f;
	else forgedReply.writeUInt16BE(0, 4);
	return forgedReply;
}
for (const change of ["name", "type", "query", "count"]) {
	const spoofer = dgram.createSocket("udp4");
	let open = true;
	spoofer.on("message", (message, remote) => {
		spoofer.send(forged(message, change), remote.port, remote.address);
		setTimeout(() => {
			if (open) spoofer.send(respond(message), remote.port, remote.address);
		}, 20);
	});
	await new Promise((resolve) => spoofer.bind(0, "127.0.0.1", resolve));
	dns.setServers([`127.0.0.1:${spoofer.address().port}`]);
	// A reply without exactly one question is malformed rather than foreign, as in c-ares.
	const answer = await dnsPromises
		.resolveMx("records.test")
		.then(plain, (error) => error.code);
	const wanted = change === "count" ? "EBADRESP" : expected.resolveMx;
	check(answer === wanted, `forged ${change} reply: ${answer}`);
	open = false;
	await new Promise((resolve) => spoofer.close(resolve));
}
const upper = dgram.createSocket("udp4");
upper.on("message", (message, remote) => {
	const reply = respond(message);
	for (let index = 12; reply[index] !== 0; index++)
		if (reply[index] >= 0x61 && reply[index] <= 0x7a) reply[index] -= 0x20;
	upper.send(reply, remote.port, remote.address);
});
await new Promise((resolve) => upper.bind(0, "127.0.0.1", resolve));
dns.setServers([`127.0.0.1:${upper.address().port}`]);
const upperAnswer = plain(await dnsPromises.resolveMx("records.test"));
check(upperAnswer === expected.resolveMx, `case-folded question: ${upperAnswer}`);
await new Promise((resolve) => upper.close(resolve));

// A name holding U+0000 must not resolve as the text before it.
function nullByteError(run, code, message) {
	let thrown;
	try {
		run();
	} catch (error) {
		thrown = error;
	}
	check(
		thrown?.code === code && (message === undefined || thrown.message === message),
		`${code}: ${thrown?.message}`,
	);
}
nullByteError(
	() => dns.lookup("localhost\0.example.invalid", () => {}),
	"ERR_INVALID_ARG_VALUE",
	"The argument 'hostname' must be a string without null bytes. Received 'localhost\\x00.example.invalid'",
);
nullByteError(
	() => dnsPromises.lookup("localhost\0.example.invalid"),
	"ERR_INVALID_ARG_VALUE",
	"The argument 'hostname' must be a string without null bytes. Received 'localhost\\x00.example.invalid'",
);
nullByteError(
	() => dns.lookupService("127.0.0.1\0x", 80, () => {}),
	"ERR_INVALID_ARG_VALUE",
	"The argument 'address' is invalid. Received '127.0.0.1\\x00x'",
);
nullByteError(
	() => dns.lookup(`${"a'b\"c".repeat(30)}\0\n\u0085\ud800`, () => {}),
	"ERR_INVALID_ARG_VALUE",
	`The argument 'hostname' must be a string without null bytes. Received \`${"a'b\"c".repeat(25)}a'...`,
);
nullByteError(() => dns.setServers(["127.0.0.1\0x"]), "ERR_INVALID_IP_ADDRESS");

console.log("node-dns-records PASS");
