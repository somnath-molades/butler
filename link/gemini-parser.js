// Parse a Gemini CLI session checkpoint (~/.gemini/tmp/<project_hash>/chats/<id>.json) into
// Butler's normalized message shape. Unlike Claude/Codex (append-only JSONL), a Gemini session is
// a single JSON blob rewritten in place, so the daemon re-reads the whole file and re-sends; stable
// synthetic uuids (gem:<sessionId>:<index>) make that idempotent against the server's uuid dedupe.
//
// Schema derived from the gemini-cli source (convertSessionToHistoryFormats, v0.71):
//   { ..., conversation: { messages: [ { type, content|displayContent, toolCalls? } ] } }
//   type: "user" | "gemini" | "info" | "warning" | "error". content is a PartListUnion
//   (string, {text}, {parts:[{text}]}, or an array of those). user turns whose text is
//   <session_context>/<hook_context> are injected noise and skipped (as the CLI itself does).
// shortcut: schema is source-derived, not validated against a real authed capture (Gemini writes no
//   session file until it authenticates) — confirm against one real session before relying on it.

function partsToText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(partsToText).join('');
  if (typeof content.text === 'string') return content.text;
  if (Array.isArray(content.parts)) return content.parts.map((p) => p?.text ?? '').join('');
  return '';
}

export function parseGeminiSession(jsonText, sessionId) {
  let obj;
  try { obj = JSON.parse(jsonText); } catch { return { messages: [] }; }
  const raw = obj?.conversation?.messages ?? obj?.messages ?? [];
  const messages = [];
  raw.forEach((msg, i) => {
    const text = partsToText(msg.displayContent ?? msg.content);
    const trimmed = text.trim();
    if (trimmed && !trimmed.startsWith('<session_context>') && !trimmed.startsWith('<hook_context>')) {
      messages.push({
        uuid: `gem:${sessionId}:${i}`,
        role: msg.type === 'user' ? 'user' : 'agent',
        kind: 'text',
        content: { text },
        ts: msg.timestamp ?? null,
      });
    }
    if (Array.isArray(msg.toolCalls)) {
      msg.toolCalls.forEach((t, j) => messages.push({
        uuid: `gem:${sessionId}:${i}:t${j}`,
        role: 'agent',
        kind: 'tool',
        content: { title: t.displayName ?? t.name ?? 'tool' },
        ts: msg.timestamp ?? null,
      }));
    }
  });
  return { messages };
}
