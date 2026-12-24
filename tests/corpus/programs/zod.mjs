import { z } from "zod";
const s = z.object({ a: z.string().min(2), b: z.number().optional() });
console.log(
	s.safeParse({ a: "x" }).error?.issues.map((i) => i.code),
	s.parse({ a: "xx" }),
);
