// Test stub standing in for the codex CLI. Mirrors `codex exec resume <id> <text>`: it finds the
// prompt (the arg two after `resume`) and echoes it, so the daemon's drive path can be asserted
// without a real OpenAI model call. STUB_CODEX_FAIL=1 exits nonzero to test the failure path.
const a = process.argv.slice(2);
const i = a.indexOf('resume');
const text = i >= 0 ? (a[i + 2] ?? '') : '';
if (process.env.STUB_CODEX_FAIL) { process.stderr.write('stub codex failure'); process.exit(3); }
process.stdout.write('codex-did:' + text);
process.exit(0);
