// Whether a module of the stack runs in Alchemy's plan, in Node, or in a started Worker, which
// evaluates its props and its bindings' declarations again and reads no path of the checkout. A
// module's URL does not tell them apart: under the new module registry (#1341) a bundled module's
// `import.meta.url` is a `file:` URL too (`file:///bundle/<module>`). Alchemy's bundler, and the
// stack's Vite configurations after it (stack/vite/), replace `globalThis.__ALCHEMY_RUNTIME__`
// with `true` in every Worker it builds; Node leaves it unset. The constant folds to `false` in a
// bundle, so the bundler drops each branch it guards and the `node:fs` and `node:url` imports only
// those branches use (#1379). Read it as a value: a function returning it is not folded.

/** Whether this module runs in the plan, in Node, rather than in a started Worker's bundle. */
export const inPlan = !globalThis.__ALCHEMY_RUNTIME__;
