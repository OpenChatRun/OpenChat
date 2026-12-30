import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = new URL('../../scripts/update-openchat.mjs', import.meta.url).pathname;
const person = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null' };
const run = (cwd: string, command: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...person, ...env } }).trim();

const packageJson = (name: string, version: string) => `{\n  "name": "${name}",\n  "version": "${version}"\n}\n`;
const config = (id: string, version: string, extra = '') => `{\n  "database_id": "${id}",\n${extra}  "a": 1,\n  "b": 2,\n  "c": 3,\n  "OPENCHAT_VERSION": "${version}"\n}\n`;

/** The project, with releases 1.0.0 and 1.1.0, and a copy of the first as Cloudflare makes one. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'oc-update-'));
  const [project, copy, remote, bin] = ['project', 'copy', 'remote.git', 'bin'].map((name) => join(root, name)) as [string, string, string, string];
  mkdirSync(join(project, '.github/workflows'), { recursive: true });
  const git = (...args: string[]) => run(project, 'git', args);
  const release = (version: string, app: string) => {
    writeFileSync(join(project, 'package.json'), packageJson('openchat', version));
    writeFileSync(join(project, 'wrangler.jsonc'), config('placeholder', version));
    writeFileSync(join(project, 'app.txt'), app);
    writeFileSync(join(project, '.github/workflows/ci.yml'), version);
    git('add', '-A');
    git('commit', '-qm', version);
    git('tag', '-a', `v${version}`, '-m', version);
  };
  git('init', '-q', '-b', 'main');
  release('1.0.0', 'one\n');
  cpSync(project, copy, { recursive: true, filter: (from) => !/\/(\.git|workflows)$/.test(from) });
  release('1.1.0', 'two\n');

  writeFileSync(join(copy, 'package.json'), packageJson('acme-chat', '1.0.0'));
  writeFileSync(join(copy, 'wrangler.jsonc'), config('acme-id', '1.0.0'));
  run(root, 'git', ['init', '-q', '--bare', remote]);
  run(copy, 'git', ['init', '-q', '-b', 'main']);
  run(copy, 'git', ['remote', 'add', 'origin', remote]);
  const commit = () => {
    run(copy, 'git', ['add', '-A']);
    run(copy, 'git', ['commit', '-qm', 'source repo import']);
  };
  commit();

  // A stand-in for gh, which writes down what it was asked and answers from GH_* variables.
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh
echo "$@" >> "${root}/gh.log"
case "$1 $2" in
  "pr list") echo "\${GH_PRS:-[]}" ;;
  "issue list") echo "[]" ;;
  "repo view") echo "https://github.com/acme/chat" ;;
  "pr create") cat > "${root}/body"; if [ -n "$GH_REFUSES" ]; then echo "GitHub Actions is not permitted to create or approve pull requests" >&2; exit 1; fi; echo "https://github.com/acme/chat/pull/1" ;;
  "issue create") cat > "${root}/body"; echo "https://github.com/acme/chat/issues/2" ;;
esac
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  const update = (args: string[] = [], env: Record<string, string> = {}) => run(copy, process.execPath, [script, ...args], { OPENCHAT_REPOSITORY: project, PATH: `${bin}:${process.env.PATH}`, ...env });
  return { root, project, copy, remote, commit, update, git, show: (file: string) => run(copy, 'git', ['show', `update-openchat/v1.1.0:${file}`]), read: (name: string) => readFileSync(join(root, name), 'utf8') };
}

// Each runs dozens of git commands, which a busy CI runner is slow to start.
describe('update-openchat', { timeout: 60_000 }, () => {
  it('brings a copy to the newest release, keeping its name and IDs, and its own .github', () => {
    const { copy, update, show } = setup();
    expect(update()).toContain('from v1.0.0 to v1.1.0');
    expect(show('app.txt')).toBe('two');
    expect(`${show('package.json')}\n`).toBe(packageJson('acme-chat', '1.1.0'));
    expect(`${show('wrangler.jsonc')}\n`).toBe(config('acme-id', '1.1.0'));
    expect(run(copy, 'git', ['ls-tree', '-r', '--name-only', 'update-openchat/v1.1.0'])).not.toContain('.github');
  });

  it('works again after an update was squashed, and says when there is nothing newer', () => {
    const { project, copy, update, git } = setup();
    update();
    run(copy, 'git', ['merge', '--squash', 'update-openchat/v1.1.0']);
    run(copy, 'git', ['commit', '-qm', 'Update OpenChat to v1.1.0 (#1)']);
    expect(update()).toContain('at v1.1.0, the newest release');
    writeFileSync(join(project, 'package.json'), packageJson('openchat', '1.10.0'));
    git('commit', '-qam', '1.10.0');
    git('tag', 'v1.10.0');
    expect(update()).toContain('from v1.1.0 to v1.10.0');
  });

  it('ignores a tag that is not on the main branch', () => {
    const { project, update, git } = setup();
    git('switch', '-q', '--detach');
    writeFileSync(join(project, 'package.json'), packageJson('openchat', '9.0.0'));
    git('commit', '-qam', '9.0.0');
    git('tag', 'v9.0.0');
    expect(update()).toContain('to v1.1.0');
  });

  it('offers an update as a pull request, a draft if it has conflicts', () => {
    const { copy, remote, commit, update, read } = setup();
    expect(update(['--publish'])).toContain('pull/1');
    expect(read('gh.log')).not.toContain('--draft');
    expect(run(remote, 'git', ['branch', '--list'])).toContain('update-openchat/v1.1.0');
    writeFileSync(join(copy, 'app.txt'), 'mine\n');
    commit();
    update(['--publish']);
    expect(read('gh.log')).toContain('--draft');
    expect(read('body')).toContain('- `app.txt`');
  });

  it('opens an issue with a link where workflows may not open pull requests', () => {
    const { update, read } = setup();
    expect(update(['--publish'], { GH_REFUSES: '1' })).toContain('issues/2');
    expect(read('body')).toContain('https://github.com/acme/chat/compare/main...update-openchat/v1.1.0?expand=1');
  });

  it('does not offer a release twice, so closing its pull request skips it', () => {
    const { update, read } = setup();
    expect(update(['--publish'], { GH_PRS: '[{"url":"https://github.com/acme/chat/pull/1","state":"CLOSED"}]' })).toContain('offered already');
    expect(read('gh.log')).not.toContain('pr create');
  });
});
