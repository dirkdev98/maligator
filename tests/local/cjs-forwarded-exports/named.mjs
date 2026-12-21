import forwarded, {
	cycleOnly,
	fromBabel,
	fromLegacy,
	late,
} from "fixture-forwarded-exports";

console.log(cycleOnly, fromBabel, fromLegacy, late, forwarded.undetected);
forwarded.late = "changed";
console.log(late, forwarded.late);
