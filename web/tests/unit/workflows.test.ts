import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** The rules CLAUDE.md sets for the workflows (CI/CD), checked on every pull request. */

const root = join(import.meta.dirname, '../../..');
const dir = join(root, '.github/workflows');
const read = (path: string) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const workflows = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((name) => ({ name, text: read(join(dir, name)) }));

/** Each step that uses an action: the line that names it, and all of the step. */
function uses(text: string): { action: string; line: string; step: string }[] {
  const steps = text.split(/\n(?= {6}- )/);
  return steps.flatMap((step) => {
    const line = /^[ -]*uses: .*$/m.exec(step)?.[0].trim();
    return line ? [{ line, step, action: /uses: ([^@\s]+)/.exec(line)?.[1] ?? '' }] : [];
  });
}

/** One job's text, by name. */
const job = (text: string, name: string) => new RegExp(`\\n  ${name}:\\n[\\s\\S]*?(?=\\n  [\\w-]+:\\n|$)`).exec(text)?.[0] ?? '';

describe('workflows', () => {
  it('there are some, and every action in them is seen here', () => {
    expect(workflows.map((w) => w.name).sort()).toEqual(['ci.yml', 'release.yml', 'web.yml']);
    for (const { name, text } of workflows) expect(uses(text).length, name).toBe(text.match(/\buses:/g)!.length);
  });

  it('pin every action to a full commit, with its version in a comment', () => {
    for (const { name, text } of workflows) {
      for (const { line } of uses(text)) expect(line, name).toMatch(/uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  });

  it('leave no Git credentials behind a checkout', () => {
    for (const { name, text } of workflows) {
      for (const { action, step } of uses(text)) if (action === 'actions/checkout') expect(step, name).toMatch(/\n {10}persist-credentials: false\b/);
    }
  });

  it('never run on events that give a stranger’s pull request secrets', () => {
    for (const { name, text } of workflows) expect(text, name).not.toMatch(/pull_request_target|workflow_run|issue_comment/);
  });

  it('keep the Cloudflare token to the deploy job, which uses no cache other jobs can write', () => {
    const web = workflows.find((w) => w.name === 'web.yml')!.text;
    const deploy = job(web, 'deploy');
    expect(deploy).toContain('secrets.CLOUDFLARE_API_TOKEN');
    expect(deploy).not.toMatch(/^\s*(cache|cache-dependency-path):/m);
    expect(deploy).not.toContain('actions/cache');
    for (const { text } of workflows) expect(text.replace(deploy, '')).not.toContain('secrets.CLOUDFLARE');
  });

  it('build Tack for Windows with the .NET it targets, one that is still supported', () => {
    const target = /<TargetFramework>net(\d+)\.0-windows</.exec(read(join(root, 'src/Tack/Tack.csproj')))![1];
    expect(Number(target)).toBeGreaterThanOrEqual(10); // .NET 8's support ended on 10 November 2026
    expect(read(join(root, 'tests/Tack.Tests/Tack.Tests.csproj'))).toContain(`<TargetFramework>net${target}.0-windows<`);
    for (const name of ['ci.yml', 'release.yml']) expect(workflows.find((w) => w.name === name)!.text).toContain(`dotnet-version: ${target}.0.x`);
    expect(read(join(root, 'build.ps1'))).toContain(`-net${target}.zip`);
  });
});
