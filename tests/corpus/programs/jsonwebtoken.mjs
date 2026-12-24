import { generateKeyPairSync } from "node:crypto";
import jwt from "jsonwebtoken";
const t = jwt.sign({ a: 1 }, "s", { noTimestamp: true });
console.log(t, jwt.verify(t, "s"));
const k = generateKeyPairSync("rsa", { modulusLength: 2048 });
console.log(
	jwt.verify(
		jwt.sign({ b: 1 }, k.privateKey, { algorithm: "RS256", noTimestamp: true }),
		k.publicKey,
	),
);
