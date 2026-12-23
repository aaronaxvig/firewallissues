import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BRANCH, publish } from '../crawler/publish.mjs';

const table = (...ids) => `<table><tr><th>Issue ID</th><th>Description</th></tr>${ids.map(id =>
    `<tr><td>PAN-10000${id}</td><td>Fixed ${id}.</td></tr>`).join('')}</table>\n`;
const MANIFEST = 'web/data/product-tree-manifest.json';
const file = (version, type = 'addressed') => `reference/PAN-OS/${type}/${version}.html`;

function sandbox(t) {
    const root = mkdtempSync(join(tmpdir(), 'firewallissues-publish-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const [remote, person, clone] = ['remote.git', 'person', 'clone'].map(name => join(root, name));
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
    const write = (cwd, path, content) => {
        mkdirSync(dirname(join(cwd, path)), { recursive: true });
        writeFileSync(join(cwd, path), content);
    };
    const identify = cwd => {
        git(cwd, 'config', 'user.name', 'Test');
        git(cwd, 'config', 'user.email', 'test@example.com');
        git(cwd, 'config', 'commit.gpgsign', 'false');
    };
    git(root, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
    git(remote, 'config', 'receive.advertisePushOptions', 'true');
    git(root, 'clone', '--quiet', remote, person);
    identify(person);
    const commitToMain = files => {
        git(person, 'pull', '--quiet', '--ff-only', 'origin', 'main');
        for (const [path, content] of Object.entries(files)) {
            write(person, path, content);
        }
        git(person, 'add', '--all');
        git(person, 'commit', '--quiet', '-m', 'edit');
        git(person, 'push', '--quiet', 'origin', 'HEAD:main');
    };
    git(person, 'switch', '--quiet', '-C', 'main');
    write(person, 'package-lock.json', '{}\n');
    write(person, '.gitignore', 'node_modules/\n');
    write(person, file('12.1.1'), table(1, 2));
    write(person, MANIFEST, 'start\n');
    git(person, 'add', '--all');
    git(person, 'commit', '--quiet', '-m', 'start');
    git(person, 'push', '--quiet', 'origin', 'main');
    git(root, 'clone', '--quiet', remote, clone);
    identify(clone);
    git(clone, 'switch', '--quiet', '-c', BRANCH);
    mkdirSync(join(clone, 'node_modules'));

    const box = {
        clone, commitToMain, installs: 0, problem: null, manifest: 'start\n',
        git: (...args) => git(clone, ...args),
        crawl: (path, content) => write(clone, path, content),
        run: () => publish({
            repoRoot: clone, stateDir: join(root, 'state'),
            check: () => ({ problem: box.problem, manifest: box.manifest }), install: () => { box.installs++; },
        }),
        // A plain remote keeps the pushed ref, where Gitea turns it into a pull request.
        takePullRequest: () => {
            const names = git(remote, 'diff', '--name-only', 'main...refs/for/main').split('\n').filter(Boolean);
            const message = git(remote, 'log', '-1', '--format=%B', 'refs/for/main');
            const commits = Number(git(remote, 'rev-list', '--count', 'main..refs/for/main'));
            const merge = () => git(remote, 'update-ref', 'refs/heads/main', sha);
            const sha = git(remote, 'rev-parse', 'refs/for/main');
            git(remote, 'update-ref', '-d', 'refs/for/main');
            return { names, message, commits, merge };
        },
        state: pages => write(root, 'state/state.json', JSON.stringify({ pages })),
    };
    return box;
}

test('new files become one commit on main, and later files update it', t => {
    const box = sandbox(t);
    assert.equal(box.run().action, 'nothing');

    box.crawl(file('12.1.2'), table(3));
    box.crawl(file('12.1.1'), table(1, 2, 4));
    box.state({ 'https://example.com/odd': { result: 'review', reason: 'strange heading' } });
    assert.deepEqual(box.run(), { action: 'pushed', files: 2, superseded: [], checks: 'passed' });
    let request = box.takePullRequest();
    assert.deepEqual(request.names, [file('12.1.1'), file('12.1.2')]);
    assert.match(request.message, /New:\n\n- 12\.1\.2 addressed: 1 issue\n/);
    assert.match(request.message, /Changed:\n\n- 12\.1\.1 addressed: 3 issues \(was 2\)/);
    assert.match(request.message, /example\.com\/odd: strange heading/);
    assert.equal(box.git('status', '--porcelain'), '');

    assert.equal(box.run().action, 'already-pushed');

    box.crawl(file('12.1.3', 'known'), table(5));
    box.commitToMain({ 'package-lock.json': '{"new": 1}\n' });
    assert.equal(box.run().files, 3);
    request = box.takePullRequest();
    assert.equal(request.commits, 1);
    assert.equal(request.names.length, 3);
    assert.equal(box.installs, 1, 'installs dependencies when main changed them');
});

test('after a merge only newer work is published', t => {
    const box = sandbox(t);
    box.crawl(file('12.1.2'), table(3));
    box.crawl(file('12.1.3'), table(4));
    box.run();
    box.takePullRequest().merge();
    box.crawl(file('12.1.2'), table(3, 9));
    assert.equal(box.run().files, 1);
    const request = box.takePullRequest();
    assert.deepEqual(request.names, [file('12.1.2')]);
    request.merge();
    assert.equal(box.run().action, 'nothing');
    assert.equal(box.git('rev-parse', 'HEAD'), box.git('rev-parse', 'origin/main'));
});

test('the list behind shared links is published with the files', t => {
    const box = sandbox(t);
    box.crawl(file('12.1.2'), table(3));
    box.manifest = 'start\n12.1.2\n';
    box.run();
    assert.deepEqual(box.takePullRequest().names, [file('12.1.2'), MANIFEST]);
    assert.equal(box.git('show', `HEAD:${MANIFEST}`), 'start\n12.1.2');
    assert.equal(box.run().action, 'already-pushed');

    // Somebody else adds a release first, so the crawler's has to move after it.
    box.commitToMain({ [MANIFEST]: 'start\nother\n' });
    box.manifest = 'start\nother\n12.1.2\n';
    assert.equal(box.run().action, 'pushed');
    assert.deepEqual(box.takePullRequest().names, [file('12.1.2'), MANIFEST]);

    box.manifest = null;
    box.problem = 'rebuild failed';
    box.crawl(file('12.1.3'), table(4));
    assert.equal(box.run().checks, 'failed');
    assert.equal(box.git('show', `HEAD:${MANIFEST}`), 'start\nother');
});

test('an edit made on main wins over the crawler', t => {
    const box = sandbox(t);
    box.crawl(file('12.1.1'), table(1));
    box.crawl(file('12.1.2'), table(3));
    box.commitToMain({ [file('12.1.1')]: table(1, 2, 7) });
    const result = box.run();
    assert.deepEqual(result.superseded, [file('12.1.1')]);
    assert.deepEqual(box.takePullRequest().names, [file('12.1.2')]);
    assert.equal(readFileSync(join(box.clone, file('12.1.1')), 'utf8'), table(1, 2, 7));
});

test('failed checks are reported in the pull request', t => {
    const box = sandbox(t);
    box.problem = 'not ok 3 - something';
    box.crawl(file('12.1.2'), table(3));
    assert.equal(box.run().checks, 'failed');
    assert.match(box.takePullRequest().message, /WARNING[^]*not ok 3 - something/);
});

test('a failed push loses nothing and is retried', t => {
    const box = sandbox(t);
    box.crawl(file('12.1.2'), table(3));
    const url = box.git('remote', 'get-url', '--push', 'origin');
    box.git('remote', 'set-url', '--push', 'origin', '/nonexistent');
    assert.throws(box.run);
    box.git('remote', 'set-url', '--push', 'origin', url);
    assert.equal(box.run().action, 'pushed');
});

test('it refuses a checkout that is not set aside for the crawler', t => {
    const box = sandbox(t);
    box.crawl('README.md', 'my notes');
    assert.throws(box.run, /unexpected changes in the checkout: README\.md/);
    assert.equal(readFileSync(join(box.clone, 'README.md'), 'utf8'), 'my notes');
    rmSync(join(box.clone, 'README.md'));
    box.git('switch', '--quiet', 'main');
    assert.throws(box.run, /must run on branch crawler-updates, not main/);
});
