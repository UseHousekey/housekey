import { createInterface } from 'node:readline/promises';
import { main, runCommand, type Io } from './cli.js';

const io: Io = {
  fetch,
  interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  ask: async (question) => {
    const readline = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await readline.question(question);
    } finally {
      readline.close();
    }
  },
  log: (line) => console.log(line),
  error: (line) => console.error(line),
  run: runCommand,
  cwd: process.cwd(),
  env: process.env,
};

process.exitCode = await main(process.argv.slice(2), io);
