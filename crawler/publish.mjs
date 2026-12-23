/** Collects the reference files the crawler has written into one pull request. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadState } from './crawler.mjs';
import { compareVersions, parseIssues } from './panos.mjs';

export const BRANCH = 'crawler-updates';
const TOPIC = 'panos-reference-updates';
const TITLE = 'Update PAN-OS reference files';
const REFERENCE_FILE = /^reference\/PAN-OS\/(addressed|known)\/([^/]+)\.html$/;
// Shared links store positions in this list, so additions must be committed in the order they are first published.
const MANIFEST = 'web/data/product-tree-manifest.json';
// The commit behind the last successful push.
const PUSHED_REF = 'refs/crawler/pushed';
const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_LISTED = 200;

function run(command, args, options = {}) {
    return execFileSync(command, args, {
        encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: COMMAND_TIMEOUT_MS,
        stdio: ['pipe', 'pipe', 'pipe'], ...options,
    });
}

/**
 * Rebuilds the site data and runs the tests in a throwaway worktree.
 * Returns what went wrong, if anything, and the rebuilt manifest, unless rebuilding failed.
 */
export function runChecks({ repoRoot, commit }) {
    const directory = mkdtempSync(join(tmpdir(), 'firewallissues-check-'));
    const worktree = join(directory, 'site');
    let manifest = null;
    try {
        run('git', ['worktree', 'add', '--detach', worktree, commit], { cwd: repoRoot });
        symlinkSync(join(repoRoot, 'node_modules'), join(worktree, 'node_modules'));
        run('npm', ['run', 'update:generated'], { cwd: worktree });
        manifest = readFileSync(join(worktree, MANIFEST), 'utf8');
        run('npm', ['test'], { cwd: worktree });
        return { problem: null, manifest };
    } catch (error) {
        const output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
        const failed = output.split('\n').filter(line => /^\s*not ok/.test(line));
        const problem = (failed.length ? failed : [error.message.split('\n')[0]]).slice(0, 10).join('\n');
        return { problem, manifest };
    } finally {
        rmSync(directory, { recursive: true, force: true });
        run('git', ['worktree', 'prune'], { cwd: repoRoot });
    }
}

const installDependencies = ({ repoRoot }) => run('npm', ['ci'], { cwd: repoRoot });

