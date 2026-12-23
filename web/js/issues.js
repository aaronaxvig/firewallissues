import { stripMarkdownFrontmatter } from './markdown.js';
import {
    BLANK_ISSUE_ID,
    normalizeIssueId,
    normalizeWhitespace,
    parseIssueLine as parseIssueLineValue
} from './issue-id.js';
import { createStage, runInSlices, showProgress } from './load-progress.js';
import { marked, Renderer } from '../vendor/marked.esm.js';

const summaryMarkdownRenderer = new Renderer();
summaryMarkdownRenderer.html = token => {
    return escapeHtml(typeof token === 'string' ? token : (token.raw || token.text || ''));
};

export function clearIssues() {
    document.getElementById('addressed-issues').innerHTML = '';
    document.getElementById('known-issues').innerHTML = '';
}

let socialRefsByIssueId = new Map();
const socialRefsReady = loadSocialRefs();
const issueFileDataCache = new Map();
const issueFilePromiseCache = new Map();

function loadSocialRefs() {
    return fetch('data/external_refs.json')
        .then(response => {
            if (!response.ok) {
                throw new Error(`Failed to load data/external_refs.json (${response.status})`);
            }
            return response.json();
        })
        .then(data => {
            socialRefsByIssueId = normalizeSocialRefs(data);
        })
        .catch(error => {
            console.warn('External refs unavailable:', error);
            socialRefsByIssueId = new Map();
        });
}

const SECTIONS = {
    addressed: { elementId: 'addressed-issues', versionKey: 'addressedIn', versionHeading: 'Addressed in' },
    known: { elementId: 'known-issues', versionKey: 'knownIn', versionHeading: 'Known in' }
};

// Building a row costs about as much as this many characters of summary, on top of its own summary.
const ROW_BASE_WEIGHT = 200;

// Time the browser needs to draw the finished tables, as a share of the time spent building them.
const DRAW_SHARE = 0.35;

let currentLoad = null;

// The browser reports here, just after each download, whether it used its own cache. Reading the page's list of
// resources instead would miss files, because browsers stop adding to it after 250.
if (typeof PerformanceObserver === 'function') {
    new PerformanceObserver(list => {
        list.getEntries().forEach(entry => {
            if (entry.transferSize === 0 && entry.decodedBodySize > 0 && currentLoad?.requestedUrls.delete(entry.name)) {
                currentLoad.stages.download.cached++;
            }
        });
    }).observe({ type: 'resource' });
}

/** Loads and shows the selected files. A newer call replaces one that is still running. */
export async function loadIssuesForCheckedPaths({
    issueTypeFilters,
    checkedFileRefs,
    applyIssueSearchFilter
}) {
    currentLoad?.progress.finish();
    clearIssues();
    applyIssueSearchFilter();

    const filesByType = {
        addressed: checkedFileRefs?.addressedFiles ?? [],
        known: checkedFileRefs?.knownFiles ?? []
    };
    const fileCount = filesByType.addressed.length + filesByType.known.length;
    if (fileCount === 0) {
        currentLoad = null;
        return;
    }

    const types = Object.keys(SECTIONS).filter(type => issueTypeFilters[type]);
    const stages = { download: createStage('files'), process: createStage('issues') };
    const load = {
        stages,
        requestedUrls: new Set(),
        progress: showProgress(document.getElementById('load-progress'), stages)
    };
    const isCancelled = () => currentLoad !== load;
    currentLoad = load;

    try {
        stages.download.start(types.reduce((sum, type) => sum + filesByType[type].length, 0));
        const issuesByType = await Promise.all(types.map(type =>
            loadIssuesFromFiles(filesByType[type], type, load)
        ));
        await socialRefsReady;
        if (isCancelled()) {
            return;
        }

        const sections = types.map((type, index) => ({
            ...SECTIONS[type],
            issues: dedupeIssues(issuesByType[index], SECTIONS[type].versionKey)
        }));
        const allIssues = sections.flatMap(section => section.issues);
        const buildWeight = allIssues.reduce((sum, issue) => sum + getRowWeight(issue), 0);
        stages.process.start(allIssues.length, buildWeight * (1 + DRAW_SHARE));

        // The rows stay out of the page until all are built. With thousands of them in it, every frame is slow.
        const buildStart = performance.now();
        for (const section of sections) {
            section.rows = document.createElement('tbody');
            const completed = await runInSlices(section.issues, issue => {
                section.rows.appendChild(createIssueRow(issue, section));
                stages.process.advance(getRowWeight(issue));
            }, { isCancelled });
            if (!completed) {
                return;
            }
        }

        await load.progress.glideToEnd('process', (performance.now() - buildStart) * DRAW_SHARE);
        if (isCancelled()) {
            return;
        }
        sections.forEach(showSection);
        applyIssueSearchFilter();
    } finally {
        if (!isCancelled()) {
            load.progress.finish();
            currentLoad = null;
        }
    }
}

