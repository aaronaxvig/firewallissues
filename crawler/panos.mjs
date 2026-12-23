/**
 * PAN-OS specific logic: which sitemap pages matter, what order to fetch them
 * in, and how to turn a page into a reference table. No network or disk access.
 */
import { createHash } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { format } from 'prettier';

const { window } = new JSDOM('<!doctype html><html><body></body></html>');
globalThis.DOMParser ??= window.DOMParser;
const { parseIssuesFromHtmlTable } = await import('../web/js/process.js');

// "add+ressed" because at least one published URL is misspelled "adddressed".
const ISSUE_URL = new RegExp(
    '^https://docs\\.paloaltonetworks\\.com/' +
    '(?:pan-os/\\d+-\\d+/pan-os-release-notes|ngfw/release-notes/\\d+-\\d+)/(?:[^/?#]+/)*' +
    'pan-os-(\\d+)-(\\d+)-(\\d+)(?:-(h\\d+))?-(known|add+ressed)-issues/?$'
);

export const TIERS = ['new', 'no-reference', 'known-changed', 'addressed-changed'];
export const SAMPLE_SIZE = 3;

export function parseIssueUrl(url) {
    const match = ISSUE_URL.exec(url);
    if (!match) {
        return null;
    }
    const [, major, minor, patch, hotfix, type] = match;
    return {
        version: `${major}.${minor}.${patch}${hotfix ? `-${hotfix}` : ''}`,
        type: type === 'known' ? 'known' : 'addressed',
    };
}

export function parseSitemap(xml) {
    const pages = [];
    for (const [, entry] of xml.matchAll(/<url>(.*?)<\/url>/gs)) {
        const url = /<loc>\s*([^<]+?)\s*<\/loc>/.exec(entry)?.[1].replaceAll('&amp;', '&');
        const parsed = url && parseIssueUrl(url);
        if (parsed) {
            const lastmod = /<lastmod>\s*([^<]+?)\s*<\/lastmod>/.exec(entry)?.[1] ?? '';
            pages.push({ url, lastmod, ...parsed });
        }
    }
    return pages;
}

export function compareVersions(a, b) {
    const parts = version => version.match(/\d+/g).map(Number);
    const [left, right] = [parts(a), parts(b)];
    for (let i = 0; i < 4; i++) {
        const difference = (left[i] ?? 0) - (right[i] ?? 0);
        if (difference) {
            return difference;
        }
    }
    return 0;
}

const isAfter = (a, b) => Date.parse(a) > Date.parse(b);

/** Pages that get new dates together: one kind of page for one release train. */
const groupOf = page => `${page.type}/${page.version.split('.').slice(0, 2).join('.')}`;

/**
 * The newest release, then the pages checked longest ago, so that repeated
 * samples work their way through the group. Ties are broken arbitrarily.
 */
function pickSample(pages, records) {
    const [newest, ...others] = [...pages].sort((a, b) => compareVersions(b.version, a.version));
    const lastFetched = page => records[page.url]?.fetchedAt ?? '';
    const hash = page => createHash('sha1').update(page.url).digest('hex');
    others.sort((a, b) =>
        lastFetched(a).localeCompare(lastFetched(b)) || hash(a).localeCompare(hash(b))
    );
    return [newest, ...others].slice(0, SAMPLE_SIZE).map(page => page.url);
}

/**
 * Palo Alto often gives every page for a release train a new date at once, so a
 * new date alone says little. Test a few pages from the group: fetch the rest
 * only if one of them really changed, otherwise accept their new dates.
 */
function sampleGroup(group, pages, records, samples) {
    const latest = pages.reduce((max, page) => (isAfter(page.lastmod, max) ? page.lastmod : max), pages[0].lastmod);
    let sample = samples[group];
    if (sample?.changed) {
        return pages;
    }
    const waiting = () => pages.filter(page => sample.urls.includes(page.url) && !(page.url in sample.results));
    const incomplete = () => waiting().length === 0 && Object.keys(sample.results).length < sample.urls.length;
    if (!sample || isAfter(latest, sample.latest) || incomplete()) {
        if (pages.length <= SAMPLE_SIZE) {
            delete samples[group];
            return pages;
        }
        sample = samples[group] = { latest, urls: pickSample(pages, records), results: {}, changed: false };
    }
    if (waiting().length === 0) {
        for (const page of pages) {
            records[page.url] = { result: 'assumed-unchanged', ...records[page.url], lastmod: page.lastmod };
        }
        delete samples[group];
    }
    return samples[group] ? waiting() : [];
}

