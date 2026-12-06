'use strict';

const assert = require('node:assert/strict');
const proxyquire = require('proxyquire').noCallThru();
const { describe, it } = require('mocha');

class MockAdapter {
    constructor() {
        this.config = {};
        this.version = '4.2.0';
        this.objects = new Map();
        /** @type {Map<string, any>} */
        this.states = new Map([['info.version', { val: '4.1.0' }]]);
        this.subscriptions = [];
        this.errors = [];
        this.log = {
            debug() {}, info() {}, warn() {}, silly() {},
            error: message => this.errors.push(message),
        };
    }
    on() {}
    setInterval() { return 1; }
    setTimeout() { return 1; }
    clearTimeout() {}
    async setObjectAsync(id, obj) { this.objects.set(id, obj); }
    async setObjectNotExistsAsync(id, obj) {
        if (!this.objects.has(id)) this.objects.set(id, obj);
    }
    async getStateAsync(id) { return this.states.get(id); }
    async getStatesAsync() { return {}; }
    async setStateChangedAsync(id, val, ack) { this.states.set(id, { val, ack }); }
    async setState(id, val, ack) { this.states.set(id, { val, ack }); }
    async subscribeStatesAsync(id) { this.subscriptions.push(id); }
    async delObjectAsync(id, options) {
        for (const key of Array.from(this.objects.keys())) {
            if (key === id || (options.recursive && key.startsWith(`${id}.`))) {
                this.objects.delete(key);
                this.states.delete(key);
            }
        }
    }
}

const createAdapter = proxyquire('./main', { '@iobroker/adapter-core': { Adapter: MockAdapter } });

describe('Household Current migration', () => {
    for (const [version, expected] of [
        ['2.3.0', true], ['3.0.1', true], ['4.0.0', true], ['4.1.0', true],
        ['4.2.0', false], ['4.2.1', false], ['4.10.0', false], ['5.0.0', false],
    ]) {
        it(`migration from ${version} is ${expected ? 'required' : 'not required'}`, async () => {
            const adapter = createAdapter();
            adapter.states.set('info.version', { val: version });
            assert.equal(await adapter.isMigrationNecessary(), expected);
        });
    }

    for (const credentials of [false, true]) {
        it(`removes the obsolete group on 4.1.0 with credentials ${credentials}`, async () => {
            const adapter = createAdapter();
            adapter.objects.set('Wallbox_Current', {});
            adapter.objects.set('Wallbox_Current.Current', {});
            adapter.states.set('Wallbox_Current.Current', { val: 16 });
            adapter.objects.set('Wallbox', {});
            if (credentials) {
                Object.assign(adapter.config, {
                    appID: 'app', appSecret: 'secret', systemId: 'system', oAEnableWallbox: true,
                });
                adapter.getStateInfoList().find(group => group.Group === 'Wallbox').fnct = async () => {};
                adapter.setQualityForGroup = async () => {};
            }
            assert.equal(await adapter.isMigrationNecessary(), true);
            await adapter.onReady();
            assert.equal(adapter.objects.has('Wallbox_Current'), false);
            assert.equal(adapter.objects.has('Wallbox_Current.Current'), false);
            assert.equal(adapter.states.has('Wallbox_Current.Current'), false);
            assert.equal(adapter.objects.has('Wallbox'), true);
            assert.equal(adapter.objects.has('Household_Current.Current'), false);
            assert.equal(adapter.getStateInfoList().some(group => group.Group === 'Wallbox_Current'), false);
            assert.equal(await adapter.isMigrationNecessary(), false);
            assert.deepEqual(adapter.errors, credentials ? [] : [
                "Open API: No appID, appSecret and/or system ID set! Adapter won't fetch any data.",
            ]);
        });
    }

    it('uses the existing polling settings and reads and writes the renamed state', async () => {
        const adapter = createAdapter();
        Object.assign(adapter.config, {
            appID: 'app', appSecret: 'secret', systemId: 'system',
            oAEnableWallboxCurrent: true, oAIntervalWallboxCurrent: 30,
        });
        adapter.setQualityForGroup = async () => {};
        adapter.openApi.getRequest = async endpoint => {
            assert.equal(endpoint, 'getEvChargerCurrentsBySn?sysSn=system');
            return { status: 200, data: { data: { currentsetting: 16 } } };
        };
        await adapter.onReady();
        const group = adapter.getStateInfoList().find(group => group.Group === 'Household_Current');
        assert.equal(group.interval, 30);
        assert.equal(adapter.objects.get('Household_Current.Current').common.write, true);
        assert.deepEqual(adapter.states.get('Household_Current.Current').val, { val: 16, q: 0 });
        assert.deepEqual(adapter.subscriptions, ['Household_Current.Current']);

        adapter.states.set('Household_Current.Current', { val: 20 });
        let written;
        adapter.openApi.postRequest = async (endpoint, body) => {
            written = { endpoint, body };
            return { status: 200, data: {} };
        };
        await group.writeFnct(group.Group);
        assert.deepEqual(adapter.errors, []);
        assert.deepEqual(written, {
            endpoint: 'setEvChargerCurrentsBySn',
            body: { currentsetting: 20, sysSn: 'system' },
        });
        assert.deepEqual(adapter.errors, []);
    });
});

describe('Recent battery power', () => {
    it('creates and updates Battery_power from the latest pbat value without skipped-object warnings', async () => {
        const adapter = createAdapter();
        const warnings = [];
        adapter.log.warn = message => warnings.push(message);
        const group = adapter.getStateInfoList().find(entry => entry.Group === 'Recent');
        group.interval = 600;
        let batteryPower = '-123.4';
        adapter.openApi.getRequest = async () => ({
            status: 200,
            data: { data: [
                { uploadTime: new Date(Date.now() - 300000).toISOString(), pbat: '999' },
                { uploadTime: new Date().toISOString(), pbat: batteryPower },
            ] },
        });
        await group.fnct('Recent');
        const object = adapter.objects.get('Recent.Battery_power');
        assert.equal(object.common.type, 'number');
        assert.equal(object.common.role, 'value.power');
        assert.equal(object.common.unit, 'W');
        assert.deepEqual(adapter.states.get('Recent.Battery_power').val, { val: -123.4, q: 0 });
        batteryPower = '456.7';
        await group.fnct('Recent');
        assert.deepEqual(adapter.states.get('Recent.Battery_power').val, { val: 456.7, q: 0 });
        assert.ok(group.states.find(state => state.alphaAttrName === 'pbat').lastUpdateTs);
        assert.deepEqual(warnings, []);
        assert.deepEqual(adapter.errors, []);
    });
});