async function loadIssuesFromFiles(fileRefs, issueType, { stages, requestedUrls }) {
    const issuesByFile = await Promise.all(fileRefs.map(async ({ productKey, fileName }) => {
        const filePath = `data/issues/${productKey}/${issueType}/${fileName}`;
        if (issueFileDataCache.has(filePath)) {
            stages.download.cached++;
        } else {
            requestedUrls.add(new URL(filePath, document.baseURI).href);
        }
        try {
            const data = await fetchIssueFile(filePath, fileName);
            const sourceVersion = getSourceVersionFromFileName(fileName);
            return normalizeIssuesFromPayload(data).map(issue => ({ ...issue, sourceVersion }));
        } catch (error) {
            console.error(`Error loading ${fileName}:`, error);
            return [];
        } finally {
            stages.download.advance();
        }
    }));
    return issuesByFile.flat();
}

function fetchIssueFile(filePath, fileName) {
    if (issueFileDataCache.has(filePath)) {
        return Promise.resolve(issueFileDataCache.get(filePath));
    }

    if (issueFilePromiseCache.has(filePath)) {
        return issueFilePromiseCache.get(filePath);
    }

    const request = fetch(filePath)
        .then(response => {
            if (!response.ok) {
                throw new Error(`Failed to load ${fileName}`);
            }

            if (/\.md$/i.test(fileName)) {
                return response.text().then(text => parseMarkdownIssues(text));
            }

            return response.json();
        })
        .then(data => {
            issueFileDataCache.set(filePath, data);
            issueFilePromiseCache.delete(filePath);
            return data;
        })
        .catch(error => {
            issueFilePromiseCache.delete(filePath);
            throw error;
        });

    issueFilePromiseCache.set(filePath, request);
    return request;
}

export function parseMarkdownIssues(markdownText) {
    const input = String(stripMarkdownFrontmatter(markdownText) || '');
    if (!input.trim()) {
        return [];
    }

    try {
        const tokens = marked.lexer(input, {
            gfm: true
        });

        const issues = [];
        let currentIssueId = '';
        let currentIssueBodyParts = [];
        let currentIssueResolvedBlocks = [];
        let currentIssueCaveatBlocks = [];

        const finalizeIssue = () => {
            if (!currentIssueId) {
                return;
            }

            const summaryBody = currentIssueBodyParts
                .join('')
                .replace(/\n{3,}/g, '\n\n')
                .trim();

            const summary = summaryBody;
            const resolved = currentIssueResolvedBlocks.join('\n\n').trim();
            const caveat = currentIssueCaveatBlocks.join('\n\n').trim();

            issues.push({
                id: currentIssueId,
                summary,
                resolved,
                caveat
            });
        };

        tokens.forEach(token => {
            if (token.type === 'heading' && token.depth === 2) {
                finalizeIssue();
                currentIssueId = String(token.text || '').trim();
                currentIssueBodyParts = [];
                currentIssueResolvedBlocks = [];
                currentIssueCaveatBlocks = [];
                return;
            }

            if (!currentIssueId) {
                return;
            }

            if (token.type === 'code' && String(token.lang || '').trim().toLowerCase() === 'resolved') {
                const resolvedText = String(token.text || '').trim();
                if (resolvedText) {
                    currentIssueResolvedBlocks.push(resolvedText);
                }
                return;
            }

            if (token.type === 'code' && String(token.lang || '').trim().toLowerCase() === 'caveat') {
                const caveatText = String(token.text || '').trim();
                if (caveatText) {
                    currentIssueCaveatBlocks.push(caveatText);
                }
                return;
            }

            if (token.type === 'space' || token.type === 'hr') {
                return;
            }

            if (typeof token.raw === 'string' && token.raw) {
                currentIssueBodyParts.push(token.raw);
                return;
            }

            if (typeof token.text === 'string' && token.text.trim()) {
                currentIssueBodyParts.push(`${token.text.trim()}\n\n`);
            }
        });

        finalizeIssue();
        return issues;
    } catch (error) {
        console.error('Marked token parser failed.', error);
        return [];
    }
}

