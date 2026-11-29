import { spawn } from 'node:child_process';
import { Writable, Readable } from 'node:stream';
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

export class AgentProcess {
  #child;
  #conn;
  #session;
  #busy = false;

  constructor({ cwd, command = ['claude-code-acp'], env = {}, onEvent, onPermission, onExit }) {
    this.cwd = cwd;
    this.command = command;
    this.env = env;
    this.onEvent = onEvent;
    this.onPermission = onPermission;
    this.onExit = onExit;
  }

  async start() {
    const [cmd, ...args] = this.command;
    this.#child = spawn(cmd, args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    this.#child.on('exit', (code) => this.onExit?.(code));
    this.#child.on('error', () => this.onExit?.(-1)); // spawn failure or later IO error
    await new Promise((res, rej) => {
      this.#child.once('spawn', res);
      this.#child.once('error', rej);
    });

    const app = client().onRequest('session/request_permission', async (ctx) => {
      const optionId = await this.onPermission?.(ctx.params);
      if (!optionId) return { outcome: { outcome: 'cancelled' } };
      return { outcome: { outcome: 'selected', optionId } };
    });

    const stream = ndJsonStream(Writable.toWeb(this.#child.stdin), Readable.toWeb(this.#child.stdout));
    this.#conn = app.connect(stream);
    await this.#conn.agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });
    this.#session = await this.#conn.agent.buildSession(this.cwd).start();
  }

  get busy() {
    return this.#busy;
  }

  async prompt(text) {
    if (this.#busy) throw new Error('busy');
    this.#busy = true;
    try {
      const done = this.#session.prompt(text);
      done.catch(() => {}); // surfaced via the race below
      while (true) {
        const msg = await Promise.race([
          this.#session.nextUpdate(),
          done.then((r) => ({ kind: 'stop', stopReason: r.stopReason })),
        ]);
        if (msg.kind === 'stop') return msg.stopReason;
        const u = msg.update;
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
          this.onEvent?.({ kind: 'text', text: u.content.text });
        } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
          this.onEvent?.({ kind: 'tool', title: u.title ?? u.toolCallId ?? 'tool', status: u.status ?? '' });
        }
      }
    } finally {
      this.#busy = false;
    }
  }

  kill() {
    this.#child?.kill('SIGKILL');
  }
}
