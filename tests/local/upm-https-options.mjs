import https from "node:https";
const constraints = [
	"servername",
	"rejectUnauthorized",
	"checkServerIdentity",
	"pfx",
	"minVersion",
	"maxVersion",
	"ciphers",
	"secureContext",
	"secureOptions",
	"ALPNProtocols",
	"createConnection",
	"psk",
	"pskCallback",
	"sessionIdContext",
];
let passed = 0,
	total = 0;
for (const name of constraints) {
	for (const agent of [false, true]) {
		total++;
		try {
			if (agent) new https.Agent({ [name]: "unsupported" });
			else https.request({ hostname: "localhost", [name]: "unsupported" });
			console.log("FAIL: ignored " + name);
		} catch (error) {
			if (error.message.includes(name)) {
				passed++;
			} else console.log("FAIL: unexpected " + error.message);
		}
	}
}
const agent = new https.Agent();
agent.options.rejectUnauthorized = false;
total++;
try {
	https.request({ hostname: "localhost", agent });
	console.log("FAIL: ignored mutated trust policy");
} catch (error) {
	if (error.message.includes("rejectUnauthorized")) passed++;
}
total++;
try {
	https.request({ hostname: "localhost", agent: {} });
	console.log("FAIL: invalid agent accepted");
} catch (error) {
	if (error.code === "ERR_INVALID_ARG_TYPE") passed++;
}
console.log("RESULT " + passed + "/" + total);
