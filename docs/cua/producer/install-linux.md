# Installing kanbanos-cua on Linux

> DEPRECATED. The Python MCP server that lived in this repo is **removed**. The
> canonical CUA MCP tool is now the TypeScript package **@kanbanos/kanbanos-cua**
> (npm). This document described the old
> `uvx --from kanbanos-cua[linux]@<wheel> kanbanos-cua` install path plus the
> `scripts/kanbanos-cua-linux` distro-`pyatspi`
> launcher — all of which targeted the removed Python server and no longer apply.

Install the canonical tool from npm:

```bash
npm install @kanbanos/kanbanos-cua
# or, without installing:
npx @kanbanos/kanbanos-cua
```

Source and the Linux/AT-SPI backend live in the kanbanos repo:
[git.example.invalid/codegeex/kanbanos](https://git.example.invalid/codegeex/kanbanos)
→ package [@kanbanos/kanbanos-cua](https://www.npmjs.com/package/@kanbanos/kanbanos-cua).

What this repo still hosts (the real-model act-verify harness, the canonical
skill, screenshot-pipeline parity fixtures) is described in the top-level
`README.md`. The earlier Python-server Linux install guide is preserved in the
git history of this repo (see the commit prior to `refactor/deprecate-python`).

Current producer integration is documented in the
[monorepo migration guide](../kanbanos-cua-monorepo-migration.md).
