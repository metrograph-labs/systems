---
"@mark1russell7/harness": patch
---

A build source can take its Node.js packages from an install of the caller: `packages: { from, imports }`. The harness puts each package, with the packages that it needs, at `node_modules` of the build context. The lockfile of the install pins the versions, and the build record names them. A pnpm workspace needs no folder with copies of its packages.
