#!/usr/bin/env node
import { runDemo } from "../demo/run-demo.js";

const cmd = process.argv[2] ?? "demo";

if (cmd === "demo") {
  runDemo().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  console.log("Usage: aegwire demo");
  process.exit(cmd === "--help" || cmd === "-h" ? 0 : 1);
}
