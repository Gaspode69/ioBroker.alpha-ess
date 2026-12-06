'use strict';

const assert = require('node:assert/strict');
const sinon = require('sinon');
const proxyquire = require('proxyquire').noCallThru();
const { describe, it, beforeEach, afterEach } = require('mocha');
const path = require('node:path');

const recoveryFiles = new Map();
const recoveryFs = {
    readFileSync(filename) {
        if (!recoveryFiles.has(filename)) throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
        return recoveryFiles.get(filename);
    },
    mkdirSync() {},
    writeFileSync(filename, value) { recoveryFiles.set(filename, value); },
    renameSync(from, to) { recoveryFiles.set(to, recoveryFiles.get(from)); recoveryFiles.delete(from); },
};

function deferred() {
    /** @type {(value?: any) => void} */
    let resolve = (_value = undefined) => {};
    /** @type {(error?: any) => void} */
    let reject = (_error = undefined) => {};
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

class MockAdapter {
    constructor() {
        this.namespace = 'alpha-ess.0';
        this.config = {};
        this.states = new Map();
        this.messages = [];
        this.writes = [];
        this.restarts = 0;
        this.reads = 0;
        this.log = Object.fromEntries(['debug', 'info', 'warn', 'error', 'silly'].map(level => [
            level, message => this.messages.push({ level, message }),
        ]));
    }
    on() {}
    setObjectNotExistsAsync() {}
    setObjectAsync() {}
    setInterval(fn, delay) { return setInterval(fn, delay); }
    clearInterval(handle) { clearInterval(handle); }
    setTimeout(fn, delay) { return setTimeout(fn, delay); }
    clearTimeout(handle) { clearTimeout(handle); }
    restart() { this.restarts++; }
    async getStateAsync(id) { this.reads++; return this.states.get(id); }
    async setStateAsync(id, value, ack) {
        this.writes.push({ id, value });
        this.states.set(id, { ...this.states.get(id), ...value, ack: ack ?? value.ack });
    }
    async setStateChangedAsync(id, value, ack) { await this.setStateAsync(id, value, ack); }
}

const createAdapter = proxyquire('./main', {
    '@iobroker/adapter-core': {
        Adapter: MockAdapter,
        getAbsoluteInstanceDataDir: adapter => path.join('mock-data', adapter.namespace),
    },
    'node:fs': recoveryFs,
});

describe('Watchdog and delayed database operations', () => {
    let clock;
    let adapter;
    let group;
    let stateInfo;
    let id;

    beforeEach(() => {
        recoveryFiles.clear();
        clock = sinon.useFakeTimers({ now: 100000 });
        adapter = createAdapter();
        group = adapter.getStateInfoList()[0];
        group.interval = 10;
        stateInfo = group.states[0];
        stateInfo.lastUpdateTs = 1000;
        id = `Realtime.${stateInfo.id}`;
        adapter.states.set(id, { val: 1, q: 0, ack: true, ts: 1000, lc: 1000 });
    });

    afterEach(() => { sinon.restore(); clock.restore(); });

    const warnings = () => adapter.messages.filter(entry => entry.level === 'warn');

    it('does no database work for fresh states and observes the 30 second threshold', async () => {
        stateInfo.lastUpdateTs = Date.now() - 30000;
        adapter.watchDog();
        await clock.tickAsync(0);
        assert.equal(adapter.reads, 0);
        await clock.tickAsync(1);
        adapter.watchDog();
        await clock.tickAsync(0);
        assert.match(warnings()[0].message, /30001 ms/);
        assert.deepEqual(adapter.writes[0].value, { q: 1, ack: true });
        assert.equal(adapter.states.get(id).val, 1);
        assert.equal(adapter.states.get(id).ts, 1000);
    });

    it('revalidates timestamps after a delayed read instead of warning at 3326 ms', async () => {
        const read = deferred();
        adapter.getStateAsync = () => read.promise;
        adapter.watchDog();
        await clock.tickAsync(0);
        stateInfo.lastUpdateTs = Date.now();
        await clock.tickAsync(3326);
        read.resolve({ val: 1, q: 0, ack: true });
        await clock.tickAsync(0);
        assert.equal(warnings().length, 0);
        assert.equal(adapter.writes.length, 0);
    });

    it('keeps only one watchdog job per state while reads are pending', async () => {
        const read = deferred();
        adapter.getStateAsync = () => { adapter.reads++; return read.promise; };
        adapter.watchDog();
        await clock.tickAsync(0);
        await clock.tickAsync(60000);
        adapter.watchDog();
        adapter.watchDog();
        await clock.tickAsync(0);
        assert.equal(adapter.reads, 1);
        assert.equal(adapter.watchDogPending.size, 1);
        read.resolve({ val: 1, q: 0, ack: true });
        await clock.tickAsync(0);
        assert.equal(adapter.watchDogPending.size, 0);
        adapter.watchDog();
        await clock.tickAsync(0);
        assert.equal(adapter.reads, 1);
        assert.equal(warnings().length, 1);
    });

    for (const updateUnchangedStates of [false, true]) {
        it(`serializes polling behind a watchdog write (updateUnchangedStates=${updateUnchangedStates})`, async () => {
            adapter.config.updateUnchangedStates = updateUnchangedStates;
            const write = deferred();
            const original = adapter.setStateAsync.bind(adapter);
            adapter.setStateAsync = async (key, value, ack) => {
                if (value.q === 1) await write.promise;
                await original(key, value, ack);
            };
            adapter.watchDog();
            await clock.tickAsync(0);
            const poll = adapter.setValueForAttribute('Realtime', 42, stateInfo, 0);
            await clock.tickAsync(0);
            assert.equal(adapter.states.get(id).val, 1);
            write.resolve();
            await poll;
            await clock.tickAsync(0);
            assert.equal(adapter.states.get(id).val, 42);
            assert.equal(adapter.states.get(id).q, 0);
            assert.equal(stateInfo.lastUpdateTs, Date.now());
            assert.equal(adapter.watchDogStale.size, 0);
            assert.equal(adapter.messages.filter(entry => /updates resumed/.test(entry.message)).length, 1);
        });
    }

    it('discards a watchdog job queued behind a successful poll', async () => {
        const write = deferred();
        adapter.setStateChangedAsync = async () => { await write.promise; };
        const poll = adapter.setValueForAttribute('Realtime', 42, stateInfo, 0);
        await clock.tickAsync(0);
        adapter.watchDog();
        write.resolve();
        await poll;
        await clock.tickAsync(0);
        assert.equal(adapter.reads, 0);
        assert.equal(warnings().length, 0);
    });

    it('does not alter unacknowledged or already faulty states', async () => {
        for (const state of [{ val: 1, q: 0, ack: false }, { val: 1, q: 2, ack: true }]) {
            adapter.states.set(id, state);
            adapter.watchDog();
            await clock.tickAsync(0);
        }
        assert.equal(adapter.writes.length, 0);
        assert.equal(warnings().length, 0);
    });

    it('continues the write queue after a rejected operation and retries failed quality writes', async () => {
        adapter.getStateAsync = async () => { throw new Error('temporary database failure'); };
        adapter.watchDog();
        await clock.tickAsync(0);
        assert.equal(adapter.watchDogPending.size, 0);
        assert.equal(adapter.stateWrites.size, 0);
        adapter.getStateAsync = async () => ({ q: 0, ack: true, val: 1 });
        adapter.watchDog();
        await clock.tickAsync(0);
        assert.equal(adapter.states.get(id).q, 1);
    });

    it('reports a permanently pending database operation once without restarting or duplicating it', async () => {
        adapter.getStateAsync = () => new Promise(() => {});
        adapter.watchDog();
        await clock.tickAsync(0);
        for (let i = 0; i < 11; i++) {
            await clock.tickAsync(300001);
            adapter.watchDog();
        }
        assert.equal(adapter.restarts, 0);
        assert.equal(adapter.stopping, false);
        assert.equal(adapter.watchDogPending.size, 1);
        assert.equal(adapter.messages.filter(entry => entry.level === 'error').length, 1);
    });

    it('tracks a slow poll, prevents overlap, and resumes its normal timer after recovery', async () => {
        const request = deferred();
        let calls = 0;
        group.fnct = async () => {
            calls++;
            await request.promise;
            adapter.startGroupTimeout(10, 'Realtime');
        };
        stateInfo.lastUpdateTs = Date.now();
        const poll = adapter.runGroupPoll(group);
        await adapter.runGroupPoll(group);
        await clock.tickAsync(60000);
        adapter.watchDog();
        assert.equal(calls, 1);
        assert.match(warnings()[0].message, /Group Realtime processing for 60000 ms \(HTTP request\)/);
        request.resolve();
        await poll;
        assert.equal(adapter.pollProgress.size, 0);
        assert.equal(adapter.restarts, 0);
        await clock.tickAsync(10000);
        assert.equal(calls, 2);
        adapter.stopPolling();
    });

    it('reports a stalled first poll once and continues when it eventually completes', async () => {
        delete stateInfo.lastUpdateTs;
        const request = deferred();
        group.fnct = () => request.promise;
        const poll = adapter.runGroupPoll(group);
        for (let i = 0; i < 11; i++) {
            await clock.tickAsync(300001);
            adapter.watchDog();
        }
        assert.equal(adapter.restarts, 0);
        assert.equal(adapter.messages.filter(entry => entry.level === 'error').length, 1);
        request.resolve();
        await poll;
        assert.equal(adapter.pollProgress.size, 0);
        assert.equal(adapter.stopping, false);
    });

    it('does not restart a long poll while database processing continues to make progress', async () => {
        const request = deferred();
        group.fnct = () => request.promise;
        const poll = adapter.runGroupPoll(group);
        for (let i = 0; i < 7; i++) {
            await clock.tickAsync(60000);
            adapter.markPollProgress('Realtime', 'database');
            adapter.watchDog();
        }
        assert.equal(adapter.restarts, 0);
        assert.equal(warnings().filter(entry => /Group Realtime/.test(entry.message)).length, 1);
        request.resolve();
        await poll;
    });

    it('also detects a stall during initial quality processing', async () => {
        adapter.setQualityForGroup = () => new Promise(() => {});
        void adapter.runGroupPoll(group, true);
        await clock.tickAsync(300001);
        adapter.watchDog();
        assert.equal(adapter.restarts, 0);
        assert.match(adapter.messages.find(entry => entry.level === 'error').message, /initial state quality/);
    });

    it('reports recovery of a database operation delayed beyond the stall threshold', async () => {
        const read = deferred();
        adapter.getStateAsync = () => read.promise;
        adapter.watchDog();
        await clock.tickAsync(0);
        await clock.tickAsync(300001);
        adapter.watchDog();
        read.resolve({ q: 0, ack: true, val: 1 });
        await clock.tickAsync(0);
        assert.equal(adapter.stalledStateOperations.size, 0);
        assert.equal(adapter.watchDogPending.size, 0);
        assert.equal(adapter.restarts, 0);
        assert.equal(adapter.messages.filter(entry => /finished after being stalled/.test(entry.message)).length, 1);
        await adapter.setValueForAttribute('Realtime', 42, stateInfo, 0);
        assert.equal(adapter.states.get(id).val, 42);
        assert.equal(adapter.states.get(id).q, 0);
    });

    it('retries a rejected poll after its configured interval', async () => {
        let calls = 0;
        group.fnct = async () => {
            calls++;
            throw new Error('temporary failure');
        };
        adapter.startGroupTimeout(10, 'Realtime');
        await clock.tickAsync(10000);
        assert.equal(calls, 1);
        await clock.tickAsync(10000);
        assert.equal(calls, 2);
        adapter.stopPolling();
    });

    it('coordinates group quality writes with polling and preserves the latest value', async () => {
        group.states = [stateInfo];
        const read = deferred();
        adapter.getStateAsync = () => read.promise;
        const quality = adapter.setQualityForGroup('Realtime', 2);
        await clock.tickAsync(0);
        const poll = adapter.setValueForAttribute('Realtime', 42, stateInfo, 0);
        read.resolve({ val: 1, q: 0, ack: true });
        await Promise.all([quality, poll]);
        assert.equal(adapter.states.get(id).val, 42);
        assert.equal(adapter.states.get(id).q, 0);
        assert.deepEqual(adapter.writes[0].value, { q: 2, ack: true });
    });

    it('stops queued watchdog writes when shutdown starts during a read', async () => {
        const read = deferred();
        adapter.getStateAsync = () => read.promise;
        adapter.watchDog();
        await clock.tickAsync(0);
        adapter.stopPolling();
        read.resolve({ q: 0, ack: true, val: 1 });
        await clock.tickAsync(0);
        assert.equal(adapter.writes.length, 0);
        assert.equal(warnings().length, 0);
    });

    it('restarts a hung database operation only after a full hour and persists the timestamp first', async () => {
        adapter.getStateAsync = () => new Promise(() => {});
        adapter.watchDog();
        await clock.tickAsync(0);
        await clock.tickAsync(3599999);
        adapter.watchDog();
        assert.equal(adapter.restarts, 0);
        const restartFile = path.join('mock-data', adapter.namespace, 'watchdog-restart.json');
        adapter.restart = () => {
            assert.equal(JSON.parse(recoveryFiles.get(restartFile)), Date.now());
            adapter.restarts++;
        };
        await clock.tickAsync(1);
        adapter.watchDog();
        adapter.watchDog();
        assert.equal(adapter.restarts, 1);
        assert.equal(adapter.stopping, true);
    });

    it('enforces the hourly restart limit across adapter instances', async () => {
        await clock.tickAsync(3600000);
        assert.equal(adapter.restartAfterStall('test operation'), true);
        const nextAdapter = createAdapter();
        assert.equal(nextAdapter.restartAfterStall('test operation'), false);
        await clock.tickAsync(3599999);
        assert.equal(nextAdapter.restartAfterStall('test operation'), false);
        assert.equal(nextAdapter.restarts, 0);
        await clock.tickAsync(1);
        assert.equal(nextAdapter.restartAfterStall('test operation'), true);
        assert.equal(nextAdapter.restarts, 1);
    });

    it('restarts a hung first poll after one hour, without any received state', async () => {
        delete stateInfo.lastUpdateTs;
        group.fnct = () => new Promise(() => {});
        void adapter.runGroupPoll(group);
        await clock.tickAsync(3600000);
        adapter.watchDog();
        assert.equal(adapter.restarts, 1);
    });

    it('keeps processing without restart if progress resumes before the hour expires', async () => {
        const request = deferred();
        group.fnct = () => request.promise;
        const poll = adapter.runGroupPoll(group);
        await clock.tickAsync(3500000);
        adapter.watchDog();
        adapter.markPollProgress('Realtime', 'database');
        await clock.tickAsync(200000);
        adapter.watchDog();
        assert.equal(adapter.restarts, 0);
        request.resolve();
        await poll;
    });

    it('does not restart healthy idle groups merely because an hour has elapsed', async () => {
        await clock.tickAsync(7200000);
        adapter.watchDog();
        await clock.tickAsync(0);
        assert.equal(adapter.restarts, 0);
    });

    it('keeps the restart cooldown separate for each instance', async () => {
        await clock.tickAsync(3600000);
        adapter.restartAfterStall('test operation');
        const otherAdapter = createAdapter();
        otherAdapter.namespace = 'alpha-ess.1';
        assert.equal(otherAdapter.restartAfterStall('test operation'), true);
    });

    for (const failure of ['read', 'write', 'rename', 'invalid timestamp']) {
        it(`disables automatic restarts if the cooldown cannot be trusted: ${failure}`, async () => {
            const restartFile = path.join('mock-data', adapter.namespace, 'watchdog-restart.json');
            if (failure === 'invalid timestamp') {
                recoveryFiles.set(restartFile, '{}');
            } else {
                const method = failure === 'read' ? 'readFileSync' : failure === 'write' ? 'writeFileSync' : 'renameSync';
                sinon.stub(recoveryFs, method).throws(new Error('storage unavailable'));
            }
            await clock.tickAsync(3600000);
            assert.equal(adapter.restartAfterStall('test operation'), false);
            assert.equal(adapter.restartAfterStall('test operation'), false);
            assert.equal(adapter.restarts, 0);
            assert.equal(adapter.stopping, false);
            assert.equal(adapter.messages.filter(entry => entry.level === 'error').length, 1);
        });
    }
});
