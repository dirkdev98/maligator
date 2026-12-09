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
	"a non-string ALPN entry is refused",
	(refusal({ ALPNProtocols: [42] }) ?? "").includes("ALPNProtocols"),
);
check(
	"an empty ALPN entry is refused",
	(refusal({ ALPNProtocols: [""] }) ?? "").includes("ALPNProtocols"),
);
check(
	"a malformed ALPN wire buffer is refused",
	(refusal({ ALPNProtocols: new Uint8Array([3, 104]) }) ?? "").includes("ALPNProtocols"),
);

check(
	"a non-boolean rejectUnauthorized is refused",
	(refusal({ rejectUnauthorized: "yes" }) ?? "").includes("rejectUnauthorized"),
);

for (const [label, protocols] of [
	["a single protocol", ["postgresql"]],
	["a protocol list", ["h2", "http/1.1"]],
	["a wire-format buffer", Buffer.from("\x02h2\x08http/1.1", "latin1")],
	["a list of buffers", [Buffer.from("h2"), new Uint8Array([104, 51])]],
]) {
	const message = refusal({ ALPNProtocols: protocols, rejectUnauthorized: false });
	check(
		`${label} passes ALPN validation`,
		message !== null && message.includes("Failed to start TLS"),
	);
}
const plain = refusal({ ca: "-----BEGIN CERTIFICATE-----\n" });
check(
	"a verified connection with a ca passes validation",
	plain !== null && plain.includes("Failed to start TLS"),
);

const passed = results.filter(([, ok]) => ok).length;
for (const [name, ok] of results) if (!ok) console.log(`FAIL ${name}`);
console.log(`RESULT ${passed}/${results.length}`);
