# Third-party notices

This package itself is MIT licensed; see [LICENSE](LICENSE).

Direct dependencies were pinned before installation. Transitive licenses were read from each installed package's `package.json` on 2026-11-22. Every package below is MIT, ISC, BSD-2-Clause, BSD-3-Clause, or Apache-2.0. No code was copied from IvanMurzak Godot MCP or from an RQL/code-execution addon.

## Direct

| Package | Version | License |
| --- | --- | --- |
| `@modelcontextprotocol/sdk` | 1.32.2 | MIT |
| `zod` | 4.6.7 | MIT |
| `typescript` (dev) | 5.9.3 | Apache-2.0 |
| `@types/node` (dev) | 22.19.1 | MIT |

## Transitive

`zod@4.6.7` is the direct dependency. `@modelcontextprotocol/sdk@1.32.2` declares a peer dependency of `zod@^3.25 \|\| ^4.0`, so this pin stays inside the SDK's supported range. `zod@3.25.76` is affected by GHSA-mrhx-c7xc-m3w5 (constrained collection memory exhaustion); the patched line is `zod@>=4.6.6`. The lockfile was updated with `npm install zod@4.6.7 --save-exact`, not `npm audit fix --force`.

`cross-spawn` is pinned to `7.1.2` by a `package.json` `overrides` entry. The version the SDK range resolved to on its own, `7.0.6`, carries three Windows advisories (GHSA-w3gc-668g-rf8f, GHSA-m6qr-m48x-3xhh, GHSA-ghv9-86vm-4v8m). Only the SDK's stdio client, used by `npm run smoke`, imports it; the server transport does not. `npm audit --omit=dev` reports no advisories for this lockfile.

`@hono/node-server@2.1.11` MIT, `accepts@2.0.0` MIT, `ajv@8.20.0` MIT, `ajv-formats@3.0.1` MIT, `body-parser@2.4.0` MIT, `bytes@3.1.2` MIT, `call-bind-apply-helpers@1.0.2` MIT, `call-bound@1.0.4` MIT, `content-disposition@2.0.1` MIT, `content-type@1.0.5` MIT, `content-type@2.1.0` MIT, `cookie@0.7.2` MIT, `cookie-signature@1.2.2` MIT, `cors@2.8.6` MIT, `cross-spawn@7.1.2` MIT, `debug@4.4.3` MIT, `depd@2.0.0` MIT, `dunder-proto@1.0.1` MIT, `ee-first@1.1.1` MIT, `encodeurl@2.0.3` MIT, `es-define-property@1.0.1` MIT, `es-errors@1.3.0` MIT, `es-object-atoms@1.1.2` MIT, `escape-html@1.0.3` MIT, `etag@1.8.1` MIT, `eventsource@3.0.7` MIT, `eventsource-parser@3.1.1` MIT, `express@5.3.0` MIT, `express-rate-limit@8.7.5` MIT, `fast-deep-equal@3.1.3` MIT, `fast-uri@3.1.9` BSD-3-Clause, `finalhandler@2.1.1` MIT, `forwarded@0.2.0` MIT, `fresh@2.0.0` MIT, `function-bind@1.1.2` MIT, `get-intrinsic@1.3.0` MIT, `get-proto@1.0.1` MIT, `gopd@1.2.0` MIT, `has-symbols@1.1.0` MIT, `hasown@2.0.4` MIT, `hono@4.13.20` MIT, `http-errors@2.0.1` MIT, `iconv-lite@0.7.3` MIT, `inherits@2.0.4` ISC, `ip-address@10.7.6` MIT, `ipaddr.js@1.9.1` MIT, `is-promise@4.0.0` MIT, `isexe@2.0.0` ISC, `jose@6.2.18` MIT, `json-schema-traverse@1.0.0` MIT, `json-schema-typed@8.0.2` BSD-2-Clause, `math-intrinsics@1.1.0` MIT, `media-typer@1.1.1` MIT, `merge-descriptors@2.0.0` MIT, `mime-db@1.54.0` MIT, `mime-types@3.0.2` MIT, `ms@2.1.3` MIT, `negotiator@1.1.0` MIT, `object-assign@4.1.1` MIT, `object-inspect@1.14.0` MIT, `on-finished@2.4.2` MIT, `once@1.4.0` ISC, `parseurl@1.3.3` MIT, `path-key@3.1.1` MIT, `path-to-regexp@8.4.2` MIT, `pkce-challenge@5.0.2` MIT, `proxy-addr@2.0.8` MIT, `qs@6.17.1` BSD-3-Clause, `range-parser@1.3.0` MIT, `raw-body@3.0.2` MIT, `require-from-string@2.0.2` MIT, `router@2.3.0` MIT, `safer-buffer@2.1.2` MIT, `send@1.2.1` MIT, `serve-static@2.2.1` MIT, `setprototypeof@1.2.0` ISC, `shebang-command@2.0.0` MIT, `shebang-regex@3.0.0` MIT, `side-channel@1.1.1` MIT, `side-channel-list@1.0.1` MIT, `side-channel-map@1.0.1` MIT, `side-channel-weakmap@1.0.2` MIT, `statuses@2.0.2` MIT, `toidentifier@1.0.1` MIT, `type-is@2.1.0` MIT, `undici-types@6.21.0` MIT, `unpipe@1.0.0` MIT, `vary@1.1.2` MIT, `which@2.0.2` ISC, `wrappy@1.0.2` ISC, `zod-to-json-schema@3.25.2` ISC.

The SDK's stdio server is the only entry point this host starts. Express, Hono, and the other transports are installed because they are dependencies of `@modelcontextprotocol/sdk@1.32.2`; this v0 host does not serve HTTP.
