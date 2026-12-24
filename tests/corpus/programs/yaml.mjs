import YAML from "yaml";
console.log(YAML.parse("a:\n  - 1\n  - b: c"), YAML.stringify({ a: [1] }));
