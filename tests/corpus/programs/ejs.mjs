import ejs from "ejs";
console.log(ejs.render("a <%= b %>", { b: 1 }));
