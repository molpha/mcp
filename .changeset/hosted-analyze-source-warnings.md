---
"@molpha/mcp": patch
---

Hosted mode: `analyze_source` no longer fails output validation. The hosted wrapper added `warnings: string[]` to every tool's output schema, which replaced `analyze_source`'s own `warnings: {code, path, meaning}[]`, so any source with analysis warnings (every policy source) came back as an error. The tool keeps its own `warnings`; for a tool that already has that field, the hosted notes go under `hostedWarnings`.
