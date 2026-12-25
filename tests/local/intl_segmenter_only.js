const segmenter = new Intl.Segmenter("en", { granularity: "word" });
const segments = [...segmenter.segment("one two")];
const segmentsPass =
	segments.length === 3 && segments[0].segment === "one" && segments[2].segment === "two";
console.log(`RESULT ${segmentsPass ? 1 : 0}/1`);
