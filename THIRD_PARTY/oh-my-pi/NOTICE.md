# Third-party notice: oh-my-pi provider catalog

The generated provider catalog is derived from data published by oh-my-pi:
`config/provider/omp-catalog.generated.json`, `config/provider/omp-catalog.report.md`, and the `omp-*` provider templates and model rules merged into `config/provider/kanbanos-builtin.json` and `config/provider/kanbanos-builtin.test.json`.

- Project: oh-my-pi, https://github.com/can1357/oh-my-pi
- Upstream commit: `16d329db66903ffacaf09dbe5855d89d45025f6b`
- Package: `@oh-my-pi/pi-catalog` 19.6.1, files `catalog/src/models.json` and `catalog/src/compat/rules.json`
- License: MIT

## Modifications

Only data is used; no oh-my-pi source code is copied or executed. Provider identifiers, display names, endpoints, model identifiers, context windows, output limits, input modalities and reasoning flags are converted by `scripts/gen-provider-catalog.mjs` into KanbanOS Built-in provider configuration. Providers that need OAuth or device logins, cloud credentials, agent bridges or first-party client identities are not imported.

## Not included

The upstream Google AI Ultra sign-in uses an OAuth client approved for oh-my-pi only; neither that client nor any vendor CLI impersonation logic is used. Per the owner ruling (2026-12-20, import-all), providers whose login KanbanOS implements natively in its auth engine reuse the upstream OAuth client id exactly as oh-my-pi does (devin authorizes without a client_id); all other first-party client identifiers are excluded (Tier D above). Copilot, Cursor, Devin and GitLab Duo Agent are decided out: their login rules are generated but no sign-in is offered (copilot needs custom headers; cursor-agent and devin-agent are protobuf wires; GitLab Duo Agent needs the Duo Workflow protocol, which is not implemented). Cloudflare AI Gateway login is supported end to end: its templates keep literal <account>/<gateway> path tokens that are substituted from the login credential at materialization. Cloudflare Workers AI is decided out (its workers-ai-systemone model wire is not implemented). Bedrock Mantle login (bearer token + region credential entry) is supported end to end: its templates keep a literal {region} host token substituted from the login credential at materialization.

## License text

```text
MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2025-2026 Can Bölük
Copyright (c) 2026 Stencil Labs, Inc.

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
