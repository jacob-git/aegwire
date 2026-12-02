# Wrap Your Existing MCP Server with `@pallattu/aegwire`

Minimal example showing how to mount an existing MCP `2025-06-18` server behind an `aegWire` HTTP Executor so large or sensitive (`pii`) outputs are automatically stored in the Data Plane and projected to compact `ref://` handles.

## Run

Requires Node.js `^22.13.0 || >=24.0.0`.

```bash
npm install
npm start
```
