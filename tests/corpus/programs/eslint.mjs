import { Linter } from "eslint";
console.log(
	new Linter().verify("var a", { rules: { "no-unused-vars": 2 } }).map((m) => m.ruleId),
);
