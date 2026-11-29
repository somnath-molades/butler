// Minimal ACP agent used as a test fixture (and local dev agent).
import { agent, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { Writable, Readable } from 'node:stream';

const app = agent()
  .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
  .onRequest('session/new', () => ({ sessionId: 'stub-1' }))
  .onRequest('session/prompt', async (ctx) => {
    const text = (ctx.params.prompt ?? []).map((b) => b.text ?? '').join(' ');
    const chunk = (t) =>
      ctx.client.notify('session/update', {
        sessionId: ctx.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } },
      });
    if (text.includes('ASK')) {
      const res = await ctx.client.request('session/request_permission', {
        sessionId: ctx.params.sessionId,
        toolCall: { toolCallId: 't1', title: 'do thing' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      await chunk(`picked:${res.outcome?.optionId ?? res.outcome?.outcome}`);
      return { stopReason: 'end_turn' };
    }
    await chunk('part one');
    if (text.includes('CRASH')) process.exit(1);
    await chunk('part two');
    return { stopReason: 'end_turn' };
  });

app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
