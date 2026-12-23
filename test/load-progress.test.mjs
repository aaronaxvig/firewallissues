import assert from 'node:assert/strict';
import test from 'node:test';
import { createStage, runInSlices } from '../web/js/load-progress.js';

test('a stage reports weighted progress and only reaches 1 when every item is done', () => {
    const stage = createStage('issues');
    assert.equal(stage.fraction, 0);
    assert.equal(stage.label, 'Waiting');

    stage.start(3, 10);
    stage.advance(1);
    assert.equal(stage.fraction, 0.1);
    stage.advance(4);
    assert.equal(stage.fraction, 0.5);
    assert.equal(stage.label, '2 / 3 issues');
    stage.advance(5);
    assert.equal(stage.fraction, 1);
});

test('a stage mentions cached items only when there are some', () => {
    const stage = createStage('files');
    stage.start(1200);
    assert.equal(stage.label, '0 / 1,200 files');
    stage.cached = 1100;
    assert.equal(stage.label, '0 / 1,200 files (1,100 cached)');
});

test('a stage with nothing to do is complete', () => {
    const stage = createStage('issues');
    stage.start(0);
    assert.equal(stage.fraction, 1);
});

test('runInSlices handles every item in order and pauses when a slice is used up', async () => {
    let time = 0;
    let pauses = 0;
    const seen = [];
    const completed = await runInSlices([1, 2, 3, 4, 5, 6], item => {
        seen.push(item);
        time += 3;
    }, { now: () => time, pause: async () => { pauses++; } });

    assert.equal(completed, true);
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 6]);
    assert.equal(pauses, 2);
});

test('runInSlices stops at the next pause once cancelled', async () => {
    let time = 0;
    const seen = [];
    const completed = await runInSlices([1, 2, 3, 4], item => {
        seen.push(item);
        time += 10;
    }, { now: () => time, pause: async () => {}, isCancelled: () => seen.length >= 2 });

    assert.equal(completed, false);
    assert.deepEqual(seen, [1, 2]);
});
