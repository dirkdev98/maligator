import D from "better-sqlite3";
console.log(new D(":memory:").prepare("select 1 a").get());
