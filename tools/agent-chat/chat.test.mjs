import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { cellWidth, choose, dracula, layout, parseReply, safeText, wrap } from './layout.mjs';
import { terminalInput } from './input.mjs';

const decision = [
  '```decision',
  'D1 Which layout?',
  'This context stays in the box.',
  'A) Compact view',
  'B*) Full view',
  'risk: More vertical space.',
  '```',
].join('\n');

const textOf = row => row.spans.map(span => span.text).join('');

test('frames the user prompt on the right and shows a reply bullet on the left', () => {
  const columns = 70;
  const rows = layout([
    { role: 'user', text: 'Show the pane.', time: '15:41' },
    { role: 'assistant', text: 'Here is the pane.' },
  ], columns);
  assert.match(textOf(rows[0]), /^╭─ 15:41 ─+╮$/);
  assert.equal(textOf(rows[1]), '│ Show the pane. │');
  assert.match(textOf(rows[2]), /^╰─+╯$/);
  assert.ok(rows.slice(0, 3).every(row => row.x + cellWidth(textOf(row)) === columns - 1));
  assert.equal(rows[0].spans[0].color, '#50fa7b');
  assert.equal(rows[1].spans[1].color, '#bd93f9');
  assert.equal(rows.at(-1).x, 1);
  assert.equal(textOf(rows.at(-1)), '● Here is the pane.');
  assert.equal(rows.at(-1).spans[0].color, '#bd93f9');
  assert.equal(rows.at(-1).spans[1].color, '#f8f8f2');
});

test('aligns wrapped text and gives each reply one bullet', () => {
  const rows = layout([
    { role: 'assistant', text: 'First reply wraps at this width.' },
    { role: 'assistant', text: 'Second reply.' },
  ], 21);
  assert.deepEqual(rows.map(row => [row.x, textOf(row)]), [
    [1, '● First reply wraps'], [3, 'at this width.'], [0, ''], [1, '● Second reply.'],
  ]);
});

test('wraps CJK, emoji, combining marks and long tokens to pane width', () => {
  assert.equal(cellWidth('香港🦄e\u0301'), 7);
  for (const columns of [9, 12, 21, 70, 140]) {
    const rows = layout([
      {role: 'user', text: '香港🦄e\u0301 '.repeat(30), time: '15:41'},
      {role: 'assistant', text: decision},
    ], columns);
    assert.ok(rows.every(row => row.x + cellWidth(textOf(row)) < columns), `overflow at ${columns}`);
  }
  for (const width of [1, 2, 8]) {
    assert.ok(wrap('東京 😀 exceptionallylongfilename', width).every(row => cellWidth(row) <= width));
  }
});

test('renders decision context, recommended options and warnings and attaches exact option actions', () => {
  const rows = layout([{ role: 'assistant', text: `First reply.\n\n${decision}\n\nExecute, Recap or Keep Chatting?` }], 70);
  assert.equal(textOf(rows[0]), '● First reply.');
  assert.ok(rows.some(row => textOf(row).includes('This context stays in the box.')));
  assert.ok(rows.some(row => textOf(row).includes('Risk: More vertical space.')));
  const option = rows.find(row => row.action?.key === 'B');
  assert.equal(option.spans[0].text, '│ ');
  assert.equal(option.spans[1].color, dracula.recommended);
  assert.equal(option.spans[1].text, 'B) Full view  ·  Recommended');
  assert.equal(option.action.id, 'D1');
  assert.equal(rows.filter(row => textOf(row).startsWith('╭')).length, 1);
  assert.deepEqual(rows.filter(row => row.action?.type === 'closing').map(row => row.action.label), [
    'Execute', 'Recap', 'Keep Chatting',
  ]);
});

test('frames each decision in its own colour and preserves its option and risk styles', () => {
  const second = decision.replace('D1 Which layout?', 'D2 When should we start?');
  const message = { role: 'assistant', text: `${decision}\n\n${second}` };
  const rows = layout([message], 70);
  const frames = rows.flatMap(row => row.spans.filter(span => span.text.startsWith('╭')));
  assert.deepEqual(frames.map(span => span.color), dracula.decision.slice(0, 2));
  assert.equal(rows[0].spans[0].text, '● ');
  const option = rows.find(row => row.action?.id === 'D2' && row.action.key === 'A');
  assert.equal(option.spans[1].color, frames[1].color);
  assert.equal(option.spans[1].text, 'A) Compact view');
  assert.deepEqual(option.action, { type: 'decision', message, part: 1, id: 'D2', key: 'A' });
  assert.ok(rows.some(row => row.spans.some(span => span.text.startsWith('Risk:') && span.color === dracula.warning)));
});

test('shows unframed permission choices and keeps their actions', () => {
  const message = { role: 'approval', text: 'Run the check?', choices: [{ label: 'Allow once' }] };
  const rows = layout([message], 40);
  assert.deepEqual(rows.map(textOf), ['Run the check?', 'Allow once']);
  assert.deepEqual(rows[1].action, { type: 'approval', message, index: 0 });
});

test('does not expose actions for an incomplete, duplicate, or nested decision fence', () => {
  const samples = [
    decision.slice(0, -3),
    decision.replace('B*)', 'A*)'),
    '````markdown\n' + decision + '\n````',
  ];
  for (const sample of samples) {
    assert.deepEqual(parseReply(sample), [{ kind: 'text', text: sample }]);
    assert.ok(!layout([{ role: 'assistant', text: sample }], 80).some(row => row.action));
  }
});

test('stages or replaces only the affected decision choice in the draft', () => {
  assert.equal(choose('', 'D1', 'B'), 'D1B');
  assert.equal(choose('D1A note D2B', 'D1', 'B'), 'D1B note D2B');
  assert.equal(choose('note\nD11A', 'D1', 'B'), 'note\nD11A D1B');
});

test('strips provider terminal commands before rendering', () => {
  assert.equal(safeText('safe\x1b[2J\x1b]52;c;c2VjcmV0\x07text\x1bPbad\x1b\\\r\nline'), 'safetext\nline');
  assert.equal(safeText('safe\x1b]unterminated'), 'safe');
  assert.ok(layout([{ role: 'assistant', text: '\x9b2JX' }], 80).every(row => !textOf(row).includes('\x9b')));
});

test('decodes a split mouse click and bracketed paste without triggering Enter', () => {
  const events = [];
  const input = terminalInput(event => events.push(event));
  const sequence = Buffer.from('\x1b[<0;4;6m\x1b[200~first\r\n香港\rsecond\x1b[201~\r');
  for (const byte of sequence) input(Buffer.from([byte]));
  assert.deepEqual(events, [
    { kind: 'mouse', x: 3, y: 5 },
    { kind: 'text', text: 'first\n香港\nsecond' },
    { kind: 'key', key: 'enter' },
  ]);
});

test('can dismiss keyboard focus with Escape before another action', () => {
  const events = [];
  const input = terminalInput(event => events.push(event));
  input(Buffer.from('\x1b'));
  input(Buffer.from('\r'));
  assert.deepEqual(events, [
    { kind: 'key', key: 'escape' },
    { kind: 'key', key: 'enter' },
  ]);
});
