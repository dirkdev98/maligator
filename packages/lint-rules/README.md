# Maligator lint rules

An [Oxlint](https://oxc.rs/docs/guide/usage/linter/js-plugins.html) plugin with rules
for code that Maligator compiles well. Each rule targets a cost the compiler cannot
remove on its own, or a capability the default closed-world build leaves out, because
removing the cost would change what the program observes. The rules are syntax and
scope checks; they do not run the compiler.

Extend the recommended preset in `.oxlintrc.json`:

```json
{
	"extends": ["./packages/lint-rules/recommended.json"]
}
```

The preset enables Oxlint's default plugins plus `import`, the plugin's default rules,
and these Oxlint rules:

- `no-eval`, `no-new-func` and `no-extend-native`. The default closed-world build
  rejects what they report: runtime eval throws, and built-in prototypes are locked. The
  open-world build that allows them gives up the optimizations that rely on locked
  built-ins and known source.
- `import/no-dynamic-require` for `require()` and `import()`. In the default build,
  computed names resolve only to modules linked into the program. With
  `engine.eval: true`, these calls can also load modules from disk.
- `no-func-assign`. A call of a function that is reassigned somewhere first checks which
  function it reaches, and has a second path for any other function and any result. In a
  hot loop that can cost several times the work of a small function. Keep the declaration
  stable and use a separate `let` binding where the function can change. Passing the
  function on, such as to `map`, costs the same either way.
- `no-class-assign`. A call of a static method normally goes straight to the method of the
  declared class, which can be inlined or take its numbers as they are, and `new` can run
  a copy of the constructor in place. Once another class can take its place, each call and
  each `new` finds out which function it reaches.
- `no-restricted-imports` for `vm` and `node:vm`. The default build cannot compile code
  at runtime, and `vm` contexts need `engine.realms`.
- `no-sparse-arrays` for literal holes such as `[1, , 2]`. A literal that only its
  own function reads needs no array, but one with a hole is allocated every time.
  Use explicit `undefined` for empty entries when their presence is immaterial.
  Keep holes when code tests for absent indices or relies on skipped callbacks.
- `prefer-rest-params`. Reading the length or an element of `arguments`, copying it with
  `Array.prototype.slice.call(arguments)` and forwarding it with `f.apply(x, arguments)`
  need no object. Any other use, such as iterating or spreading it, allocates the object
  on every call, and reading from it is slower than from a rest parameter's array.
- `unicorn/prefer-global-this`. Reading `global` links the complete `process`
  implementation. `self` and `window` don't exist at runtime.

## Default rules

The record rules check locals created from an object literal without a spread. They
skip dynamic keys, dictionaries typed as a `Record` or with an index signature, and
objects they cannot see created.

### `maligator/monomorphic-instances`

- **Reports** a public key first assigned in an instance method, accessor or callback,
  or on some constructor paths only. This covers classes and local functions used
  with `new` or with functions defined on their prototype, including prototype
  literals and `Object.assign`. Fields and keys initialized by a visible base are
  accounted for. The rule skips computed writes and unresolved prototype chains.
  For function constructors, it also skips keys installed with `Object.defineProperty`
  and constructors whose binding is reassigned or whose prototype method has a visible
  call with another receiver.
- **Why:** instances that gain different keys have different shapes, so a property
  read that sees those instances has to handle multiple shapes at the same site.
- **Instead,** declare a class field such as `estimated;`, or initialize the key
  inside the function constructor with `this.estimated = undefined`. The rule
  suggests the corresponding edit.
- **Fine when** callers rely on a missing key, such as checking its presence with
  `in` or enumerating keys with `Object.keys`. Disable the rule at the write and
  say why.

### `maligator/monomorphic-objects`

- **Reports** a key added to a record on some paths only: in a branch, loop, `catch`
  or callback.
- **Why:** records from that literal get a different shape per path, so every
  property site that reads them goes through a multi-shape cache path, and the
  compiler can no longer replace the object with its fields.
- **Instead,** initialize the key in the literal, as `undefined` if it has no value
  yet. The rule suggests that edit.
- **Fine when** code tells an absent key from an `undefined` one, through `in`,
  `Object.keys` or spreading the object over defaults. Disable the rule on that line
  and say why.

### `maligator/no-delete-property`

- **Reports** `delete` of a key that other keys of a record follow.
- **Why:** the runtime rebuilds the object's shape without the key and moves the later
  keys to lower slots, so code that reads them meets two layouts. Deleting the last
  key leaves the other slots in place, and the compiler handles that case.
- **Instead,** assign `undefined`, which the rule suggests.
- **Fine when** the key must really be absent, as above.

### `maligator/no-dynamic-global-access`

- **Reports** a use of `globalThis` or `global` that hides which globals are read: a
  computed key, also with `in`, enumerating or spreading the object, storing it in an
  object or array, and passing it to a built-in function such as `Object.keys`. The rule
  looks through a `const` alias in the same file.
- **Why:** the compiler links a host installer, such as `process`, `Buffer` or the
  timers, only for the globals a program reads by name. It follows the object through
  variables, exports and the program's own functions. Where it loses track, the
  executable keeps every global the computed name can be, up to all of them.
- **Instead,** read each global by name. A `const` that holds a literal is a name too.
- **Fine when** the code runs under Node or in a browser, not in a Maligator build.

### `maligator/no-function-source`

- **Reports** `Function.prototype.toString`, and converting a function or class this
  file defines to a string: `fn.toString()`, `String(fn)`, a template literal, or `+`
  with a string. A parameter or an import may hold anything, so the rule skips those.
- **Why:** Functions compiled at build time stringify as
  `function name() { [native code] }`. Code that parses parameter names or tells
  classes from functions by their source can take another path. A function created
  by a runtime `Function` constructor can return its source text.
- **Instead,** pass that information explicitly, such as a list of dependency names
  next to the function.
- **Fine when** the string only reaches a `console` call; the rule does not report
  that.

### `maligator/no-primordial-mutation`

- **Reports** replacing or deleting what a built-in holds, such as `Math.max = max`, and
  adding to a built-in prototype, by assignment, update or `delete` and through
  `Object.defineProperty`, `Object.assign`, `Reflect.set` and similar calls. A new
  property on a built-in function, constructor or namespace, such as `Math.clamp`, is
  fine unless its name is one the runtime looks up on every object, such as `then` or
  `toJSON`. The rule allows Node's `Error.prepareStackTrace` and `Error.stackTraceLimit`
  hooks.
- **Why:** the default build locks built-ins, so these writes throw a `TypeError` at
  runtime. The compiler warns about writes to locked built-ins that it can identify
  in project code. This rule also checks source patterns such as property-definition
  calls.
- **Instead,** export your own function from a module, or wrap the built-in in one.
- **Fine when** the build sets `engine.primordials: "mutable"` to patch built-ins on
  purpose.

### `maligator/strict-commonjs`

- **Reports** a CommonJS file that does not start with `"use strict"` and has a function
  that pays for it: one that reads `this`, or that writes a parameter and reads more of
  `arguments` than its length. CommonJS files are `.cjs` and `.cts` files, and files
  without `import` or `export` that read `require`, `module` or `exports`.
- **Why:** a sloppy function converts `this` to an object on every call, which allocates
  one for a string or number. Its `arguments` follows writes to the parameters, so every
  call allocates an object that links the two.
- **Instead,** add `"use strict"` at the top, which the rule suggests, or write an ES
  module.
- **Fine when** the file relies on sloppy-mode behavior, such as `with` or writes that
  fail silently.

## Opt-in rules

These rules are not in the preset: their pattern is often fine, and they report it
more often than a default rule should.

### `maligator/prefer-map`

- **Reports** an object created as `{}` or `Object.create(null)` that is both written
  and read, or tested with `in`, through keys computed at runtime.
- **Why:** each new key gives the object a new shape, and the heap keeps every shape it
  has created, with its key, until the program exits. When the keys come from data,
  such as words, ids or URLs, the heap grows with the data.
- **Instead,** use a `Map` or `Set`, and convert with `Object.fromEntries` where the
  result must be a plain object.
- **Fine when** the keys come from a fixed set in the code, such as option names or
  statistics categories.

### `oxc/no-accumulating-spread`

An Oxlint rule; enable it in your own configuration.

- **Reports** spreading an accumulator into a new object or array on every step of a
  `reduce` or loop, such as `({ ...acc, [x.id]: x })`.
- **Why:** each step copies everything accumulated so far and creates a new object, so
  the work grows with the square of the input, and each copy gets a new shape.
- **Instead,** mutate one accumulator created before the loop, or use a `Map`.
- **Fine when** the loop updates a record with a fixed set of keys, which copies a
  bounded number of keys per step.

## Writing rules

Write rules with `createOnce`, which Oxlint calls once per run instead of once per
file. Keep per-file state in a `before` hook.

## Examples and tests

Every rule has bad and good examples in `tests/examples/<rule>/`, as complete programs
named `<case>.bad.<ext>` and `<case>.good.<ext>`. They document the rule and serve as
test fixtures:

- `tests/examples.test.ts` lints the examples through the Oxlint CLI and expects
  every bad example, and no good one, to be reported.
- `tests/native/examples.test.ts` compiles each pair with the default closed-world
  build and checks that the good form behaves like Node and the bad form pays the
  rule's cost: readers that miss their shape cache, shapes that grow with the data,
  objects that every call allocates, calls that look up their function, extra writes when
  slicing an array, installers the program never reads, an error the default build
  raises, or output that differs from Node.
  When a compiler change removes that cost, this test fails, and the rule should be
  narrowed or removed.
- `tests/<rule>.test.ts` covers what the rule reports and skips, through Oxlint's
  `RuleTester`.

```sh
npm run test:unit -- packages/lint-rules/tests
npm run test:native -- packages/lint-rules/tests/native
```
