import postcss from "postcss";
console.log((await postcss([]).process("a{b:c}", { from: undefined })).css);
