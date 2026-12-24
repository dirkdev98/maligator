import { XMLParser } from "fast-xml-parser";
console.log(JSON.stringify(new XMLParser().parse("<a><b>1</b></a>")));
