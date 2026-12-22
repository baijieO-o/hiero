import { spawn } from 'node:child_process';
import { clearLine, cursorTo } from 'node:readline';
import { constants } from 'node:os';

const interactive = process.stdout.isTTY && process.stderr.isTTY && process.stdout.columns >= 54 &&
  !process.env.CI && process.env.TERM !== 'dumb';

for (const [label, command] of [
  ['Runtime', 'npm.cmd --silent run build'],
  ['Workbench', 'npm.cmd --silent run build:frontend -- -- --logLevel warn'],
]) {
  console.log(`                          ${label}`);
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], {
    windowsVerbatimArguments: true,
    stdio: interactive ? ['inherit', 'pipe', 'pipe'] : 'inherit',
  });
  const frames = '|/-\\';
  let frame = 0;
  let timer;
  const stop = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = undefined;
    cursorTo(process.stdout, 0);
    clearLine(process.stdout, 0);
  };
  if (interactive) {
    timer = setInterval(() => {
      cursorTo(process.stdout, 0);
      process.stdout.write(`                          ${frames[frame++ % frames.length]}  ${label}...`);
    }, 100);
    for (const [source, destination] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      source.on('data', (chunk) => {
        stop();
        destination.write(chunk);
      });
    }
  }
  const exitCode = await new Promise((resolve) => {
    child.once('error', (error) => {
      stop();
      console.error(`          ERROR: Cannot start ${label.toLowerCase()} build: ${error.message}`);
      resolve(1);
    });
    child.once('close', (code, signal) => {
      stop();
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
    });
  });
  if (exitCode !== 0) {
    console.error(`          ERROR: ${label} build failed (exit ${exitCode}).`);
    process.exitCode = exitCode;
    break;
  }
}
