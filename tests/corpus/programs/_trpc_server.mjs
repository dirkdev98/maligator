import { initTRPC } from "@trpc/server";
const t = initTRPC.create();
const r = t.router({ a: t.procedure.query(() => 1) });
console.log(await t.createCallerFactory(r)({}).a());
