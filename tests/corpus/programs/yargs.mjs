import yargs from "yargs";
const { $0, ...parsed } = yargs(["--a", "1", "b"]).parse();
// Node.js runs a script and a compiled program is one itself, so yargs names either.
console.log(parsed, $0 !== "" && process.argv.slice(0, 2).some((name) => name.endsWith($0)));
