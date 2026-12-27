---
'@atrib/mcp': patch
'@atrib/mcp-wrap': patch
---

A wrapped transaction tool whose upstream server returns an unfinished result, such as `resultType: "input_required"`, under an MCP protocol version before 2026-07-28 is now recorded as a `tool_call`. The MCP client removes `resultType` from the response under those versions, so `createAtribProxy` and `atrib-wrap` signed a `transaction`. The proxy now reads the field from the upstream's raw response. The result returned to the caller is unchanged. See [D200](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d200-only-a-completed-payment-is-emitted-as-a-transaction).
