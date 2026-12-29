# Vendored Skill Attribution

This directory contains skills adapted from upstream open-source projects. Each vendored skill keeps its original content largely intact, with a small `## Moe integration` section appended at the bottom (and, in some cases, light vocabulary adjustments to reference Moe's MCP tools).

## Sources

### `obra/superpowers` — MIT License

The following skills are vendored from [obra/superpowers](https://github.com/obra/superpowers) at commit [`b55764852ac78870e65c6565fb585b6cd8b3c5c9`](https://github.com/obra/superpowers/commit/b55764852ac78870e65c6565fb585b6cd8b3c5c9):

- `receiving-code-review/`
- `systematic-debugging/`
- `test-driven-development/`
- `verification-before-completion/`

Each vendored skill has a `SOURCE.md` next to its `SKILL.md` recording the upstream path, commit, and any local modifications.

#### Upstream license

```
MIT License

Copyright (c) 2025 Jesse Vincent

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### `DietrichGebert/ponytail` — MIT License

The following skills are vendored from [`DietrichGebert/ponytail`](https://github.com/DietrichGebert/ponytail) at commit [`e3ba2aa`](https://github.com/DietrichGebert/ponytail/commit/e3ba2aa6f1e6f0bc4d69eb09c9f0d0a93af56156):

- `ponytail/`
- `ponytail-review/`

Each keeps its upstream body and carries a `SOURCE.md` recording the upstream path, commit, and local modifications. Only the `ponytail-*` skills are vendored — the upstream repo's hooks, MCP server, statusline, and the `-audit` / `-debt` / `-gain` / `-help` skills are not.

#### Upstream license

```
MIT License

Copyright (c) 2026 DietrichGebert

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Moe-native skills (no vendoring)

The following skills were authored fresh for Moe and are licensed under the project's main license:

- `moe-planning/` (its placeholder list is adapted from `writing-plans` in `obra/superpowers`, listed above)
- `explore-before-assume/`
- `adversarial-self-review/`
- `moe-qa-loop/`
