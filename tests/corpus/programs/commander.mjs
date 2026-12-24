import { Command } from "commander";
const p = new Command().option("-a, --all").argument("<x>");
p.parse(["node", "x", "-a", "y"]);
console.log(p.opts(), p.args);
