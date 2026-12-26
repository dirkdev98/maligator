var Kind;
(function (Kind) {
	Kind[(Kind["A"] = 0)] = "A";
	Kind[(Kind["B"] = 1)] = "B";
})(Kind || (Kind = {}));
const Same = Kind;
const run = (text) => eval(text);
const seen = [run("Same.B + Kind[0]"), run("Same === Kind")];
run("Kind.B = 7");
seen.push(Kind.B, Same.B);
run("Kind = { A: 'other' }");
seen.push(Kind.A, Same.A, Kind.B);
console.log(JSON.stringify(seen));
