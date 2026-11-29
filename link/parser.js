// Parse a Claude Code session transcript (JSONL) into Butler's message shape.
// a one-line, human-readable label for a tool call: the bash command, the file, the pattern…
function toolTitle(name, input = {}) {
  const one = (s) => String(s ?? '').split('\n')[0].trim().slice(0, 100);
  const detail = name === 'Bash'
    ? (input.command ?? input.description)
    : (input.file_path ?? input.path ?? input.pattern ?? input.command ?? input.description ?? input.url);
  return detail ? `${name}: ${one(detail)}` : name;
}

export function parseTranscript(text) {
  const out = { sessionId: undefined, cwd: undefined, summary: undefined, messages: [] };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue; // torn tail or junk line: picked up on a later sync
    }
    // Claude Code writes a generated session title as a summary entry; it's the real name (last wins)
    if (o.type === 'summary' && o.summary) { out.summary = o.summary; continue; }
    if (o.type !== 'user' && o.type !== 'assistant') continue;
    if (o.isSidechain) continue;
    out.sessionId ??= o.sessionId;
    out.cwd ??= o.cwd;
    const ts = o.timestamp;
    const content = o.message?.content;
    if (o.type === 'user') {
      if (typeof content === 'string') {
        out.messages.push({ uuid: o.uuid, role: 'user', kind: 'text', content: { text: content }, ts });
      } else if (Array.isArray(content)) {
        const texts = content.filter((b) => b.type === 'text').map((b) => b.text).join('');
        if (texts) out.messages.push({ uuid: o.uuid, role: 'user', kind: 'text', content: { text: texts }, ts });
        // tool_result-only user lines are plumbing, skipped
      }
    } else {
      if (!Array.isArray(content)) continue;
      content.forEach((b, i) => {
        if (b.type === 'text' && b.text) {
          out.messages.push({ uuid: `${o.uuid}:${i}`, role: 'agent', kind: 'text', content: { text: b.text }, ts });
        } else if (b.type === 'tool_use') {
          out.messages.push({ uuid: `${o.uuid}:${i}`, role: 'agent', kind: 'tool', content: { title: toolTitle(b.name, b.input) }, ts });
        }
      });
    }
  }
  return out;
}
