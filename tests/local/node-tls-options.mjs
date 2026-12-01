import { connect } from "node:tls";

const results = [];
function check(name, ok) {
	results.push([name, !!ok]);
}

function refusal(options) {
	try {
		connect({ socket: {}, servername: "localhost", ...options });
		return null;
	} catch (error) {
		return String(error && error.message);
	}
}

for (const option of ["pfx", "minVersion", "ciphers"]) {
	const message = refusal({ [option]: "x" });
	check(`${option} is refused`, message !== null && message.includes(option));
}

check(
	"a multi-protocol ALPN list is refused",
	(refusal({ ALPNProtocols: ["h2", "http/1.1"] }) ?? "").includes("ALPNProtocols"),
);
check(
	"a non-string ALPN entry is refused",
	(refusal({ ALPNProtocols: [42] }) ?? "").includes("ALPNProtocols"),
);
check(
	"an empty ALPN entry is refused",
	(refusal({ ALPNProtocols: [""] }) ?? "").includes("ALPNProtocols"),
);
check(
	"an ALPN buffer is refused",
	(refusal({ ALPNProtocols: new Uint8Array([1, 2]) }) ?? "").includes("ALPNProtocols"),
);

check(
	"a non-boolean rejectUnauthorized is refused",
	(refusal({ rejectUnauthorized: "yes" }) ?? "").includes("rejectUnauthorized"),
);

const postgres = refusal({ ALPNProtocols: ["postgresql"], rejectUnauthorized: false });
check(
	"the postgresql ALPN shape passes validation",
	postgres !== null && postgres.includes("Failed to start TLS"),
);
const plain = refusal({ ca: "-----BEGIN CERTIFICATE-----\n" });
check(
	"a verified connection with a ca passes validation",
	plain !== null && plain.includes("Failed to start TLS"),
);

const passed = results.filter(([, ok]) => ok).length;
for (const [name, ok] of results) if (!ok) console.log(`FAIL ${name}`);
console.log(`RESULT ${passed}/${results.length}`);
