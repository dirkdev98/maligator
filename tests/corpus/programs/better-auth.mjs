import { betterAuth } from "better-auth";
const a = betterAuth({ secret: "x".repeat(32), emailAndPassword: { enabled: true } });
console.log(typeof a.handler);
