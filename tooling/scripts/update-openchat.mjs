#!/usr/bin/env node
/**
 * Brings a copy of OpenChat made by the Deploy to Cloudflare button up to the newest release.
 *
 *   node tooling/scripts/update-openchat.mjs             makes the branch update-openchat/v<version>, to push and merge
 *   node tooling/scripts/update-openchat.mjs --publish   pushes it and opens a pull request, as the workflow does
 *
 * Cloudflare's copy shares no history with this project, so git cannot merge a release into it. What the copy
 * has is known, though: the version in its package.json names the release it came from, or was last updated to.
 * This merges from that release's tag. The result is one ordinary commit, so squashing the pull request is fine.
 *
 * Plain Node, git and gh, with no packages: it runs in a workflow that can write to the repository.
 */
/* global URLSearchParams */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROJECT = 'https://github.com/OpenChatRun/OpenChat';
/** The tests point this at a repository of their own. */
const SOURCE = process.env.OPENCHAT_REPOSITORY || `${PROJECT}.git`;
/** Where the project's main branch and tags are kept in the clone, apart from the copy's own. */
const REFS = 'refs/openchat';
const RELEASE = /^v(\d+)\.(\d+)\.(\d+)$/;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options });
  if (result.error) throw result.error;
  return result;
}
function check(command, args, options) {
  const result = run(command, args, options);
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(' ')} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
}
const git = (args, options) => check('git', args, options);

const newerFirst = (a, b) => {
  const [x, y] = [a, b].map((tag) => RELEASE.exec(tag).slice(1).map(Number));
  return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
};

/** The first "name" in a package.json is the package's own. The button changes it to the name chosen for the project. */
const NAME = /^(\s*"name":\s*)"[^"]*"/m;