function normalizeIssuesFromPayload(data) {
    if (Array.isArray(data)) {
        return data.map(item => {
            if (typeof item === 'string') {
                return parseIssueLine(item);
            }

            if (item && typeof item === 'object') {
                if (item.id && (item.description || item.summary)) {
                    return {
                        id: String(item.id).trim(),
                        summary: String(item.summary || item.description).trim(),
                        resolved: String(item.resolved || '').trim(),
                        caveat: String(item.caveat || '').trim()
                    };
                }

                return parseIssueLine(JSON.stringify(item));
            }

            return parseIssueLine(String(item));
        });
    }

    if (data && typeof data === 'object' && Array.isArray(data.issues)) {
        return data.issues.map(issue => {
            if (issue && typeof issue === 'object' && issue.id && issue.description) {
                return {
                    id: String(issue.id).trim(),
                    summary: String(issue.description).trim(),
                    resolved: String(issue.resolved || '').trim(),
                    caveat: String(issue.caveat || '').trim()
                };
            }
            return parseIssueLine(JSON.stringify(issue));
        });
    }

    if (data && typeof data === 'object') {
        return [parseIssueLine(JSON.stringify(data))];
    }

    return [];
}

function getRowWeight(issue) {
    return ROW_BASE_WEIGHT + issue.summary.length;
}

function showSection({ elementId, versionHeading, rows }) {
    const container = document.getElementById(elementId);
    if (rows.children.length === 0) {
        renderNone(container);
        return;
    }

    const table = document.createElement('table');
    table.className = 'issues-table issue-list-table';
    const headerRow = table.createTHead().insertRow();
    [['Issue ID', 'issue-id-col'], [versionHeading, 'issue-version-col'], ['Summary', '']].forEach(([heading, className]) => {
        const th = document.createElement('th');
        th.textContent = heading;
        th.className = className;
        headerRow.appendChild(th);
    });
    table.appendChild(rows);
    container.appendChild(table);
}

function createIssueRow(issue, { versionKey, versionHeading }) {
    const row = document.createElement('tr');
    row.className = 'issue-search-item';

    const idCell = row.insertCell();
    idCell.className = 'issue-id-col';
    idCell.dataset.label = 'Issue ID';
    idCell.textContent = issue.id;

    const versionCell = row.insertCell();
    versionCell.className = 'issue-version-col';
    versionCell.dataset.label = versionHeading;
    versionCell.textContent = issue[versionKey].join(', ');

    const summaryCell = row.insertCell();
    summaryCell.dataset.label = 'Summary';
    renderSummaryCell(summaryCell, issue);
    return row;
}

function addTableCellLabels(table) {
    const headers = Array.from(table.querySelectorAll('thead th')).map(th => th.textContent.trim());
    if (headers.length === 0) {
        return;
    }

    table.querySelectorAll('tbody tr').forEach(row => {
        Array.from(row.children).forEach((cell, idx) => {
            if (!(cell instanceof HTMLElement)) {
                return;
            }

            const label = headers[idx] || `Column ${idx + 1}`;
            cell.setAttribute('data-label', label);
        });
    });
}

function dedupeIssues(issues, versionKey) {
    const map = new Map();

    issues.forEach(issue => {
        const id = (issue.id || '').trim();
        const summary = (issue.summary || '').trim();
        const resolved = (issue.resolved || '').trim();
        const caveat = (issue.caveat || '').trim();
        if (!id) return;

        const dedupeKey = getIssueDedupeKey(id, summary, resolved, caveat);

        if (!map.has(dedupeKey)) {
            map.set(dedupeKey, { id, summary, resolved, caveat, [versionKey]: [] });
        }

        const entry = map.get(dedupeKey);
        if (!entry.summary && summary) {
            entry.summary = summary;
        }
        if (!entry.resolved && resolved) {
            entry.resolved = resolved;
        }
        if (!entry.caveat && caveat) {
            entry.caveat = caveat;
        }

        const version = (issue.sourceVersion || '').trim();
        if (version && !entry[versionKey].includes(version)) {
            entry[versionKey].push(version);
        }
    });

    return Array.from(map.values()).sort((a, b) => b.id.localeCompare(a.id));
}

