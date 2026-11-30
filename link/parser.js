// Parse a Claude Code session transcript (JSONL) into Butler's message shape.
// what kind of long-running activity a tool call represents (null = not notable / a quick command)
export function toolCategory(name, input = {}) {
  if (name === 'Agent' || name === 'Task') return 'subagent';
  if (name === 'Workflow') return 'workflow';
  if (name === 'Artifact') return 'artifact';
  if (name === 'Bash') {
    const cmd = (input.command || '').toLowerCase();
    if (/puppeteer|playwright|chromium|chrome|safari|webkit|selenium|headless/.test(cmd)) return 'browser';
    if (/npm run dev|yarn dev|pnpm dev|vite|next dev|nodemon|http-server|\bserve\b|localhost:|:\d{4}\b/.test(cmd)) return 'server';
    if (input.run_in_background) return 'shell'; // a persistent background process
  }
  return null;
}

// tool-call lifecycle in a batch: notable tools that OPENED (tool_use) and those that CLOSED (tool_result).
// Lets the daemon track what is still running per session (subagent/shell/browser live until their result).
export function toolLifecycle(text) {
  const opened = [];
  const closed = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const content = o.message?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b.type === 'tool_use') {
        const cat = toolCategory(b.name, b.input);
        // a backgrounded command's tool_result is an immediate ack, not its exit — keep it sticky
        if (cat && b.id) opened.push({ id: b.id, cat, bg: !!b.input?.run_in_background });
      } else if (b.type === 'tool_result' && b.tool_use_id) {
        closed.push(b.tool_use_id);
      }
    }
  }
  return { opened, closed };
}

// a one-line, human-readable label for a tool call: the bash command, the file, the pattern…
function toolTitle(name, input = {}) {
  const one = (s) => String(s ?? '').split('\n')[0].trim().slice(0, 100);
  const detail = name === 'Bash'
    ? (input.command ?? input.description)
    : (input.file_path ?? input.path ?? input.pattern ?? input.command ?? input.description ?? input.url);
  return detail ? `${name}: ${one(detail)}` : name;
}

// the tail of a tool_result's output — the last few lines, like the terminal's ⎿ line
function resultTail(content) {
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) text = content.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('');
  const lines = text.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  return lines.slice(-3).map((l) => l.slice(0, 160)).join('\n').slice(0, 400);
}

export function parseTranscript(text) {
  const out = { sessionId: undefined, cwd: undefined, summary: undefined, messages: [], toolResults: [] };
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
        // tool_result blocks carry a tool's output — attach the tail to its tool message by id
        for (const b of content) {
          if (b.type === 'tool_result' && b.tool_use_id) {
            out.toolResults.push({ id: b.tool_use_id, result: resultTail(b.content), status: b.is_error ? 'error' : 'done' });
          }
        }
      }
    } else {
      if (!Array.isArray(content)) continue;
      content.forEach((b, i) => {
        if (b.type === 'text' && b.text?.trim()) {
          out.messages.push({ uuid: `${o.uuid}:${i}`, role: 'agent', kind: 'text', content: { text: b.text }, ts });
        } else if (b.type === 'thinking' && b.thinking?.trim()) {
          // show extended-thinking as a collapsible peek (was skipped → looked blank); cap size
          // shortcut: first 400 chars only, not the full chain; raise if users want the whole thing
          out.messages.push({ uuid: `${o.uuid}:${i}`, role: 'agent', kind: 'thinking', content: { text: b.thinking.trim().slice(0, 400) }, ts });
        } else if (b.type === 'tool_use') {
          // key the tool message by the tool_use id so its result can find it later (even a later sync)
          out.messages.push({ uuid: b.id ?? `${o.uuid}:${i}`, role: 'agent', kind: 'tool', content: { title: toolTitle(b.name, b.input), status: b.input?.run_in_background ? 'background' : 'running' }, ts });
        }
      });
    }
  }
  return out;
}
