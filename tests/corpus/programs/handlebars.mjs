import H from "handlebars";
console.log(H.compile("a {{b}}")({ b: 1 }));
