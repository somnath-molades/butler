// Test stub standing in for the gemini CLI. Mirrors `gemini --session-file <path> -p <text>`:
// echoes the -p prompt so the daemon's drive path can be asserted without a real model call.
const a = process.argv.slice(2);
const i = a.indexOf('-p');
const text = i >= 0 ? (a[i + 1] ?? '') : '';
if (process.env.STUB_GEMINI_FAIL) { process.stderr.write('stub gemini failure'); process.exit(4); }
process.stdout.write('gemini-did:' + text);
process.exit(0);
