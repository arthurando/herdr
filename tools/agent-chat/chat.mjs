#!/usr/bin/env node
import { characters, cellWidth, choose, clip, dracula, layout } from './layout.mjs';
import { terminalInput } from './input.mjs';

const help = 'Usage: node chat.mjs <codex|agy> [--cwd <directory>]\n       node chat.mjs --demo';
const [provider, directoryFlag, directory, extra] = process.argv.slice(2);
const demo = provider === '--demo';

const cursorAt = (x, y) => `\x1b[${y + 1};${x + 1}H`;
const color = (hex, background = false) => {
  const components = hex.slice(1).match(/../g).map(pair => parseInt(pair, 16));
  return `\x1b[${background ? 48 : 38};2;${components.join(';')}m`;
};
const reset = '\x1b[0m';
const openTerminal = '\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h';
const closeTerminal = '\x1b[?2004l\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l' + reset;
const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function sameAction(left, right) {
  return left?.message === right?.message && left?.type === right?.type && (
    left?.type === 'approval' ? left.index === right.index :
    left?.type === 'decision' ? left.part === right.part && left.key === right.key :
    left?.label === right?.label
  );
}

async function chat(provider, cwd) {
  const { stdin, stdout } = process;
  const messages = [];
  const demoReply = [
    'The desktop pane is ready for review.',
    '',
    '```decision',
    'D1 Which view should open first?',
    'Both views use the same transcript.',
    'A) Open the compact view',
    'B*) Open the full conversation',
    'risk: The full view uses more vertical space.',
    '```',
    '',
    'Execute, Recap or Keep Chatting?',
  ].join('\n');
  const label = provider === 'codex' ? 'Codex' : provider === 'agy' ? 'AGY' : 'Agent Chat';
  const addUser = text => messages.push({ role: 'user', text, time: clock.format(new Date()) });
  if (!provider) {
    addUser('Show the layout and the decision controls.');
    messages.push({ role: 'assistant', text: demoReply });
  }

  let draft = [];
  let caret = 0;
  let viewportStart = null;
  let streaming = null;
  let focused = null;
  let busy = false;
  let ready = !provider;
  let closed = false;
  let painting;
  let visible = [];
  let top = 0;
  let lastStart = 0;
  let session;

  function schedule() {
    if (closed || painting) return;
    painting = setTimeout(() => {
      painting = undefined;
      render();
    }, 16);
  }

  function addError(text) {
    messages.push({ role: 'error', text });
    streaming = null;
    schedule();
  }

  function render() {
    const columns = Math.max(1, stdout.columns ?? 80);
    const height = Math.max(1, stdout.rows ?? 24);
    const lines = layout(messages, columns);
    const contentWidth = Math.max(1, columns - 4);
    const draftRows = [{ text: '', width: 0 }];
    let caretRow = 0;
    let caretCell = 0;
    for (const [index, part] of [...draft, ''].entries()) {
      let last = draftRows.at(-1);
      const width = cellWidth(part);
      if (part === '\n' || last.width + width > contentWidth) {
        draftRows.push({ text: '', width: 0 });
        last = draftRows.at(-1);
      }
      if (index === caret) {
        caretRow = draftRows.length - 1;
        caretCell = last.width;
      }
      if (part === '\n') {
        if (index === caret) {
          caretRow -= 1;
          caretCell = draftRows[caretRow].width;
        }
      } else if (width <= contentWidth) {
        last.text += part;
        last.width += width;
      }
    }
    const composerSize = Math.min(draftRows.length, 4, Math.max(1, height - 4));
    const composerStart = Math.min(Math.max(0, caretRow - composerSize + 1), draftRows.length - composerSize);
    const transcriptSize = Math.max(0, height - composerSize - 3);
    const endStart = Math.max(0, lines.length - transcriptSize);
    lastStart = Math.min(endStart, viewportStart ?? endStart);
    if (lastStart >= endStart) viewportStart = null;
    if (viewportStart !== null) viewportStart = lastStart;
    visible = lines.slice(lastStart, lastStart + transcriptSize);
    top = 1 + Math.max(0, transcriptSize - visible.length);

    let screen = '\x1b[?25l' + reset + color(dracula.background, true) + '\x1b[H\x1b[2J';
    const put = (x, y, text, shade) => {
      if (x >= columns || y >= height || y < 0) return '';
      return cursorAt(x, y) + color(shade) + clip(text, columns - x - Number(y === height - 1));
    };
    screen += put(1, 0, label, dracula.user);
    for (const [index, line] of visible.entries()) {
      const selected = line.action && focused && sameAction(line.action, focused);
      screen += cursorAt(line.x, top + index);
      for (const span of line.spans) {
        screen += (selected ? '\x1b[7m' : '') + (span.bold ? '\x1b[1m' : '') +
          color(span.color) + span.text + '\x1b[22;27m';
      }
    }

    const separator = height - composerSize - 2;
    screen += put(1, separator, '─'.repeat(Math.max(0, columns - 2)), '#6272a4');
    for (let i = 0; i < composerSize; i++) {
      const line = draftRows[composerStart + i];
      screen += put(1, separator + 1 + i, (i === 0 ? '› ' : '  ') + line.text, dracula.user);
    }
    if (!draft.length) screen += put(3, separator + 1, 'Write a message', dracula.muted);
    const awaiting = messages.some(message => message.role === 'approval' && message.choices.length > 0);
    const status = awaiting ? 'Permission required · Click or Tab to choose' :
      busy ? 'Waiting for reply…' : !ready ? 'Agent unavailable' :
      'Enter send · Ctrl+J newline · Tab choices';
    screen += put(1, height - 1, status, dracula.muted);
    if (!focused && separator >= 0) {
      screen += cursorAt(
        Math.min(columns - 1, 3 + caretCell),
        Math.min(height - 1, separator + 1 + caretRow - composerStart),
      ) + '\x1b[?25h';
    }
    stdout.write(screen);
  }

  function setDraft(text) {
    draft = characters(text);
    caret = draft.length;
    focused = null;
  }

  function act(action) {
    if (action.type === 'decision') {
      setDraft(choose(draft.join(''), action.id, action.key));
    } else if (action.type === 'closing') {
      setDraft(action.label);
    } else if (action.type === 'approval') {
      const choice = action.message.choices[action.index];
      if (choice) {
        action.message.choices = [];
        action.message.text += `\nSelected: ${choice.label}`;
        action.message.respond(choice.value);
      }
    }
    focused = null;
    schedule();
  }

  async function submit() {
    const message = draft.join('').trim();
    if (!message || busy || !ready) return;
    setDraft('');
    addUser(message);
    viewportStart = null;
    busy = true;
    schedule();
    try {
      if (session) await session.turn(message);
      else messages.push({ role: 'assistant', text: 'Demo only. No agent received this message.' });
    } catch (error) {
      addError(error.message);
    } finally {
      streaming = null;
      busy = false;
      schedule();
    }
  }

  async function exit() {
    if (closed) return;
    closed = true;
    clearTimeout(painting);
    stdin.off('data', input);
    stdout.off('resize', schedule);
    stdin.setRawMode(false);
    stdin.pause();
    stdout.write(closeTerminal);
    if (session) await session.close();
    process.exit();
  }

  const input = terminalInput(event => {
    if (closed) return;
    if (event.kind === 'mouse') {
      const row = visible[event.y - top];
      if (!row?.action) return;
      const start = row.x + (row.spans[0].text === '│ ' ? 2 : 0);
      const text = row.spans[row.spans[0].text === '│ ' ? 1 : 0].text;
      if (event.x >= start && event.x < start + cellWidth(text)) act(row.action);
      return;
    }
    if (event.kind === 'text' || event.key === 'newline') {
      const inserted = characters(event.text ?? '\n');
      draft = [...draft.slice(0, caret), ...inserted, ...draft.slice(caret)];
      caret += inserted.length;
      focused = null;
      schedule();
      return;
    }
    const { key } = event;
    if (key === 'exit') {
      void exit();
    } else if (key === 'enter') {
      if (focused) {
        const action = visible.find(line => line.action && sameAction(line.action, focused))?.action;
        if (action) act(action);
        focused = null;
      } else {
        void submit();
      }
    } else if (key === 'tab' || key === 'back-tab') {
      const actions = [];
      for (const { action } of visible) {
        if (action && !actions.some(other => sameAction(other, action))) actions.push(action);
      }
      const index = actions.findIndex(action => focused && sameAction(action, focused));
      const direction = key === 'tab' ? 1 : -1;
      const next = index < 0 && direction < 0 ? actions.length - 1 : index + direction;
      focused = actions[next] ?? null;
    } else {
      focused = null;
      if (key === 'page-up') viewportStart = Math.max(0, lastStart - Math.max(1, visible.length - 1));
      if (key === 'page-down') viewportStart = lastStart + Math.max(1, visible.length - 1);
      if (key === 'scroll-up') viewportStart = Math.max(0, lastStart - 3);
      if (key === 'scroll-down') viewportStart = lastStart + 3;
      if (key === 'left') caret = Math.max(0, caret - 1);
      if (key === 'right') caret = Math.min(draft.length, caret + 1);
      if (key === 'home') caret = 0;
      if (key === 'end') caret = draft.length;
      if (key === 'delete') draft.splice(caret, 1);
      if (key === 'backspace' && caret > 0) draft.splice(--caret, 1);
      if (key === 'clear') setDraft('');
    }
    schedule();
  });

  stdin.setRawMode(true);
  stdin.on('data', input);
  stdin.resume();
  stdout.write(openTerminal);
  stdout.on('resize', schedule);
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(signal, () => { void exit(); });

  if (provider) {
    busy = true;
    try {
      const { openSession } = await import('./session.mjs');
      if (closed) return;
      session = openSession(provider, cwd, {
        text(text) {
          if (!streaming) {
            streaming = { role: 'assistant', text: '' };
            messages.push(streaming);
          }
          streaming.text += text;
          schedule();
        },
        endMessage() {
          streaming = null;
        },
        error: addError,
        approval(detail, choices, respond) {
          streaming = null;
          messages.push({ role: 'approval', text: detail, choices, respond });
          viewportStart = null;
          schedule();
        },
      });
      schedule();
      await session.initialize();
      ready = true;
    } catch (error) {
      addError(error.message);
    } finally {
      busy = false;
    }
  }
  schedule();
}

if (provider === '--help' || provider === '-h') {
  console.log(help);
} else if ((!demo && provider !== 'codex' && provider !== 'agy') ||
  (directoryFlag && (demo || directoryFlag !== '--cwd' || !directory || extra))) {
  console.error(help);
  process.exitCode = 2;
} else if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error('Agent Chat needs a terminal pane. Use ssh -t for a remote pane.');
  process.exitCode = 2;
} else {
  await chat(demo ? null : provider, directory ?? process.cwd());
}
