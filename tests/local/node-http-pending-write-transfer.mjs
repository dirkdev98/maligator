import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";

const bytes = 16 * 1024 * 1024;
const events = [];
let store;
let outgoing;
let expected;
const large = http.createServer((req, res) => {
	outgoing = res;
	const body = Buffer.alloc(bytes + 16, 97).subarray(11, bytes + 11);
	store = body.buffer;
	expected = createHash("sha256")
		.update("prefix")
		.update(body)
		.update("tail")
		.digest("hex");
	res.write("prefix", () => events.push("prefix callback"));
	const accepted = res.write(body, () => events.push("body callback"));
	console.log("large response accepted", accepted, "needs drain", res.writableNeedDrain);
	res.once("drain", () => {
		events.push("drain");
		res.end("tail", () => events.push("end callback"));
	});
});
large.listen(0, "127.0.0.1");
await once(large, "listening");
const request = http.get({ host: "127.0.0.1", port: large.address().port });
const [incoming] = await once(request, "response");
console.log(
	"large response pending",
	outgoing.writableLength > 0,
	events.includes("drain"),
);
store.transfer();
console.log("transferred pending backing", store.byteLength);
const digest = createHash("sha256");
for await (const chunk of incoming) digest.update(chunk);
console.log(
	"large response matched",
	digest.digest("hex") === expected,
	events.join(", "),
);
large.close();
