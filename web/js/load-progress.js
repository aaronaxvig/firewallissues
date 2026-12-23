// Progress reporting for long loads, and a helper that keeps the page responsive during them.

const SHOW_DELAY_MS = 250;
const SLICE_MS = 6;

/** Lets the browser paint and handle input. Unlike a timer or animation frame, this isn't throttled in background tabs. */
function yieldToBrowser() {
    return new Promise(resolve => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () => {
            port1.close();
            resolve();
        };
        port2.postMessage(null);
    });
}

/**
 * Calls work(item) for every item, yielding every few milliseconds.
 * Returns false if isCancelled() became true before the end.
 */
export async function runInSlices(items, work, {
    isCancelled = () => false,
    pause = yieldToBrowser,
    now = () => performance.now()
} = {}) {
    let sliceEnd = now() + SLICE_MS;
    for (const item of items) {
        if (now() >= sliceEnd) {
            await pause();
            if (isCancelled()) {
                return false;
            }
            sliceEnd = now() + SLICE_MS;
        }
        work(item);
    }
    return !isCancelled();
}

/**
 * One bar's numbers. "weight" is the expected cost of an item, so the bar tracks time rather than item count.
 * A totalWeight above the sum of the items leaves room for a last step, see glideToEnd().
 */
export function createStage(unit) {
    return {
        unit,
        total: null,
        done: 0,
        cached: 0,
        totalWeight: 0,
        doneWeight: 0,
        start(total, totalWeight = total) {
            Object.assign(this, { total, totalWeight, done: 0, cached: 0, doneWeight: 0 });
        },
        advance(weight = 1) {
            this.done++;
            this.doneWeight += weight;
        },
        get fraction() {
            if (this.total === null) {
                return 0;
            }
            return this.totalWeight === 0 ? 1 : Math.min(1, this.doneWeight / this.totalWeight);
        },
        get label() {
            if (this.total === null) {
                return 'Waiting';
            }
            const cached = this.cached > 0 ? ` (${this.cached.toLocaleString()} cached)` : '';
            return `${this.done.toLocaleString()} / ${this.total.toLocaleString()} ${this.unit}${cached}`;
        }
    };
}

/**
 * Shows the stages in the panel, redrawn every frame, until finish() is called.
 * Loads that finish almost at once never show it.
 */
export function showProgress(panel, stages) {
    const views = Object.entries(stages).map(([name, stage]) => {
        const row = panel.querySelector(`[data-stage="${name}"]`);
        return {
            name,
            stage,
            bar: row.querySelector('[role="progressbar"]'),
            fill: row.querySelector('.load-progress-fill'),
            text: row.querySelector('.load-progress-text')
        };
    });
    let frame = 0;

    const draw = () => {
        views.forEach(({ stage, bar, fill, text }) => {
            const percent = Math.floor(stage.fraction * 100);
            const label = stage.total === null ? stage.label : `${stage.label} · ${percent}%`;
            fill.style.transition = '';
            fill.style.transform = `scaleX(${stage.fraction})`;
            if (text.textContent !== label) {
                text.textContent = label;
            }
            if (bar.getAttribute('aria-valuenow') !== String(percent)) {
                bar.setAttribute('aria-valuenow', String(percent));
            }
        });
    };
    const loop = () => {
        draw();
        frame = requestAnimationFrame(loop);
    };
    const timer = setTimeout(() => {
        panel.hidden = false;
        loop();
    }, SHOW_DELAY_MS);

    return {
        /**
         * Animates a bar to its end over the expected duration of work that blocks the page.
         * Resolves once the animation has started; the browser keeps it going without the page's help.
         */
        async glideToEnd(name, durationMs) {
            if (panel.hidden || document.hidden) {
                return;
            }
            cancelAnimationFrame(frame);
            draw();
            const { fill, text } = views.find(view => view.name === name);
            void fill.offsetWidth;
            fill.style.transition = `transform ${durationMs}ms linear`;
            fill.style.transform = 'scaleX(1)';
            text.textContent = 'Drawing the list';
            await new Promise(resolve => {
                // The timer is for a tab that gets hidden right now, where frames stop.
                setTimeout(resolve, 100);
                requestAnimationFrame(() => requestAnimationFrame(resolve));
            });
        },
        finish() {
            clearTimeout(timer);
            cancelAnimationFrame(frame);
            panel.hidden = true;
        }
    };
}
