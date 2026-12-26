// The functions that fill enums assign, so a setter under a member's name sees them do it.
const seen = [];
Object.defineProperty(Object.prototype, "Watched", {
	configurable: true,
	set(value) {
		seen.push(value, typeof Kind, Object.keys(this).length);
	},
});
var Kind;
(function (Kind) {
	Kind[(Kind["First"] = 0)] = "First";
	Kind[(Kind["Watched"] = 1)] = "Watched";
})(Kind || (Kind = {}));
var Other = ((Other2) => {
	Other2["Watched"] = "text";
	return Other2;
})(Other || {});
delete Object.prototype.Watched;
const read = () => [Kind.First, Kind.Watched, Kind[1], Other.Watched];
console.log(JSON.stringify([seen, Kind, Other, read()]));
