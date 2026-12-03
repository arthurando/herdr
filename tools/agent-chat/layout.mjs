export const dracula = Object.freeze({
  background: '#282a36',
  text: '#f8f8f2',
  frame: '#50fa7b',
  user: '#bd93f9',
  muted: '#b7bad0',
  warning: '#ffb86c',
  error: '#ff5555',
  decision: ['#8be9fd', '#ff79c6', '#bd93f9', '#50fa7b'],
});

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function characters(text) {
  return Array.from(graphemes.segment(text), part => part.segment);
}

export function safeText(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, '')
    .replace(/(?:\x1b[P_^X]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/g, '')
    .replace(/(?:\x1b\[|\x9b)[\x20-\x3f]*[\x40-\x7e]?/g, '')
    .replace(/\x1b[\x20-\x2f]*[\x30-\x7e]?|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .replace(/\t/g, '    ');
}

function characterWidth(character) {
  if (/^[\p{Mark}\p{Cf}]+$/u.test(character)) return 0;
  const cp = character.codePointAt(0);
  const wide =
    /\p{Emoji_Presentation}|\uFE0F|\u20E3/u.test(character) ||
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd);
  return wide ? 2 : 1;
}

export function cellWidth(text) {
  return characters(text).reduce((sum, part) => sum + characterWidth(part), 0);
}

export function clip(text, width) {
  let used = 0;
  let result = '';
  for (const part of characters(text)) {
    used += characterWidth(part);
    if (used > width) break;
    result += part;
  }
  return result;
}

export function wrap(text, width) {
  return text.split('\n').flatMap(paragraph => {
    const rows = [];
    let line = '';
    let used = 0;
    for (const word of paragraph.match(/\s+|\S+/g) ?? []) {
      const wordWidth = cellWidth(word);
      if (used && used + wordWidth > width && !/^\s+$/.test(word)) {
        rows.push(line.trimEnd());
        line = '';
        used = 0;
      }
      for (let part of characters(word)) {
        let size = characterWidth(part);
        if (size > width) {
          part = '\ufffd';
          size = 1;
        }
        if (used + size > width) {
          rows.push(line.trimEnd());
          line = '';
          used = 0;
          if (part === ' ') continue;
        }
        line += part;
        used += size;
      }
    }
    if (line || !rows.length) rows.push(line.trimEnd());
    return rows;
  });
}

export function parseReply(text) {
  const parts = [];
  let outside = [];
  let fence;
  const pushText = lines => {
    if (lines.join('').trim()) parts.push({ kind: 'text', text: lines.join('\n') });
  };
  for (const line of safeText(text).split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence && marker) {
      fence = { marker: marker[1], decision: /^decision\s*$/i.test(marker[2].trim()), lines: [line] };
    } else if (fence) {
      if (marker && marker[1][0] === fence.marker[0] && marker[1].length >= fence.marker.length && !marker[2].trim()) {
        const decision = fence.decision && parseDecision(fence.lines.slice(1));
        if (decision) {
          pushText(outside);
          parts.push(decision);
          outside = [];
        } else {
          outside.push(...fence.lines, line);
        }
        fence = undefined;
      } else {
        fence.lines.push(line);
      }
    } else {
      outside.push(line);
    }
  }
  if (fence) outside.push(...fence.lines);
  pushText(outside);
  return parts;
}

function parseDecision(lines) {
  const [title, ...body] = lines.map(line => line.trim()).filter(Boolean);
  const header = /^(D[1-9]\d*)(?:\s*[:.\-–—]\s*|\s+)(.+)$/i.exec(title ?? '');
  if (!header) return null;
  const id = header[1].toUpperCase();
  const context = [];
  const options = [];
  const risks = [];
  for (const line of body) {
    const option = /^([A-Z])(\*)?\)\s*(.+)$/i.exec(line);
    const risk = /^risk\s*:\s*(.+)$/i.exec(line);
    if (option) {
      const key = option[1].toUpperCase();
      if (options.some(existing => existing.key === key)) return null;
      options.push({ key, label: option[3], recommended: Boolean(option[2]) });
    } else if (risk) {
      risks.push(risk[1]);
    } else {
      context.push(line);
    }
  }
  if (!options.length) return null;
  return { kind: 'decision', id, question: header[2], context, options, risks };
}

