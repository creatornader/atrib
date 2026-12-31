# @atrib/verify-mcp

## 2.0.9

### Patch Changes

- @atrib/verify@0.20.1
  - @atrib/recall@6.1.6

## 2.0.8

### Patch Changes

- Updated dependencies [07ef734]
  - @atrib/verify@0.20.0
  - @atrib/recall@6.1.5

## 2.0.7

### Patch Changes

- Updated dependencies [c50cc20]
- Updated dependencies [de060f4]
  - @atrib/verify@0.19.0
  - @atrib/recall@6.1.4

## 2.0.6

### Patch Changes

- Updated dependencies [f457994]
  - @atrib/verify@0.18.0
  - @atrib/recall@6.1.3

## 2.0.5

### Patch Changes

- Updated dependencies [c111db7]
  - @atrib/recall@6.1.2
  - @atrib/verify@0.17.1

## 2.0.4

### Patch Changes

- Updated dependencies [142343d]
- Updated dependencies [74f2528]
- Updated dependencies [f7bc42c]
  - @atrib/verify@0.17.0
  - @atrib/recall@6.1.1

## 2.0.3

### Patch Changes

- Updated dependencies [f30631d]
- Updated dependencies [38a9435]
- Updated dependencies [2509ffc]
  - @atrib/recall@6.1.0
  - @atrib/verify@0.16.0

## 2.0.2

### Patch Changes

- @atrib/verify@0.15.2
  - @atrib/recall@6.0.2

## 2.0.1

### Patch Changes

- @atrib/verify@0.15.1
  - @atrib/recall@6.0.1

## 2.0.0

### Major Changes

- 1387ea3: Upgrade canonicalize to 5.1 and require Node.js 22 or newer. JSON values retain their canonical bytes, signatures, hashes, and tokens. JavaScript-only inputs change: function properties and toJSON() results of undefined are omitted from objects and become null in arrays; boxed primitives serialize as their values, and sparse array holes become null. Stored commitments over these JavaScript-only inputs can differ. Pass JSON data when committing tool arguments, results, or content.

### Patch Changes

- Updated dependencies [1387ea3]
- Updated dependencies [ca2debb]
- Updated dependencies [ca2debb]
  - @atrib/recall@6.0.0
  - @atrib/verify@0.15.0

## 1.1.6

### Patch Changes

- Updated dependencies [ea023f3]
- Updated dependencies [5d51ea6]
- Updated dependencies [bd922cc]
  - @atrib/verify@0.14.1
  - @atrib/recall@5.1.6

## 1.1.5

### Patch Changes

- 8a616d9: Align MCP client/server 2.3.1, Node transport 2.1.1, legacy SDK 1.32.1 and Zod 4.6.6 dependencies. Declare Zod 4 explicitly for the wrapper so fresh consumers match workspace validation.
- Updated dependencies [8811d2c]
- Updated dependencies [8a616d9]
  - @atrib/verify@0.14.0
  - @atrib/recall@5.1.5

## 1.1.4

### Patch Changes

- Updated dependencies [e443d05]
- Updated dependencies [b9daa8b]
  - @atrib/recall@5.1.4

## 1.1.3

### Patch Changes

- Updated dependencies [f970204]
  - @atrib/recall@5.1.3

## 1.1.2

### Patch Changes

- @atrib/verify@0.13.2
- @atrib/recall@5.1.2

## 1.1.1

### Patch Changes

- 33c9e34: Negotiate the 2026-07-28 MCP protocol on every standalone stdio executable.
- Updated dependencies [33c9e34]
  - @atrib/recall@5.1.1

## 1.1.0

### Minor Changes

- fc4f351: Migrate maintained MCP servers, clients, and the primitive runtime to the v2 SDK split. atribd now negotiates dev.atrib/attribution receipts on stateless v2 tool calls. The retired primitives HTTP entry point delegates to atribd's stateless host.

### Patch Changes

- Updated dependencies [fc4f351]
  - @atrib/recall@5.1.0
  - @atrib/verify@0.13.1

## 1.0.9

### Patch Changes

- Updated dependencies [ffa7378]
  - @atrib/verify@0.13.0
  - @atrib/recall@5.0.0

## 1.0.8

### Patch Changes

- Updated dependencies [f98f932]
  - @atrib/verify@0.12.4
  - @atrib/recall@4.0.1

## 1.0.7

### Patch Changes

- @atrib/verify@0.12.3
- @atrib/recall@4.0.1

## 1.0.6

### Patch Changes

- Updated dependencies [71b756d]
  - @atrib/verify@0.12.2
  - @atrib/recall@4.0.0

## 1.0.5

### Patch Changes

- Updated dependencies [0678e07]
  - @atrib/verify@0.12.1
  - @atrib/recall@4.0.0

## 1.0.4

### Patch Changes

- Updated dependencies [d3dfaf7]
  - @atrib/verify@0.12.0
  - @atrib/recall@4.0.0

## 1.0.3

### Patch Changes

- Updated dependencies [5da8f9b]
  - @atrib/recall@3.0.0
  - @atrib/verify@0.11.0

## 1.0.2

### Patch Changes

- Updated dependencies [4c2510d]
  - @atrib/verify@0.10.0
  - @atrib/recall@2.0.0

## 1.0.1

### Patch Changes

- 1f50763: Shorten the package description under the npm registry's 255-character limit; the 1.0.0 description was stored truncated mid-word on the registry.

## 1.0.0

### Major Changes

