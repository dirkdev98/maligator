const strings = (parts) => parts;
const read = () => strings`one${1}two`;

exports.keepsStrings = () => read() === read();