/** Call with the outcome of every fetched page. */
export function recordSampleResult(samples, page, result) {
    const sample = samples[groupOf(page)];
    if (sample?.urls.includes(page.url)) {
        sample.results[page.url] = result;
        sample.changed ||= result !== 'unchanged';
    }
}

/**
 * references: Map of "type/version" to the ISO date the file was last committed
 *             ('' when unknown, which counts as up to date).
 * published:  Set of "type/version" that already have Markdown on the website.
 * records:    what the crawler remembers about each URL. Updated in place.
 * samples:    groups being tested for real changes. Updated in place.
 *
 * Returns { queue, held }, where held counts pages waiting on a sample.
 */
export function buildQueue({ pages, references, published, records = {}, samples = {} }) {
    const queue = [];
    const changed = new Map();
    for (const page of pages) {
        const key = `${page.type}/${page.version}`;
        const record = records[page.url];
        // Already dealt with, or else compare with when the file was committed.
        const checked = record?.lastmod ?? references.get(key);
        if (checked === undefined) {
            queue.push({ ...page, tier: published.has(key) ? 'no-reference' : 'new' });
        } else if (isAfter(page.lastmod, checked)) {
            if (record?.result === 'no-table') {
                queue.push({ ...page, tier: 'no-reference' });
            } else {
                const group = groupOf(page);
                changed.set(group, [...(changed.get(group) ?? []), { ...page, tier: `${page.type}-changed` }]);
            }
        }
    }

    for (const group of Object.keys(samples)) {
        if (!changed.has(group)) {
            delete samples[group];
        }
    }
    let held = 0;
    for (const [group, groupPages] of changed) {
        const selected = sampleGroup(group, groupPages, records, samples);
        queue.push(...selected);
        held += samples[group] ? groupPages.length - selected.length : 0;
    }

    queue.sort((a, b) =>
        TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier) ||
        b.lastmod.slice(0, 10).localeCompare(a.lastmod.slice(0, 10)) ||
        compareVersions(b.version, a.version) ||
        a.type.localeCompare(b.type)
    );
    return { queue, held };
}

export function parseIssues(html, type) {
    return parseIssuesFromHtmlTable(html, { type });
}

/**
 * Returns { result, reason?, issues?, html? } where result is one of:
 *   written    html should replace or create the reference file
 *   unchanged  same issues as the existing reference
 *   no-table   a valid page that lists no issues
 *   review     something looks wrong; do not touch the reference
 */
export async function evaluatePage({ html, version, type, existing }) {
    const { document } = new JSDOM(html).window;
    const review = reason => ({ result: 'review', reason });

    const label = type === 'known' ? 'Known' : 'Addressed';
    const headings = [...document.querySelectorAll('h1')].map(h => h.textContent.replace(/\s+/g, ' ').trim());
    const expected = new RegExp(`^PAN-OS ${version.replaceAll('.', '\\.')}\\b(?!-h\\d).*\\b${label}\\b`, 'i');
    if (!headings.some(heading => expected.test(heading))) {
        return review(`page heading does not match: ${headings.join(' | ') || '(none)'}`);
    }

    const tables = [...document.querySelectorAll('table')].filter(table => !table.parentElement.closest('table'));
    const issueTables = tables.filter(table =>
        /^issue id$/i.test(table.rows[0]?.cells[0]?.textContent.trim() ?? '')
    );
    if (tables.length === 0) {
        return existing ? review('page has no table but a reference exists') : { result: 'no-table' };
    }
    if (issueTables.length !== 1) {
        return review(`expected one issue table, found ${issueTables.length} of ${tables.length} tables`);
    }

    const table = issueTables[0].outerHTML;
    const issues = parseIssues(table, type);
    if (issues.length === 0) {
        return review('issue table has no readable issues');
    }

    if (existing) {
        const before = parseIssues(existing, type);
        if (JSON.stringify(before) === JSON.stringify(issues)) {
            return { result: 'unchanged', issues: issues.length };
        }
        if (issues.length < before.length * 0.8) {
            return review(`issue count dropped from ${before.length} to ${issues.length}`);
        }
    }

    const formatted = await format(table, { parser: 'html' });
    if (JSON.stringify(parseIssues(formatted, type)) !== JSON.stringify(issues)) {
        return review('formatting the table changed its content');
    }
    return { result: 'written', issues: issues.length, html: formatted };
}
