/**
 * PAN-OS specific logic: which sitemap pages matter, what order to fetch them
 * in, and how to turn a page into a reference table. No network or disk access.
 */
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

/**
 * references: Map of "type/version" to the ISO date the file was last committed
 *             ('' when unknown, which counts as up to date).
 * published:  Set of "type/version" that already have Markdown on the website.
 * records:    what the crawler remembers about each URL.
 */
export function buildQueue({ pages, references, published, records = {}, addressedRefreshesLeft = Infinity }) {
    const queue = [];
    for (const page of pages) {
        const key = `${page.type}/${page.version}`;
        const record = records[page.url];
        let tier;
        if (record?.lastmod !== undefined) {
            // Already dealt with (including "no table"): wait for a new date.
            if (!isAfter(page.lastmod, record.lastmod)) {
                continue;
            }
            tier = page.type === 'known' ? 'known-changed' : 'addressed-changed';
            if (record.result === 'no-table') {
                tier = 'no-reference';
            }
        } else if (!references.has(key)) {
            tier = published.has(key) ? 'no-reference' : 'new';
        } else if (isAfter(page.lastmod, references.get(key))) {
            tier = page.type === 'known' ? 'known-changed' : 'addressed-changed';
        } else {
            continue;
        }
        queue.push({ ...page, tier });
    }

    queue.sort((a, b) =>
        TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier) ||
        b.lastmod.slice(0, 10).localeCompare(a.lastmod.slice(0, 10)) ||
        compareVersions(b.version, a.version) ||
        a.type.localeCompare(b.type)
    );

    let refreshes = 0;
    return queue.filter(page => page.tier !== 'addressed-changed' || ++refreshes <= addressedRefreshesLeft);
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
