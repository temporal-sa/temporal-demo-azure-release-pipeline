// "Open a banner PR": runs the same scenario script a presenter would. The PR is left open, so the
// presenter merges it on GitHub and the release starts from a real merge. One run at a time.
import { spawn } from 'node:child_process';
import path from 'node:path';

export interface BannerRun {
  running: boolean;
  startedAt?: string;
  ok?: boolean;
  prUrl?: string;
  output?: string;
}

const REPO_ROOT = path.resolve(__dirname, '../..');

export class BannerShipper {
  private run: BannerRun = { running: false };

  constructor(private readonly command: string[] = ['scripts/scenario.sh', 'banner']) {}

  status(): BannerRun {
    return this.run;
  }

  /** Starts a run unless one is in progress. Resolves when the PR has been opened. */
  ship(): Promise<BannerRun> {
    if (this.run.running) return Promise.resolve(this.run);
    this.run = { running: true, startedAt: new Date().toISOString() };
    return new Promise((resolve) => {
      const [cmd, ...args] = this.command;
      const child = spawn(cmd, args, { cwd: REPO_ROOT, env: process.env });
      let output = '';
      child.stdout.on('data', (d) => (output += d));
      child.stderr.on('data', (d) => (output += d));
      let finished = false;
      const done = (ok: boolean, extra = '') => {
        if (finished) return; // 'error' can be followed by 'close'
        finished = true;
        output += extra;
        const prUrl = output.match(/Opened (https:\/\/\S+)/)?.[1];
        this.run = { running: false, startedAt: this.run.startedAt, ok, prUrl, output: output.trim() };
        resolve(this.run);
      };
      child.on('error', (err) => done(false, `\n${err.message}`));
      child.on('close', (code) => done(code === 0));
    });
  }
}
