export const dracula = Object.freeze({
  text: '#f8f8f2',
  userFrame: '#50fa7b',
  recommended: '#50fa7b',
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

function textRows(text, color, width, x, bold, action) {
  return wrap(text, width).map(line => row(x, [ink(line, color, bold)], action));
}

function frameRows(content, width, x, color, top = '─'.repeat(width - 2)) {
  return [
    row(x, [ink(`╭${top}╮`, color)]),
    ...content.map(({ spans, action }) => {
      const used = spans.reduce((size, span) => size + cellWidth(span.text), 0);
      const padding = ' '.repeat(width - 3 - used);
      return row(x, [ink('│ ', color), ...spans, ink(`${padding}│`, color)], action);
    }),
    row(x, [ink(`╰${'─'.repeat(width - 2)}╯`, color)]),
  ];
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
      const time = safeText(message.time).replace(/\n/g, ' ');
      const timeWidth = cellWidth(time);
      const minimum = time && timeWidth + 5 <= max ? timeWidth + 5 : 8;
      const size = lines.reduce((size, line) => Math.max(size, cellWidth(line) + 4), minimum);
      const x = columns - size - 1;
      const top = time && timeWidth + 5 <= size
        ? `─ ${time} ${'─'.repeat(size - timeWidth - 5)}`
        : '─'.repeat(size - 2);
      const content = lines.map(line => row(x, [ink(line, dracula.user)]));
      rows.push(...frameRows(content, size, x, dracula.userFrame, top));
    } else if (message.role === 'approval') {
      rows.push(...textRows(body, dracula.warning, width, 1, true));
      rows.push(...message.choices.flatMap((option, index) => textRows(
        safeText(option.label).replace(/\n/g, ' '), dracula.user, width - 2, 3, true,
        { type: 'approval', message, index },
      )));
    } else if (message.role === 'error') {
      rows.push(...wrap(body, width).map(line => row(1, [ink(line, dracula.error)])));
    } else {
      const parts = parseReply(body);
      const hasDecision = parts.some(part => part.kind === 'decision');
      const bullet = '● ';
      const indent = cellWidth(bullet);
      const replyWidth = width - indent;
      const replyX = 1 + indent;
      let showBullet = true;
      const appendReply = lines => {
        if (showBullet) {
          const first = lines.shift();
          rows.push(row(1, [ink(bullet, dracula.user), ...first.spans]));
          showBullet = false;
        }
        rows.push(...lines);
      };
      for (const [index, part] of parts.entries()) {
        if (index) rows.push(row(0, []));
        if (part.kind === 'text') {
          const content = part.text.trim();
          const closing = hasDecision && index === parts.length - 1 &&
            /(?:^|\n)(Execute(?:, Recap)? or Keep Chatting)\?$/.exec(content);
          const prose = closing ? content.slice(0, closing.index).trimEnd() : content;
          if (prose) appendReply(textRows(prose, dracula.text, replyWidth, replyX));
          if (closing) {
            for (const label of closing[1].split(/, | or /)) {
              const action = { type: 'closing', message, label };
              rows.push(...textRows(label, dracula.user, replyWidth, replyX, true, action));
            }
          }
          continue;
        }
        const number = part.id.slice(1).slice(-2);
        const color = dracula.decision[(Number(number) + 3) % 4];
        const contentWidth = replyWidth - 4;
        const content = [
          ...textRows(`${part.id}  ${part.question}`, color, contentWidth, replyX, true),
          ...part.context.flatMap(line => textRows(line, color, contentWidth, replyX)),
          ...part.options.flatMap(option => textRows(
            `${option.key}) ${option.label}${option.recommended ? '  ·  Recommended' : ''}`,
            option.recommended ? dracula.recommended : color, contentWidth, replyX, option.recommended,
            { type: 'decision', message, part: index, id: part.id, key: option.key },
          )),
          ...part.risks.flatMap(line => textRows(`Risk: ${line}`, dracula.warning, contentWidth, replyX)),
        ];
        appendReply(frameRows(content, replyWidth, replyX, color));
      }
    }
    if (rows.length && rows.at(-1).spans.length) rows.push(row(0, []));
  }
  if (rows.at(-1)?.spans.length === 0) rows.pop();
  return rows;
}
