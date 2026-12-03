import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const decisionInstructions = [
  'When asking me to choose, use a fenced decision block (```decision).',
  'Start with D1 and the question. Use A) and B) for choices, and B*) for a recommendation.',
  'Add a risk: line when relevant, and close the fence with ```. Number multiple decisions D1, D2, etc.',
].join(' ');

class Rpc {
  #id = 0;
  #pending = new Map();
  #failure;
  #closing = false;

  constructor(command, args, cwd, acp, event) {
    this.acp = acp;
    this.event = event;
    this.child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.closed = new Promise(resolve => this.child.once('close', resolve));
    this.child.once('error', error => this.fail(error));
    this.child.stdin.on('error', error => this.fail(error));
    this.child.once('close', (code, signal) => {
      this.fail(new Error(`Agent exited (${code ?? signal})`));
    });
    createInterface({ input: this.child.stdout }).on('line', line => this.receive(line));
  }

  receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (typeof message.method === 'string') {
      this.event(message);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message || 'Agent request failed'));
    else pending.resolve(message.result);
  }

  fail(error) {
    if (this.#failure) return;
    this.#failure = error;
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    this.event({ method: 'closed', params: { message: error.message, expected: this.#closing } });
  }

  send(message) {
    if (this.#failure || this.#closing) return;
    const wire = this.acp ? { jsonrpc: '2.0', ...message } : message;
    this.child.stdin.write(JSON.stringify(wire) + '\n');
  }

  request(method, params) {
    if (this.#failure || this.#closing) {
      return Promise.reject(this.#failure ?? new Error('Agent is closing'));
    }
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  async close() {
    if (this.#closing) return this.closed;
    this.#closing = true;
    if (this.child.exitCode !== null || this.child.signalCode !== null) return this.closed;
    this.child.kill();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 1500);
    try {
      await this.closed;
    } finally {
      clearTimeout(timer);
    }
  }
}

function providerChoice(label, value) {
  return { label, value };
}

function permissionRequest(codex, method, params, fileChanges) {
  if (!codex && method === 'session/request_permission') {
    const tool = params.toolCall;
    const command = tool?.rawInput?.command;
    const paths = (tool?.locations ?? []).map(location => location.path).filter(Boolean);
    const detail = [tool?.title, typeof command === 'string' ? command : null, ...paths]
      .filter(Boolean).join('\n');
    const choices = (params.options ?? [])
      .filter(option => option.kind === 'reject_once' || (option.kind === 'allow_once' && detail))
      .map(option => providerChoice(option.name, {
        outcome: { outcome: 'selected', optionId: option.optionId },
      }));
    choices.push(providerChoice('Cancel', { outcome: { outcome: 'cancelled' } }));
    return { detail: detail || 'Tool permission', choices };
  }

  if (codex && ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
    const target = params.command ?? fileChanges.get(params.itemId)?.join('\n') ?? params.grantRoot;
    const detail = [params.reason, target, params.cwd].filter(Boolean).join('\n');
    const choices = [providerChoice('Decline', { decision: 'decline' })];
    if (target) choices.unshift(providerChoice('Allow once', { decision: 'accept' }));
    return { detail: detail || 'File change permission', choices };
  }
}

function executable(provider) {
  if (provider === 'agy' && process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const userInstallation = join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
    if (existsSync(userInstallation)) return userInstallation;
  }
  return provider;
}

export function openSession(provider, cwd, output) {
  if (!['codex', 'agy'].includes(provider)) throw new Error(`Unknown provider: ${provider}`);
  const codex = provider === 'codex';
  let sessionId;
  let completion;
  let first = true;
  let turning = false;
  const streamedItems = new Set();
  const fileChanges = new Map();

  function onMessage({ id, method, params = {} }) {
    if (method === 'closed') {
      if (completion) completion.reject(new Error(params.message));
      else if (!params.expected && sessionId) output.error(params.message);
      return;
    }
    if (id !== undefined) {
      const request = permissionRequest(codex, method, params, fileChanges);
      if (!request) {
        rpc.send({ id, error: { code: -32601, message: 'Request not supported in the Herdr chat pane' } });
        output.error(`Unsupported agent request: ${method}`);
        return;
      }
      let answered = false;
      output.approval(request.detail, request.choices, value => {
        if (answered || !request.choices.some(choice => Object.is(choice.value, value))) return;
        answered = true;
        rpc.send({ id, result: value });
      });
      return;
    }
    if (codex) {
      if (params.threadId !== sessionId) return;
      if (method === 'item/started' && params.item?.type === 'fileChange') {
        fileChanges.set(params.item.id, params.item.changes.map(change => change.path));
      } else if (method === 'item/agentMessage/delta') {
        streamedItems.add(params.itemId);
        output.text(params.delta);
      } else if (method === 'item/completed' && params.item?.type === 'agentMessage') {
        if (!streamedItems.delete(params.item.id)) output.text(params.item.text);
        output.endMessage();
      } else if (method === 'turn/completed' && completion) {
        const error = params.turn?.error;
        if (error) completion.reject(new Error(error.message));
        else completion.resolve();
      }
    } else if (method === 'session/update' && params.sessionId === sessionId) {
      const update = params.update;
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        output.text(update.content.text);
      }
    }
  }

  const rpc = new Rpc(executable(provider), [codex ? 'app-server' : 'acp'], cwd, !codex, onMessage);
  return {
    async initialize() {
      if (codex) {
        await rpc.request('initialize', { clientInfo: { name: 'herdr_agent_chat', version: '0.1.0' } });
        rpc.send({ method: 'initialized' });
        const result = await rpc.request('thread/start', { cwd, developerInstructions: decisionInstructions });
        sessionId = result.thread.id;
      } else {
        await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
        try {
          const result = await rpc.request('session/new', { cwd, mcpServers: [] });
          sessionId = result.sessionId;
        } catch (error) {
          if (/authentication required/i.test(error.message)) {
            throw new Error('AGY needs sign-in. Run agy acp --login on the session host, then reopen this pane.', { cause: error });
          }
          throw error;
        }
      }
    },
    async turn(userText) {
      if (!sessionId) throw new Error('Agent has not started');
      if (turning) throw new Error('A turn is already active');
      turning = true;
      try {
        if (codex) {
          streamedItems.clear();
          fileChanges.clear();
          const done = new Promise((resolve, reject) => { completion = { resolve, reject }; });
          await Promise.all([
            rpc.request('turn/start', { threadId: sessionId, input: [{ type: 'text', text: userText, text_elements: [] }] }),
            done,
          ]);
        } else {
          const prompt = [{ type: 'text', text: userText }];
          if (first) prompt.unshift({ type: 'text', text: decisionInstructions });
          await rpc.request('session/prompt', { sessionId, prompt });
          first = false;
          output.endMessage();
        }
      } finally {
        turning = false;
        completion = null;
      }
    },
    close: () => rpc.close(),
  };
}