export function publish({ repoRoot, stateDir, check = runChecks, install = installDependencies }) {
    const git = (args, options) => run('git', args, { cwd: repoRoot, ...options });
    const line = (...args) => git(args).trim();
    const list = (...args) => git(args).split('\0').filter(Boolean);
    const blob = (commit, path) => {
        const entry = git(['ls-tree', commit, '--', path]);
        return entry ? entry.split(/\s+/)[2] : null;
    };

    // This resets the checkout, so insist on a clone set aside for the crawler.
    const branch = line('branch', '--show-current');
    if (branch !== BRANCH) {
        throw new Error(`publish must run on branch ${BRANCH}, not ${branch || 'a detached HEAD'}`);
    }
    const unexpected = [
        ...list('diff', '--name-only', '-z', 'HEAD'),
        ...list('ls-files', '--others', '--exclude-standard', '-z'),
    ].filter(path => !REFERENCE_FILE.test(path));
    if (unexpected.length) {
        throw new Error(`unexpected changes in the checkout: ${unexpected.slice(0, 5).join(', ')}`);
    }

    git(['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
    const main = line('rev-parse', 'origin/main');

    // Commit first, so that nothing below can lose the crawler's work.
    git(['add', '--all', '--', 'reference/PAN-OS']);
    if (list('diff', '--cached', '--name-only', '-z').length) {
        git(['commit', '--quiet', '-m', 'Crawler work in progress']);
    }
    const before = line('rev-parse', 'HEAD');
    const base = line('merge-base', before, main);
    const pushed = line('for-each-ref', '--format=%(objectname)', PUSHED_REF) || null;

    const files = [];
    const superseded = [];
    for (const path of list('diff', '--name-only', '-z', base, before, '--', 'reference/PAN-OS')) {
        const [ours, theirs] = [blob(before, path), blob(main, path)];
        if (ours === theirs) {
            continue;
        }
        // If main has what was last pushed, that was merged and ours is newer.
        // Any other difference is somebody's own edit, which wins.
        const merged = pushed && theirs !== null && theirs === blob(pushed, path);
        if (theirs !== blob(base, path) && !merged) {
            superseded.push(path);
            continue;
        }
        const [, type, version] = REFERENCE_FILE.exec(path);
        const count = id => parseIssues(git(['cat-file', 'blob', id]), type).length;
        files.push({ path, type, version, ours, issues: count(ours), previous: theirs && count(theirs) });
    }
    files.sort((a, b) => compareVersions(b.version, a.version) || a.type.localeCompare(b.type));

    // Build the new commit without touching the checkout, then switch in one go.
    const commitWith = (message, entries) => {
        const directory = mkdtempSync(join(tmpdir(), 'firewallissues-index-'));
        try {
            const env = { ...process.env, GIT_INDEX_FILE: join(directory, 'index') };
            git(['read-tree', main], { env });
            git(['update-index', '--add', '--index-info'], {
                env, input: entries.map(entry => `100644 ${entry.ours}\t${entry.path}\n`).join(''),
            });
            const tree = git(['write-tree'], { env }).trim();
            return git(['commit-tree', tree, '-p', main], { input: message }).trim();
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    };
    const provisional = files.length ? commitWith(`${TITLE}\n`, files) : main;
    git(['reset', '--quiet', '--hard', provisional]);
    if (!existsSync(join(repoRoot, 'node_modules')) ||
        blob(before, 'package-lock.json') !== blob(provisional, 'package-lock.json')) {
        install({ repoRoot });
    }

    const summary = { files: files.length, superseded };
    if (files.length === 0) {
        return { action: 'nothing', ...summary };
    }

    const { problem, manifest } = check({ repoRoot, commit: provisional });
    const entries = [...files];
    if (manifest !== null) {
        entries.push({ path: MANIFEST, ours: git(['hash-object', '-w', '--stdin'], { input: manifest }).trim() });
    }
    // The manifest can differ even if the files don't, when main has gained releases of its own.
    if (pushed && entries.every(entry => blob(pushed, entry.path) === entry.ours)) {
        return { action: 'already-pushed', ...summary };
    }

    const body = describe({ files, problem, superseded, state: loadState(stateDir) });
    const commit = commitWith(`${TITLE}\n\n${body}`, entries);
    git(['reset', '--quiet', '--hard', commit]);
    // Gitea uses the title and description only when this creates a pull
    // request. For updates, the commit message carries the current summary.
    git([
        'push', 'origin', `${commit}:refs/for/main`,
        '-o', `topic=${TOPIC}`, '-o', 'force-push=true', '-o', `title=${TITLE}`,
        '-o', `description={base64}${Buffer.from(body).toString('base64')}`,
    ], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    git(['update-ref', PUSHED_REF, commit]);
    return { action: 'pushed', ...summary, checks: problem ? 'failed' : 'passed' };
}

function describe({ files, problem, superseded, state }) {
    const section = (title, items) => {
        if (items.length === 0) {
            return '';
        }
        const more = items.length > MAX_LISTED ? [`- and ${items.length - MAX_LISTED} more`] : [];
        return `${title}\n\n${[...items.slice(0, MAX_LISTED).map(item => `- ${item}`), ...more].join('\n')}\n`;
    };
    const describeFile = file => `${file.version} ${file.type}: ${file.issues} issue${file.issues === 1 ? '' : 's'}` +
        (file.previous === null ? '' : ` (was ${file.previous})`);
    const reviews = Object.entries(state.pages)
        .filter(([, record]) => record.result === 'review')
        .map(([url, record]) => `${url}: ${record.reason}`);

    return [
        problem
            ? `WARNING: rebuilding the site or running its tests failed:\n\n${problem}\n`
            : 'The site data rebuilds and all tests pass with these files.\n',
        section('New:', files.filter(file => file.previous === null).map(describeFile)),
        section('Changed:', files.filter(file => file.previous !== null).map(describeFile)),
        section('Not included, because main has a different edit:', superseded),
        section('Pages that need a person to look (nothing was saved from them):', reviews),
        'Fetched by crawler/. If this pull request is updated later, the commit message has the current list.\n',
    ].filter(Boolean).join('\n');
}