function getIssueDedupeKey(id, summary, resolved, caveat) {
    const normalizedId = normalizeIssueId(id);

    if (normalizedId !== BLANK_ISSUE_ID) {
        return normalizedId;
    }

    const normalizedSummary = normalizeWhitespace(summary);
    const normalizedResolved = normalizeWhitespace(resolved);
    const normalizedCaveat = normalizeWhitespace(caveat);
    return `${normalizedId}|${normalizedSummary}|${normalizedResolved}|${normalizedCaveat}`;
}

function parseIssueLine(text) {
    return parseIssueLineValue(text);
}

function getSourceVersionFromFileName(fileName) {
    const value = String(fileName || '').trim();
    const underscoreIndex = value.indexOf('_');
    if (underscoreIndex > 0) {
        return value.slice(0, underscoreIndex);
    }

    return value.replace(/\.(json|md)$/i, '');
}

function renderSummaryCell(cell, issue) {
    cell.innerHTML = markdownSummaryToHtml(issue.summary, issue.resolved, issue.caveat);

    const refs = getSocialRefsForIssue(issue.id);
    if (!refs.length) {
        return;
    }

    const refsContainer = document.createElement('div');
    refsContainer.style.marginTop = '6px';

    refs.forEach((ref, index) => {
        const link = document.createElement('a');
        link.href = ref.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = `(${ref.label})`;

        refsContainer.appendChild(link);
        if (index < refs.length - 1) {
            refsContainer.appendChild(document.createTextNode(' '));
        }
    });

    cell.appendChild(refsContainer);
}

function getSocialRefsForIssue(issueId) {
    const normalizedIssueId = normalizeIssueId(issueId);
    if (!normalizedIssueId) {
        return [];
    }

    return socialRefsByIssueId.get(normalizedIssueId) || [];
}

function normalizeSocialRefs(data) {
    const map = new Map();
    if (!Array.isArray(data)) {
        return map;
    }

    data.forEach(entry => {
        if (!entry || typeof entry !== 'object') {
            return;
        }

        const id = String(entry.id || '').trim().toUpperCase();
        const url = String(entry.url || '').trim();
        const label = String(entry.display || '').trim() || 'Link';
        if (!id || !url) {
            return;
        }

        if (!map.has(id)) {
            map.set(id, []);
        }

        map.get(id).push({ label, url });
    });

    return map;
}

export function markdownSummaryToHtml(summaryText, resolvedText, caveatText) {
    const input = String(summaryText || '').trim();
    const resolved = String(resolvedText || '').trim();
    const caveat = String(caveatText || '').trim();

    if (!input && !resolved && !caveat) {
        return '';
    }

    const htmlParts = [];
    if (resolved) {
        htmlParts.push(`<div><strong>Resolved:</strong> ${escapeHtml(resolved)}</div>`);
    }
    if (caveat) {
        htmlParts.push(`<div><em>Caveat: ${escapeHtml(caveat)}</em></div>`);
    }

    if (input) {
        htmlParts.push(renderMarkdownBodyToHtml(input));
    }
    return htmlParts.join('');
}

function renderMarkdownBodyToHtml(markdownText) {
    const input = String(markdownText || '').trim();
    if (!input) {
        return '';
    }

    const html = marked.parse(input, {
        gfm: true,
        async: false,
        renderer: summaryMarkdownRenderer
    });
    return addIssueTableClasses(typeof html === 'string' ? html : '');
}

function addIssueTableClasses(html) {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    doc.querySelectorAll('table').forEach(table => {
        table.classList.add('issues-table');
        addTableCellLabels(table);
    });
    return doc.body.innerHTML;
}

function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function renderNone(container) {
    const li = document.createElement('li');
    li.textContent = 'None';
    li.style.fontStyle = 'italic';
    li.style.color = '#999';
    container.appendChild(li);
}
