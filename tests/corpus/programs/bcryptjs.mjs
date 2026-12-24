import b from "bcryptjs";
console.log(b.compareSync("a", b.hashSync("a", 4)));
