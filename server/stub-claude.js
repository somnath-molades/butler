#!/usr/bin/env node
// Test stand-in for the claude CLI: claude -p --resume <id> -- <text>
import { writeFileSync, appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (process.env.STUB_CLAUDE_FAIL) {
  console.error('stub failure');
  process.exit(1);
}
if (process.env.STUB_CLAUDE_EMPTY) {
  process.exit(0); // exit 0 with no output
}
if (process.env.STUB_CLAUDE_PRINT_ENV) {
  console.log(JSON.stringify({ t: process.env.BUTLER_TOKEN ?? null, u: process.env.BUTLER_URL ?? null }));
  process.exit(0);
}
if (process.env.STUB_CLAUDE_ECHO_ARGS) {
  console.log(JSON.stringify(args));
  process.exit(0);
}
// simulate the CLI appending to (or rewriting) the session transcript
if (process.env.STUB_CLAUDE_REWRITE) {
  // shrink the file to model a non-append (compaction)
  writeFileSync(process.env.STUB_CLAUDE_REWRITE, '{"type":"assistant","uuid":"X"}\n');
} else if (process.env.STUB_CLAUDE_JSONL) {
  const parent = process.env.STUB_CLAUDE_PARENT ?? null;
  const uuid = process.env.STUB_CLAUDE_UUID ?? 'NEW';
  const line = JSON.stringify({ type: 'assistant', uuid, parentUuid: parent, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
  appendFileSync(process.env.STUB_CLAUDE_JSONL, line + '\n');
}

// the prompt is the last positional arg (after `--`)
const resumeVal = args[args.indexOf('--resume') + 1];
const text = args.filter((a) => !a.startsWith('-') && a !== resumeVal).pop() ?? '';
console.log(`stub-answer:${text}`);
