import { marked } from "marked";
import { parse } from "yaml";

const frontMatter = `title: The Lantern Coast
author: Mira Vale
edition: 3
tags: [travel, tides]
`;
const sections = [];
for (let i = 1; i <= 420; i++) {
	sections.push(`## Stop ${i} on the Lantern Coast

Mira noted the **evening tide** and an *unusually bright moon* beside the harbor.
Read the [harbor guide](https://example.com/harbor/${i}) and run \`tides --next\`
before taking the path toward the old bell tower.

- Pack the lantern
  - Check the wick
  - Count the spare matches
- Follow the blue trail markers

\`\`\`text
station=${i}
forecast=clear
\`\`\`

| Landmark | Distance |
| :------- | -------: |
| Bell tower | 2 km |
| North jetty | 4 km |

> The keeper leaves the west gate open at dawn.
> Bring the map back before the tide turns.

`);
}

const document = `---\n${frontMatter}---\n# The Lantern Coast\n\n${sections.join("")}`;
const frontMatterEnd = document.indexOf("\n---\n", 4);
const body = document.slice(frontMatterEnd + 5);
const iterations = Number(process.argv[2] ?? 20);
let hash = 0x811c9dc5;
let metadata;
for (let i = 0; i < iterations; i++) {
	metadata = parse(document.slice(4, frontMatterEnd));
	const html = marked.parse(body);
	for (let j = 0; j < html.length; j++) {
		hash = Math.imul(hash ^ html.charCodeAt(j), 0x01000193);
	}
}
console.log((hash >>> 0).toString(16), metadata.title, metadata.author, metadata.edition);
