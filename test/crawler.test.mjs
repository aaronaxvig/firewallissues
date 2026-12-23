import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadState, MIN_INTERVAL_MS, SITEMAP_URL, step } from '../crawler/crawler.mjs';
import { buildQueue, evaluatePage, parseIssueUrl, parseSitemap, recordSampleResult } from '../crawler/panos.mjs';

const BASE = 'https://docs.paloaltonetworks.com';
const NOW = Date.parse('2026-12-23T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const urlFor = (version, type = 'addressed') =>
    `${BASE}/ngfw/release-notes/12-1/x/pan-os-${version.replaceAll('.', '-')}-${type}-issues`;
const sitemap = entries => `<urlset>${entries.map(([url, date]) =>
    `<url><loc>${url}</loc><lastmod>${date}</lastmod></url>`).join('')}</urlset>`;
const table = ids => `<table><thead><tr><th>Issue ID</th><th>Description</th></tr></thead><tbody>${ids.map(id =>
    `<tr><td>PAN-${id}</td><td>Fixed an issue with ${id}.</td></tr>`).join('')}</tbody></table>`;
const pageHtml = (version, content, label = 'Addressed') =>
    `<html><body><h1>PAN-OS ${version} ${label} Issues</h1>${content}</body></html>`;

test('issue URLs map to versions and unrelated pages are ignored', () => {
    assert.deepEqual(parseIssueUrl(urlFor('12.1.11-h2')), { version: '12.1.11-h2', type: 'addressed' });
    assert.deepEqual(parseIssueUrl(urlFor('12.1.11', 'known')), { version: '12.1.11', type: 'known' });
    assert.equal(parseIssueUrl(
        `${BASE}/pan-os/10-1/pan-os-release-notes/a/pan-os-10-1-8-h6-adddressed-issues`
    ).version, '10.1.8-h6');
    for (const path of [
        'ngfw/release-notes/12-1/pan-os-12-1-11-known-and-addressed-issues',
        'pan-os/11-1/pan-os-admin/authentication/troubleshoot-authentication-issues',
        'plugins/pan-os-openconfig-plugin/openconfig-plugin-212/known-issues-in-openconfig-plugin-212',
    ]) {
        assert.equal(parseIssueUrl(`${BASE}/${path}`), null);
    }
    assert.equal(parseIssueUrl(urlFor('12.1.1').replace(BASE, 'https://example.com')), null);
});

test('queue is ordered by tier, date, then version', () => {
    const pages = parseSitemap(sitemap([
        [urlFor('12.1.1'), '2026-12-20'], [urlFor('12.1.2'), '2026-12-20'],
        [urlFor('12.1.3', 'known'), '2026-12-20'], [urlFor('12.1.4'), '2026-12-22'],
        [urlFor('12.1.9'), '2026-12-23'], [urlFor('12.1.10'), '2026-12-23'],
        [urlFor('12.1.5'), '2026-12-01'], [urlFor('12.1.6'), '2026-12-20'],
    ]));
    const old = '2026-12-10T00:00:00Z';
    const { queue } = buildQueue({
        pages,
        references: new Map([
            ['addressed/12.1.1', old], ['addressed/12.1.2', old], ['known/12.1.3', old],
            ['addressed/12.1.5', old], ['addressed/12.1.6', ''],
        ]),
        published: new Set(['addressed/12.1.4']),
    });
    assert.deepEqual(queue.map(page => `${page.tier} ${page.version}`), [
        'new 12.1.10', 'new 12.1.9', 'no-reference 12.1.4', 'known-changed 12.1.3', 'addressed-changed 12.1.2',
        'addressed-changed 12.1.1',
    ]);
});

test('pages already handled are requeued only when their date changes', () => {
    const url = urlFor('12.1.1');
    const queue = (date, result) => buildQueue({
        pages: parseSitemap(sitemap([[url, date]])),
        references: new Map(), published: new Set(),
        records: { [url]: { lastmod: '2026-12-20', result } },
    }).queue;
    assert.equal(queue('2026-12-20', 'no-table').length, 0);
    assert.equal(queue('2026-12-20', 'review').length, 0);
    assert.equal(queue('2026-12-21', 'no-table')[0].tier, 'no-reference');
});

function republishedBook() {
    const versions = Array.from({ length: 10 }, (_, i) => `12.1.${i + 1}`);
    const references = new Map(versions.map(version => [`addressed/${version}`, '2026-12-01T00:00:00Z']));
    const [records, samples] = [{}, {}];
    const plan = date => buildQueue({
        pages: parseSitemap(sitemap(versions.map(version => [urlFor(version), date]))),
        references, published: new Set(), records, samples,
    });
    const finish = (page, result) => {
        records[page.url] = { lastmod: page.lastmod, fetchedAt: `${page.lastmod}T01:00:00Z`, result };
        recordSampleResult(samples, page, result);
    };
    return { plan, finish, records };
}

test('an unchanged sample skips the rest of a republished book, and samples rotate', () => {
    const book = republishedBook();
    const seen = new Set();
    for (const date of ['2026-12-10', '2026-12-15', '2026-12-20', '2026-12-25', '2026-12-30']) {
        const { queue, held } = book.plan(date);
        assert.equal(queue.length, 3);
        assert.equal(held, 7);
        assert.ok(queue.some(page => page.version === '12.1.10'), 'always includes the newest release');
        queue.forEach((page, i) => {
            assert.equal(book.plan(date).queue.length, 3 - i);
            book.finish(page, 'unchanged');
            seen.add(page.version);
        });
        assert.deepEqual(book.plan(date), { queue: [], held: 0 });
    }
    assert.equal(seen.size, 10, 'five samples of the newest plus two others cover all ten pages');
});

test('one changed page in the sample queues the whole book', () => {
    const book = republishedBook();
    const [first, second] = book.plan('2026-12-10').queue;
    book.finish(first, 'unchanged');
    book.finish(second, 'written');
    assert.equal(book.plan('2026-12-10').queue.length, 8);
    // Another republish must not let a clean sample skip pages still owed.
    assert.equal(book.plan('2026-12-15').queue.length, 10);
});

test('a republish during sampling starts a new sample', () => {
    const book = republishedBook();
    book.finish(book.plan('2026-12-10').queue[0], 'unchanged');
    const { queue, held } = book.plan('2026-12-15');
    assert.equal(queue.length, 3);
    assert.equal(held, 7);
});

test('known and addressed pages, and small groups, are judged separately', () => {
    const versions = ['12.1.1', '12.1.2', '12.1.3', '12.1.4', '12.1.5'];
    const { queue, held } = buildQueue({
        pages: parseSitemap(sitemap([
            ...versions.map(version => [urlFor(version), '2026-12-20']),
            ...versions.slice(0, 2).map(version => [urlFor(version, 'known'), '2026-12-20']),
        ])),
        references: new Map(versions.flatMap(version =>
            ['known', 'addressed'].map(type => [`${type}/${version}`, '2026-12-01T00:00:00Z']))),
        published: new Set(),
    });
    assert.equal(queue.filter(page => page.type === 'known').length, 2);
    assert.equal(queue.filter(page => page.type === 'addressed').length, 3);
    assert.equal(held, 2);
});

test('page evaluation writes good tables and flags suspicious ones', async () => {
    const evaluate = (html, existing) => evaluatePage({ html, version: '12.1.1', type: 'addressed', existing });
    const good = await evaluate(pageHtml('12.1.1', table([1001, 1002])));
    assert.equal(good.result, 'written');
    assert.equal(good.issues, 2);
    assert.match(good.html, /^<table>/);

    assert.equal((await evaluate(pageHtml('12.1.1', table([1001, 1002])), good.html)).result, 'unchanged');
    assert.equal((await evaluate(pageHtml('12.1.1', table([1001, 1002, 1003])), good.html)).result, 'written');
    assert.equal((await evaluate(pageHtml('12.1.1', '<p>Improvements.</p>'))).result, 'no-table');

    for (const [html, existing, reason] of [
        [pageHtml('12.1.1-h1', table([1001])), undefined, /heading/],
        [pageHtml('12.1.10', table([1001])), undefined, /heading/],
        [pageHtml('12.1.1', table([1001]), 'Known'), undefined, /heading/],
        [pageHtml('12.1.1', table([1001])), good.html, /dropped from 2 to 1/],
        [pageHtml('12.1.1', ''), good.html, /no table/],
        [pageHtml('12.1.1', table([1001]) + table([1002])), undefined, /found 2/],
        [pageHtml('12.1.1', table([])), undefined, /no readable issues/],
    ]) {
        const outcome = await evaluate(html, existing);
        assert.equal(outcome.result, 'review');
        assert.match(outcome.reason, reason);
        assert.equal(outcome.html, undefined);
    }
});

async function sandbox(t, responses) {
    const root = await mkdtemp(join(tmpdir(), 'firewallissues-crawler-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const repoRoot = join(root, 'repo');
    const stateDir = join(root, 'state');
    await mkdir(join(repoRoot, 'reference', 'PAN-OS'), { recursive: true });
    const requests = [];
    const fetch = async url => {
        requests.push(url);
        const response = responses[url] ?? {};
        return new Response(response.body ?? '', { status: response.status ?? 200, headers: response.headers });
    };
    return { repoRoot, stateDir, requests, run: now => step({ repoRoot, stateDir, fetch, now }) };
}

test('step makes one request per interval: sitemap first, then pages, then idle', async t => {
    const url = urlFor('12.1.1');
    const box = await sandbox(t, {
        [SITEMAP_URL]: { body: sitemap([[url, '2026-12-20']]) },
        [url]: { body: pageHtml('12.1.1', table([1001])) },
    });
    assert.equal((await box.run(NOW)).action, 'sitemap');
    assert.equal((await box.run(NOW + 1000)).action, 'waiting');
    assert.equal((await box.run(NOW + MIN_INTERVAL_MS - 1)).action, 'waiting');
    assert.equal((await box.run(NOW + MIN_INTERVAL_MS)).result, 'written');
    assert.match(await readFile(join(box.repoRoot, 'reference/PAN-OS/addressed/12.1.1.html'), 'utf8'), /PAN-1001/);
    assert.equal((await box.run(NOW + 2 * MIN_INTERVAL_MS)).action, 'idle');
    assert.deepEqual(box.requests, [SITEMAP_URL, url]);
    assert.equal((await box.run(NOW + DAY)).action, 'sitemap');
});

test('a refusal pauses everything for at least a day and honours Retry-After', async t => {
    for (const [status, headers, pause] of [[403, {}, DAY], [429, { 'retry-after': '172800' }, 2 * DAY]]) {
        const box = await sandbox(t, { [SITEMAP_URL]: { status, headers } });
        assert.equal((await box.run(NOW)).action, 'error');
        assert.equal((await box.run(NOW + pause - 1)).action, 'paused');
        assert.equal(box.requests.length, 1);
        await box.run(NOW + pause);
        assert.equal(box.requests.length, 2);
    }
});

test('a page that keeps failing pauses the crawl, then is skipped', async t => {
    const [bad, good] = [urlFor('12.1.2'), urlFor('12.1.1')];
    const box = await sandbox(t, {
        [SITEMAP_URL]: { body: sitemap([[bad, '2026-12-20'], [good, '2026-12-20']]) },
        [bad]: { status: 500 },
        [good]: { body: pageHtml('12.1.1', table([1001])) },
    });
    for (let i = 0; i <= 3; i++) {
        await box.run(NOW + i * MIN_INTERVAL_MS);
    }
    assert.equal(loadState(box.stateDir).pages[bad].result, 'review');
    assert.equal((await box.run(NOW + 4 * MIN_INTERVAL_MS)).action, 'paused');
    const later = NOW + 3 * MIN_INTERVAL_MS + DAY;
    assert.equal((await box.run(later)).action, 'sitemap');
    assert.equal((await box.run(later + MIN_INTERVAL_MS)).url, good);
});

test('a missing or redirected page is flagged without being followed', async t => {
    const url = urlFor('12.1.1');
    const box = await sandbox(t, {
        [SITEMAP_URL]: { body: sitemap([[url, '2026-12-20']]) },
        [url]: { status: 301, headers: { location: `${BASE}/elsewhere` } },
    });
    await box.run(NOW);
    await box.run(NOW + MIN_INTERVAL_MS);
    assert.equal((await box.run(NOW + 2 * MIN_INTERVAL_MS)).action, 'idle');
    assert.equal(loadState(box.stateDir).pages[url].reason, 'HTTP 301');
    assert.equal(box.requests.length, 2);
});

test('a running step blocks another, and a stale lock is cleared', async t => {
    const box = await sandbox(t, { [SITEMAP_URL]: { body: sitemap([[urlFor('12.1.1'), '2026-12-20']]) } });
    await mkdir(box.stateDir, { recursive: true });
    await writeFile(join(box.stateDir, 'lock'), String(process.pid));
    assert.equal((await box.run(NOW)).action, 'busy');
    assert.equal(box.requests.length, 0);
    await writeFile(join(box.stateDir, 'lock'), '999999999');
    assert.equal((await box.run(NOW)).action, 'sitemap');
    assert.equal(existsSync(join(box.stateDir, 'lock')), false);
});
