import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { fileURLToPath } from 'url';

/** test/fixtures, from the compiled dist-test/test/unit. */
export const FIXTURES = fileURLToPath(new URL('../../../test/fixtures/', import.meta.url));

/** Where pyrisco is checked out; the fake-panel tests are skipped without it. */
export const PYRISCO = process.env.PYRISCO_PATH ?? '';
export const HAVE_PYRISCO = PYRISCO !== '' && fs.existsSync(path.join(PYRISCO, 'tests', 'scripted_panel.py'));

/** pyrisco's ScriptedPanel, driven over stdin/stdout. */
export class FakePanel {
  port = 0;
  private proc!: ChildProcessWithoutNullStreams;
  private lines!: AsyncIterator<string>;

  static async start(options: Record<string, unknown> = {}): Promise<FakePanel> {
    const panel = new FakePanel();
    const script = path.join(FIXTURES, 'panel_server.py');
    panel.proc = spawn('python3', ['-I', script, PYRISCO, JSON.stringify(options)]);
    panel.proc.stderr.on('data', (d) => process.stderr.write(d));
    panel.lines = readline.createInterface({ input: panel.proc.stdout })[Symbol.asyncIterator]();
    const first = (await panel.lines.next()).value as string;
    panel.port = parseInt(first.split(' ')[1], 10);
    return panel;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async send(cmd: Record<string, unknown>): Promise<any> {
    this.proc.stdin.write(JSON.stringify(cmd) + '\n');
    const line = (await this.lines.next()).value as string;
    return JSON.parse(line).result;
  }

  push(body: string) {
    return this.send({ op: 'push', body }); 
  }
  received(): Promise<string[][]> {
    return this.send({ op: 'received' }); 
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  state(): Promise<any> {
    return this.send({ op: 'state' }); 
  }

  async stop(): Promise<void> {
    this.proc.stdin.end();
    await new Promise((resolve) => this.proc.once('exit', resolve));
  }
}

export async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) {
      return value;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor timed out');
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}
