module.exports = {
  rules: {
    "use-logger": {
      meta: {
        type: "suggestion",
        fixable: "code",
        schema: [],
        messages: { console: "Use the supplied logger for application messages." },
      },
      create(context) {
        const source = context.sourceCode;
        return {
          'CallExpression[callee.type="MemberExpression"]'(node) {
            const { callee } = node;
            if (callee.computed || callee.object.name !== "console" || callee.property.name !== "log") return;
            let scope = source.getScope(node);
            let loggerInScope = false;
            while (scope) {
              if (scope.set.has("logger")) {
                loggerInScope = true;
                break;
              }
              scope = scope.upper;
            }
            context.report({
              node: callee,
              messageId: "console",
              fix: loggerInScope ? (fixer) => fixer.replaceText(callee, "logger.info") : undefined,
            });
          },
        };
      },
    },
    "action-required": {
      meta: {
        type: "problem",
        schema: [],
        messages: { action: "Audit records require a nonempty action." },
      },
      create(context) {
        return {
          'CallExpression[callee.name="audit"]'(node) {
            const payload = node.arguments[0];
            if (payload?.type !== "ObjectExpression") return;
            const action = payload.properties.find((property) => {
              if (property.type !== "Property" || property.computed) return false;
              return property.key.name === "action" || property.key.value === "action";
            });
            if (action && (action.value.type !== "Literal" || String(action.value.value ?? "").trim())) return;
            context.report({ node: payload, messageId: "action" });
          },
        };
      },
    },
  },
};
