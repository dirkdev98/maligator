import assert from "node:assert/strict";
import dns from "node:dns";

const names = await new Promise((resolve, reject) => {
	dns.reverse("192.0.2.40", (error, addresses) => {
		if (error) reject(error);
		else resolve(addresses);
	});
});
assert.deepEqual(names, ["local-only.test", "other-alias.test"]);
assert.deepEqual(await dns.promises.reverse("2001:db8::40"), ["local-v6.test"]);
console.log("Reverse hosts PASS");
