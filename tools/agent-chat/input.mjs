import { StringDecoder } from 'node:string_decoder';
import { safeText } from './layout.mjs';

const startPaste = '\x1b[200~';
const endPaste = '\x1b[201~';
const keySequences = new Map([
  ['\x1b[A', 'page-up'], ['\x1b[B', 'page-down'],
  ['\x1b[C', 'right'], ['\x1b[D', 'left'],
  ['\x1bOA', 'page-up'], ['\x1bOB', 'page-down'],
  ['\x1bOC', 'right'], ['\x1bOD', 'left'],
  ['\x1b[H', 'home'], ['\x1b[F', 'end'],
  ['\x1bOH', 'home'], ['\x1bOF', 'end'],
  ['\x1b[1~', 'home'], ['\x1b[4~', 'end'],
  ['\x1b[3~', 'delete'], ['\x1b[5~', 'page-up'], ['\x1b[6~', 'page-down'],
  ['\x1b[Z', 'back-tab'],
]);
const controls = new Map([
  ['\x01', 'home'], ['\x03', 'exit'], ['\x04', 'exit'], ['\x05', 'end'],
  ['\x08', 'backspace'], ['\t', 'tab'], ['\n', 'newline'], ['\r', 'enter'],
  ['\x15', 'clear'], ['\x7f', 'backspace'],
]);

export function terminalInput(onEvent) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let pasted = '';
  let inPaste = false;
  let escapeTimer;
  return chunk => {
    clearTimeout(escapeTimer);
    buffer += decoder.write(chunk);
    while (buffer) {
      if (inPaste) {
        const end = buffer.indexOf(endPaste);
        if (end === -1) {
          const tail = Math.min(endPaste.length - 1, buffer.length);
          pasted += buffer.slice(0, buffer.length - tail);
          buffer = buffer.slice(-tail);
          return;
        }
        onEvent({ kind: 'text', text: safeText((pasted + buffer.slice(0, end)).replace(/\r(?!\n)/g, '\n')) });
        pasted = '';
        inPaste = false;
        buffer = buffer.slice(end + endPaste.length);
        continue;
      }
      if (buffer.startsWith(startPaste)) {
        inPaste = true;
        buffer = buffer.slice(startPaste.length);
        continue;
      }
      if (buffer[0] === '\x1b') {
        if (buffer === '\x1b') {
          escapeTimer = setTimeout(() => {
            buffer = '';
            onEvent({ kind: 'key', key: 'escape' });
          }, 40);
          escapeTimer.unref();
          return;
        }
        if (buffer === '\x1bO') return;
        if (!/^\x1b[[O]/.test(buffer)) {
          onEvent({ kind: 'key', key: 'escape' });
          buffer = buffer.slice(1);
          continue;
        }
        const sequence = /^\x1b(?:\[[\x20-\x3f]*[\x40-\x7e]|O.)/.exec(buffer)?.[0];
        if (!sequence) {
          if (buffer.length < 64) return;
          buffer = '';
          continue;
        }
        const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(sequence);
        if (mouse) {
          const [, button, x, y, action] = mouse;
          const code = Number(button);
          if (action === 'm' && code === 0) onEvent({ kind: 'mouse', x: Number(x) - 1, y: Number(y) - 1 });
          if (action === 'M' && code === 64) onEvent({ kind: 'key', key: 'scroll-up' });
          if (action === 'M' && code === 65) onEvent({ kind: 'key', key: 'scroll-down' });
        } else if (keySequences.has(sequence)) {
          onEvent({ kind: 'key', key: keySequences.get(sequence) });
        }
        buffer = buffer.slice(sequence.length);
        continue;
      }
      if (controls.has(buffer[0])) {
        onEvent({ kind: 'key', key: controls.get(buffer[0]) });
        buffer = buffer.slice(1);
      } else {
        const text = /^[^\x00-\x1f\x7f]+/.exec(buffer)?.[0];
        if (text) onEvent({ kind: 'text', text: safeText(text) });
        buffer = buffer.slice(text?.length || 1);
      }
    }
  };
}
