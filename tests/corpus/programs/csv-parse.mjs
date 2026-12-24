import { parse } from "csv-parse/sync";
console.log(parse("a,b\n1,2", { columns: true }));