export function choose(draft, id, key) {
  const position = new RegExp(`(^|\\s)(${id}[A-Z])(?=\\s|$)`);
  if (position.test(draft)) return draft.replace(position, (_, gap) => gap + id + key);
  return draft + (draft && !/\s$/.test(draft) ? ' ' : '') + id + key;
}

const ink = (text, color, bold = false) => ({ text, color, bold });
const row = (x, spans, action) => ({ x, spans, action });

function frame({ rows, width, x, border, time }) {
  const top = time ? `─ ${time} ${'─'.repeat(width - time.length - 5)}` : '─'.repeat(width - 2);
  return [
    row(x, [ink(`╭${top}╮`, border)]),
    ...rows.map(line => {
      const used = cellWidth(line.span.text);
      return row(
        x,
        [ink('│ ', border), line.span, ink(' '.repeat(width - 3 - used) + '│', border)],
        line.action,
      );
    }),
    row(x, [ink(`╰${'─'.repeat(width - 2)}╯`, border)]),
  ];
}

function boxText(text, color, width, bold, action) {
  return wrap(text, width - 4).map(line => ({ span: ink(line, color, bold), action }));
}

export function layout(messages, columns) {
  const width = Math.max(1, columns - 2);
  const rows = [];
  for (const message of messages) {
    const body = safeText(message.text);
    if (width < 8) {
      rows.push(...wrap(body, width).map(line => row(0, [ink(line, dracula.text)])));
    } else if (message.role === 'user') {
      const max = Math.max(8, Math.floor(width * 0.75));
      const lines = wrap(body, max - 4);
      const widthNeeded = lines.reduce(
        (size, line) => Math.max(size, cellWidth(line) + 4),
        Math.max(8, (message.time?.length ?? 0) + 5),
      );
      const size = Math.min(max, widthNeeded);
      rows.push(...frame({
        width: size,
        x: columns - size - 1,
        border: dracula.frame,
        time: message.time && message.time.length + 5 <= size ? message.time : '',
        rows: lines.map(line => ({ span: ink(line, dracula.user) })),
      }));
    } else if (message.role === 'approval') {
      const actionRows = message.choices.flatMap((option, index) => boxText(
        `[ ${safeText(option.label).replace(/\n/g, ' ')} ]`, dracula.warning, width, true,
        { type: 'approval', message, index },
      ));
      rows.push(...frame({
        width, x: 1, border: dracula.warning,
        rows: [...boxText(body, dracula.text, width), ...actionRows],
      }));
    } else if (message.role === 'error') {
      rows.push(...wrap(body, width).map(line => row(1, [ink(line, dracula.error)])));
    } else {
      const parts = parseReply(body);
      const hasDecision = parts.some(part => part.kind === 'decision');
      for (const [index, part] of parts.entries()) {
        if (part.kind === 'text') {
          const content = part.text.trim();
          const closing = hasDecision && index === parts.length - 1 &&
            /(?:^|\n)(Execute(?:, Recap)? or Keep Chatting)\?$/.exec(content);
          const prose = closing ? content.slice(0, closing.index).trimEnd() : content;
          if (prose) rows.push(...wrap(prose, width).map(line => row(1, [ink(line, dracula.text)])));
          if (closing) {
            for (const label of closing[1].split(/, | or /)) {
              const action = { type: 'closing', message, label };
              rows.push(...wrap(`[ ${label} ]`, width).map(line => row(1, [ink(line, dracula.user, true)], action)));
            }
          }
          continue;
        }
        const number = part.id.slice(1).slice(-2);
        const border = dracula.decision[(Number(number) + 3) % 4];
        const pieces = [
          ...boxText(`${part.id}  ${part.question}`, border, width, true),
          ...part.context.flatMap(line => boxText(line, dracula.text, width)),
          ...part.options.flatMap(option => boxText(
            `[ ${option.key} ] ${option.label}${option.recommended ? '  ·  Recommended' : ''}`,
            option.recommended ? dracula.frame : dracula.text, width, option.recommended,
            { type: 'decision', message, part: index, id: part.id, key: option.key },
          )),
          ...part.risks.flatMap(line => boxText(`Risk: ${line}`, dracula.warning, width)),
        ];
        rows.push(...frame({ width, x: 1, border, rows: pieces }));
      }
    }
    if (rows.length && rows.at(-1).spans.length) rows.push(row(0, []));
  }
  if (rows.at(-1)?.spans.length === 0) rows.pop();
  return rows;
}