/** `tree` with `text` as its `file`, written through an index of its own so that the checkout is left alone. */
function withFile(tree, file, text) {
  const dir = mkdtempSync(join(tmpdir(), 'update-openchat-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
    writeFileSync(join(dir, 'text'), text);
    const blob = git(['hash-object', '-w', '--no-filters', join(dir, 'text')]);
    git(['read-tree', tree], { env });
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { env });
    return git(['write-tree'], { env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `tree` with the copy's own .github, or none if it has none: a workflow's token may not change workflows. */
function withCopysGithub(tree) {
  const dir = mkdtempSync(join(tmpdir(), 'update-openchat-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(dir, 'index') };
    git(['read-tree', tree], { env });
    git(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '.github'], { env });
    if (run('git', ['rev-parse', '-q', '--verify', 'HEAD:.github']).status === 0) git(['read-tree', '--prefix=.github/', 'HEAD:.github'], { env });
    return git(['write-tree'], { env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const show = (ref, file) => run('git', ['show', `${ref}:${file}`]).stdout;

/** Merges `target` into the copy, from `base`. Conflicts are left marked in the files, and listed. */
function merge(base, target) {
  // The name sits beside the version, so left as it is, the button's change to it would conflict with every release.
  const copysPackage = show('HEAD', 'package.json');
  const theirName = NAME.exec(show(base, 'package.json'))[0];
  const copy = git(['commit-tree', withFile('HEAD^{tree}', 'package.json', copysPackage.replace(NAME, () => theirName)), '-p', 'HEAD', '-m', 'For the merge only']);

  const merged = run('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', `--merge-base=${base}`, copy, target]);
  if (merged.status > 1) throw new Error(`git merge-tree failed. It needs Git 2.40 or newer: ${merged.stderr.trim()}`);
  const [tree, ...conflicts] = merged.stdout.trim().split('\n');
  const named = withFile(tree, 'package.json', show(tree, 'package.json').replace(NAME, () => NAME.exec(copysPackage)[0]));
  return { tree: withCopysGithub(named), conflicts: conflicts.filter((file) => !file.startsWith('.github/')) };
}

function body(from, tag, conflicts) {
  const fix = conflicts.length === 0 ? '' : `\n**Not ready to merge.** Your copy and the release both changed these files. Edit them on this branch to keep what both need, and remove the conflict markers:\n\n${conflicts.map((file) => `- \`${file}\``).join('\n')}\n\nIn \`wrangler.jsonc\`, keep your own names and IDs, and take everything else from the release.\n`;
  return `Brings this copy of OpenChat from ${from} to ${tag}. [What is new](${PROJECT}/releases/tag/${tag}), and [everything since ${from}](${PROJECT}/compare/${from}...${tag}).\n${fix}\nMerging deploys it: Cloudflare builds this repository on every push to the main branch, and applies the database migrations first. Your Worker's names, IDs and secrets stay as they are.\n\nTo skip this release, close this pull request. The next release opens another.\n`;
}

function publish(from, tag, branch, conflicts) {
  const gh = (args, options) => run('gh', args, options);
  const title = `Update OpenChat to ${tag}`;
  const offered = JSON.parse(check('gh', ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'url,state']));
  const issues = JSON.parse(check('gh', ['issue', 'list', '--state', 'all', '--search', `"${title}" in:title`, '--json', 'url,state,title'])).filter((issue) => issue.title === title);
  const [earlier] = [...offered, ...issues];
  if (earlier) return console.log(`${tag} was offered already: ${earlier.url} (${earlier.state.toLowerCase()})`);

  git(['push', '--quiet', '--force', 'origin', `${branch}:refs/heads/${branch}`]);
  const main = git(['symbolic-ref', '--short', 'HEAD']);
  const text = body(from, tag, conflicts);
  const opened = gh(['pr', 'create', '--base', main, '--head', branch, '--title', title, '--body-file', '-', ...(conflicts.length > 0 ? ['--draft'] : [])], { input: text });
  if (opened.status === 0) return console.log(`Opened ${opened.stdout.trim()}`);
  // A new repository does not let workflows open pull requests until its settings allow it.
  if (!/not permitted to create/i.test(opened.stderr)) throw new Error(`gh pr create failed: ${opened.stderr.trim()}`);
  const repository = check('gh', ['repo', 'view', '--json', 'url', '--jq', '.url']);
  const link = `${repository}/compare/${main}...${branch}?${new URLSearchParams({ expand: '1', title })}`;
  const issue = check('gh', ['issue', 'create', '--title', title, '--body-file', '-'], {
    input: `**[Open the pull request](${link})** to update.\n\nGitHub does not let workflows in this repository open pull requests. To have the next one opened for you, tick **Allow GitHub Actions to create and approve pull requests** under Settings, Actions, General.\n\n---\n\n${text}`,
  });
  console.log(`Opened ${issue}`);
}

function main() {
  process.chdir(git(['rev-parse', '--show-toplevel']));
  git(['fetch', '--quiet', '--no-tags', '--prune', SOURCE, `+refs/heads/main:${REFS}/main`, `+refs/tags/v*:${REFS}/tags/v*`]);
  const { version } = JSON.parse(show('HEAD', 'package.json'));
  const from = `v${version}`;
  // A tag that is not on main is not a release, whoever made it.
  const releases = git(['for-each-ref', '--format=%(refname:lstrip=3)', '--merged', `${REFS}/main`, `${REFS}/tags`]).split('\n').filter((tag) => RELEASE.test(tag)).sort(newerFirst);
  if (!releases.includes(from)) throw new Error(`This copy says it is ${from}, which is not a release of OpenChat, so there is nothing to merge from.`);
  const [tag] = releases;
  if (tag === from) return console.log(`This copy is at ${from}, the newest release.`);

  const { tree, conflicts } = merge(`${REFS}/tags/${from}`, `${REFS}/tags/${tag}`);
  const branch = `update-openchat/${tag}`;
  const commit = git(['commit-tree', tree, '-p', 'HEAD', '-m', `Update OpenChat to ${tag}`]);
  if (process.argv.includes('--publish')) {
    git(['branch', '--force', branch, commit]);
    return publish(from, tag, branch, conflicts);
  }
  git(['branch', branch, commit]);
  console.log(`Made the branch ${branch}, from ${from} to ${tag}.`);
  if (conflicts.length > 0) console.log(`Your copy and the release both changed these files. Settle the conflict markers in them first:\n  ${conflicts.join('\n  ')}`);
  console.log(`Then:\n  git merge ${branch}\n  git push`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
