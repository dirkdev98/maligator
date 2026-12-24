import * as jose from "jose";
const k = new TextEncoder().encode("0123456789abcdef0123456789abcdef");
const t = await new jose.SignJWT({ a: 1 }).setProtectedHeader({ alg: "HS256" }).sign(k);
console.log((await jose.jwtVerify(t, k)).payload);
const p = await jose.generateKeyPair("RS256");
const u = await new jose.SignJWT({ b: 1 })
	.setProtectedHeader({ alg: "RS256" })
	.sign(p.privateKey);
console.log((await jose.jwtVerify(u, p.publicKey)).payload);
