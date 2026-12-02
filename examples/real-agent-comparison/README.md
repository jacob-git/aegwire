# Real Agent Workflow Comparison: MCP 2025-06-18 vs aegWire v0.1

Runs the exact same 4-step agent task over **real HTTP MCP `2025-06-18` and `aegWire` servers** (using the published `@pallattu/aegwire` package):

1. Discover tools from a 50-tool enterprise catalog (3 workflow tools + 47 distractors)
2. Export 1,200 Q4 customer invoices (containing PII)
3. Analyze overdue invoices for `acct_42`
4. Update `acct_42` status to `escalated` (followed by a simulated dropped-response retry)

## Run

Requires Node.js `^22.13.0 || >=24.0.0`.

```bash
npm install
# Deterministic local agent driver (no API key required):
npm start

# Or run with a live LLM (measures actual API-reported token usage):
OPENAI_API_KEY=sk-... npm start
```
