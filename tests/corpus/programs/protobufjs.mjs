import p from "protobufjs";
const r = p.parse('syntax="proto3"; message M { string a=1; int32 b=2; }').root;
const M = r.lookupType("M");
console.log(M.toObject(M.decode(M.encode({ a: "x", b: 3 }).finish())));
