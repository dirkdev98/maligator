import multer from "multer";
console.log(typeof multer({ storage: multer.memoryStorage() }).single("a"));
