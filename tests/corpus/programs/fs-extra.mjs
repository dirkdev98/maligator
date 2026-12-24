import fs from "fs-extra";
console.log(
	await fs.pathExists("data/a.txt"),
	(await fs.readFile("data/a.txt", "utf8")).trim(),
);