- b40f207: The attest/recall rename ([D164](DECISIONS.md#d164-attestrecall-verb-rename-and-primitive-surface-collapse)). `@atrib/attest` is the new write-verb home: one `attest` tool signs observations, annotations (`ref.kind: "annotates"`), and revisions (`ref.kind: "revises"`), with the legacy `emit` / `atrib-annotate` / `atrib-revise` tool names mounted as permanent aliases over the same handler; records are byte-identical in canonical form. `@atrib/recall` absorbs the trace and handoff-verification implementations and adds the `recall` read verb (shape dispatch, walk directions, and a `verification` parameter with a typed `verifier_unavailable` degradation; `@atrib/verify` becomes an optional peer). `@atrib/emit`, `@atrib/annotate`, `@atrib/revise`, `@atrib/trace`, and `@atrib/verify-mcp` become re-export shims over the new homes; every legacy binary forwards and every legacy import keeps working. The primitives runtime mounts the seventeen-tool alias-window union. Zero signed bytes change; existing mirrors and records stay valid.

### Patch Changes

- Updated dependencies [b40f207]
  - @atrib/recall@1.0.0

## 0.2.22

### Patch Changes

- Updated dependencies [c8f2fb2]
- Updated dependencies [c8f2fb2]
- Updated dependencies [c8f2fb2]
  - @atrib/verify@0.9.0
  - @atrib/mcp@0.21.0

## 0.2.21

### Patch Changes

- Updated dependencies [f4a5ebd]
  - @atrib/mcp@0.20.0
  - @atrib/verify@0.8.3

## 0.2.20

### Patch Changes

- Updated dependencies [6f6ca5f]
  - @atrib/verify@0.8.2

## 0.2.19

### Patch Changes

- 1378d4f: Docs: bring every public package README and description to standalone-completeness parity. Lowercase the brand to `atrib` throughout, add a uniform Install section and a Part of atrib orientation block, and fix standalone gaps found in review: missing imports and undefined variables in quick-starts, the published npx wire-up form for the MCP servers, an off-machine privacy note for summarize, a worked handoff example for verify-mcp, and a rewrite of the directory README against its real class-based API. No code or public API changes.
- Updated dependencies [1378d4f]
  - @atrib/mcp@0.19.1
  - @atrib/verify@0.8.1

## 0.2.18

### Patch Changes

- Updated dependencies [3c8e63d]
- Updated dependencies [3c8e63d]
  - @atrib/mcp@0.19.0
  - @atrib/verify@0.8.0

## 0.2.17

### Patch Changes

- Updated dependencies [44bc84d]
  - @atrib/mcp@0.18.1
  - @atrib/verify@0.7.10

## 0.2.16

### Patch Changes

- Updated dependencies [e700e1a]
  - @atrib/mcp@0.18.0
  - @atrib/verify@0.7.9

## 0.2.15

### Patch Changes

- Updated dependencies [7ffd086]
  - @atrib/mcp@0.17.6
  - @atrib/verify@0.7.8

## 0.2.14

### Patch Changes

- Updated dependencies [61c1ec7]
  - @atrib/mcp@0.17.5
  - @atrib/verify@0.7.7

## 0.2.13

### Patch Changes

- Updated dependencies [95cd2ca]
- Updated dependencies [95cd2ca]
- Updated dependencies [95cd2ca]
- Updated dependencies [c738147]
  - @atrib/mcp@0.17.4
  - @atrib/verify@0.7.6

## 0.2.12

### Patch Changes

- Updated dependencies [3de7d59]
  - @atrib/mcp@0.17.3
  - @atrib/verify@0.7.5

## 0.2.11

### Patch Changes

- Updated dependencies [ed766a4]
  - @atrib/mcp@0.17.2
  - @atrib/verify@0.7.4

## 0.2.10

### Patch Changes

- Updated dependencies [5ee04c5]
  - @atrib/mcp@0.17.1
  - @atrib/verify@0.7.3

## 0.2.9

### Patch Changes

- Updated dependencies [80310e7]
  - @atrib/mcp@0.17.0
  - @atrib/verify@0.7.2

## 0.2.8

### Patch Changes

- Updated dependencies [f790fa0]
  - @atrib/mcp@0.16.1
  - @atrib/verify@0.7.1

## 0.2.7

### Patch Changes

- Updated dependencies [114248a]
  - @atrib/mcp@0.16.0
  - @atrib/verify@0.7.0

## 0.2.6

### Patch Changes

- Updated dependencies [4bec234]
  - @atrib/verify@0.6.0

## 0.2.5

### Patch Changes

- Updated dependencies [c2ea30d]
  - @atrib/mcp@0.15.1
  - @atrib/verify@0.5.2

## 0.2.4

### Patch Changes

- 92352be: Add explicit npm author, homepage, and keyword metadata to the cognitive MCP packages.

## 0.2.3

### Patch Changes

- ef495a6: Add npm keywords and align the package README with the cognitive-primitive MCP presentation pattern.

## 0.2.2

### Patch Changes

- 77ea856: Add the package README status and license sections before the first Trusted Publisher-backed patch release.

## 0.2.1

### Patch Changes

- Updated dependencies [8ad7158]
  - @atrib/mcp@0.15.0
  - @atrib/verify@0.5.1

## 0.2.0

### Minor Changes

- 24e8160: Promote Pattern 3 handoff verification into the verifier library and agent-facing MCP primitive.

  `@atrib/verify` now accepts packet-derived handoff claims, checks allowed contexts, and preserves missing required records as explicit rejections. `@atrib/verify-mcp` exposes the read-only `atrib-verify` primitive for receiving agents before they link follow-up work through `informed_by`.

### Patch Changes

- Updated dependencies [d19cb28]
- Updated dependencies [cd149be]
- Updated dependencies [24e8160]
  - @atrib/mcp@0.14.0
  - @atrib/verify@0.5.0
