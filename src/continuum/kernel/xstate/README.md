# Vendored XState

The `.esm.js` files and `LICENSE` are byte-for-byte copies from the `xstate` npm package (MIT) at the
version `package.json` pins. Plugin hosts, the KB daemon and offline machines run Ultrathink without
`bun install`, so the runtime cannot come from `node_modules`.

- Import `xstate.esm.js` from here. An import of the bare `xstate` package fails
  `src/continuum/kernel/xstate.test.ts`.
- Never edit the copies. To upgrade, change the version in `package.json`, run `bun install`, then
  `bun scripts/vendor-xstate.ts`.
