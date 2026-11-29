// Parse a Codex CLI rollout (~/.codex/sessions/<Y>/<M>/<D>/rollout-*.jsonl) into Butler's
// normalized message shape — the Codex equivalent of link/parser.js for Claude Code.
//
// Format (observed against codex-cli 0.172.0): one JSON envelope per line, {type, payload, ...}.
//  - type "session_meta" carries payload.session_id and payload.cwd.
//  - type "event_msg" with payload.type "item_completed" carries a committed thread item
//    (payload.item). item.type is "UserMessage" | "AssistantMessage" | a tool item
//    (e.g. "CommandExecution"). Everything else (raw response_item system prompts, world_state,
//    turn_context) is internal noise and skipped — item_completed is the de-noised stream.
const textOf = (content) =>
  Array.isArray(content) ? content.filter((c) => c?.type === 'text').map((c) => c.text).join('') : '';

export function parseCodexRollout(text) {
  let sessionId = null;
  let cwd = null;
  const messages = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }

    if (o.type === 'session_meta') {
      sessionId = o.payload?.session_id ?? sessionId;
      cwd = o.payload?.cwd ?? cwd;
      continue;
    }
    if (o.type !== 'event_msg' || o.payload?.type !== 'item_completed' || !o.payload.item) continue;

    const it = o.payload.item;
    const ts = o.payload.started_at_ms ?? Date.parse(o.timestamp) ?? null;
    if (it.type === 'UserMessage') {
      messages.push({ uuid: it.id, role: 'user', kind: 'text', content: { text: textOf(it.content) }, ts });
    } else if (it.type === 'AssistantMessage') {
      messages.push({ uuid: it.id, role: 'agent', kind: 'text', content: { text: textOf(it.content) }, ts });
    } else {
      // a tool/command item — surface its command or name as the title
      messages.push({ uuid: it.id, role: 'agent', kind: 'tool', content: { title: it.command ?? it.name ?? it.type }, ts });
    }
  }
  return { sessionId, cwd, messages };
}
