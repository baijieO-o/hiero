import { styleText } from 'node:util';

const color = process.stdout.isTTY && process.stdout.hasColors() &&
  !process.env.CI && process.env.TERM !== 'dumb';

console.log(`
    ── HIERO SYSTEM ${'─'.repeat(26)} BOOT ──

${[
  '      ╷ ╷ ─┬─ ╭── ╭─╮ ╭─╮     ──╮ ╭── ╭─╮ ╭─╮',
  '      ├─┤  │  ├─  ├─╯ │ │      ╱  ├─  ├─╯ │ │',
  '      ╵ ╵ ─┴─ ╰── ╵ ╲ ╰─╯     ╰── ╰── ╵ ╲ ╰─╯',
].map((row) => color ? styleText('magenta', row) : row).join('\n')}

    ${'─'.repeat(50)}
`);
