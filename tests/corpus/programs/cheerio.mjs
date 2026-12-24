import * as c from "cheerio";
const $ = c.load("<ul><li>a</li></ul>");
console.log($("li").text(), $.html());
