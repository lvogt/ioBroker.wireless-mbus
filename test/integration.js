const path = require('node:path');
const fs = require('node:fs');
const { tests } = require('@iobroker/testing');
const { WirelessMbusParser } = require('wireless-mbus-parser');
const { expect } = require('chai');
const net = require('node:net');

// The receiver of the adapter under test listens on these; WMBUS_TEST_PORT
// moves them out of the way of anything else that holds 5000, a dev-server
// configured for the TCP receiver for instance
const port = Number(process.env.WMBUS_TEST_PORT) || 5000;
const culPort = port + 99;

// A hook without a timeout of its own gets mocha's 2 seconds, and starting the
// adapter takes longer than that on a slow runner - macOS on GitHub Actions
// needed almost three. The same the harness gives its own hooks.
const ADAPTER_START_TIMEOUT = 30000;

function copyMocks(harness) {
    // The published package does not contain test/, so the mocks have to be
    // copied into the installed adapter before the receivers can use them.
    fs.mkdirSync(`${harness.testAdapterDir}/test/receiver`, { recursive: true });
    const files = fs.readdirSync(`${harness.adapterDir}/test/receiver`, { withFileTypes: true });
    files.forEach(file => {
        if (file.isDirectory()) {
            return;
        }

        // The mocks import the sources; the published package only carries
        // the build output, so point them at that.
        const source = fs
            .readFileSync(`${harness.adapterDir}/test/receiver/${file.name}`, 'utf-8')
            .replace(/(\.\.\/)+src\/lib\//g, '../../build/lib/');

        fs.writeFileSync(`${harness.testAdapterDir}/test/receiver/${file.name}`, source);
    });
}

async function prepareAdapter(harness, native = {}) {
    const obj = await getObject(harness, 'system.adapter.wireless-mbus.0');
    obj.native.deviceType = 'TcpReceiver.js';
    obj.native.serialPort = port;
    obj.native.aeskeys = [
        { id: 'ELS-1234567', key: 'FFF102030405060708090A0B0C0D0E0F' },
        { id: 'ELS-12345678', key: '000102030405060708090A0B0C0D0E0F' },
        { id: 'RAD-112233', key: '000102030405060708090A0B0C0D0E0F' },
    ];
    obj.native.blacklist = [{ id: 'SEN-20222542' }];
    Object.assign(obj.native, native);
    await setObject(harness, obj);
}

/** A device object as an earlier run of the adapter would have left it behind */
function createDeviceObject(harness, deviceId, native = {}) {
    return new Promise((resolve, reject) =>
        harness.objects.setObject(
            `wireless-mbus.0.${deviceId}`,
            { type: 'device', common: { name: deviceId }, native },
            err => (err ? reject(new Error(`Error return ${err}`)) : resolve(true)),
        ),
    );
}

/** The record layout of a telegram, as the adapter stores it with the device */
async function dataRecordHeadersOf(telegram) {
    const parsed = await new WirelessMbusParser().parse(Buffer.from(telegram, 'hex'), {
        verbose: true,
        containsCrc: false,
    });
    return WirelessMbusParser.getDataRecordHeadersCacheEntry(parsed);
}

async function prepareAdapterWithMock(harness, mockType, forceFail) {
    const obj = await getObject(harness, 'system.adapter.wireless-mbus.0');
    const classFile = fs.readFileSync(`${harness.testAdapterDir}/build/lib/receiver/SerialDevice.js`, 'utf-8');
    // The built file requires "serialport" with double quotes, where
    // the source had single ones. Relative to
    // build/lib/receiver/SerialDevice.js, the mocks copied into the
    // adapter root are three levels up.
    //
    // A mock that is already injected is matched as well: the file
    // stays patched for the whole run, so the suites that follow would
    // otherwise find nothing to replace and be left with the mock of
    // the first one. Whether it matched has to be asked of the pattern:
    // a suite that injects the mock that is already there leaves the file
    // as it was, which is not a failure.
    const serialPortRequire = /require\((["'])(?:serialport|(?:\.\.\/){3}test\/receiver\/\w+DeviceMock)\1\)/;
    if (!serialPortRequire.test(classFile)) {
        throw new Error('Could not inject the device mock - no require of serialport or of a mock was found');
    }
    fs.writeFileSync(
        `${harness.testAdapterDir}/build/lib/receiver/SerialDevice.js`,
        classFile.replace(serialPortRequire, `require('../../../test/receiver/${mockType}DeviceMock')`),
    );

    if (forceFail) {
        if (mockType === 'Cul') {
            obj.native.deviceType = 'amber';
        } else {
            obj.native.deviceType = 'cul';
        }
    } else {
        obj.native.deviceType = mockType.toLowerCase();
    }
    obj.native.serialPort = '/dev/mockPort';
    await setObject(harness, obj);
}

// harness.objects/states use node-style callbacks. Wrapping them here keeps
// the assertions in the async test body, where a failing expect() rejects the
// test properly instead of being swallowed by a promise executor.
function getObject(harness, id) {
    return new Promise((resolve, reject) => {
        harness.objects.getObject(id, (err, obj) => (err ? reject(new Error(`Error return ${err}`)) : resolve(obj)));
    });
}

// The adapter is started right after the configuration is written, so the
// write has to be done by then - an unawaited setObject() let the adapter start
// with the configuration of the suite before, whenever it lost that race.
function setObject(harness, obj) {
    return new Promise((resolve, reject) => {
        harness.objects.setObject(obj._id, obj, err =>
            err ? reject(new Error(`Error return ${err}`)) : resolve(true),
        );
    });
}

function delObject(harness, id) {
    return new Promise((resolve, reject) => {
        harness.objects.delObject(id, err => (err ? reject(new Error(`Error return ${err}`)) : resolve(true)));
    });
}

function getState(harness, id) {
    return new Promise((resolve, reject) => {
        harness.states.getState(id, (err, state) => (err ? reject(new Error(`Error return ${err}`)) : resolve(state)));
    });
}

function sendToAdapter(harness, command, message) {
    return new Promise(resolve => harness.sendTo('wireless-mbus.0', command, message, resolve));
}

function delay(ms) {
    return new Promise(r => setTimeout(r, ms));
}

/**
 * Wait for something the adapter does, instead of sleeping for as long as it
 * might take on the slowest runner.
 *
 * @param what names the condition in the error of a timeout
 * @param condition is asked again until it returns something truthy
 * @param timeout how long to keep asking - keep it below the timeout of the test
 * @returns what the condition returned
 */
async function waitFor(what, condition, timeout = 8000) {
    const end = Date.now() + timeout;
    for (;;) {
        const result = await condition();
        if (result) {
            return result;
        }
        if (Date.now() > end) {
            throw new Error(`Timed out waiting for ${what}`);
        }
        await delay(50);
    }
}

function waitForObject(harness, id) {
    return waitFor(`object ${id}`, () => getObject(harness, id));
}

function waitForState(harness, id) {
    return waitFor(`a value of ${id}`, async () => {
        const state = await getState(harness, id);
        // info.rawdata exists from the start, but as an empty string
        return state && state.val !== null && state.val !== '' && state;
    });
}

function waitForConnection(harness, connected, timeout) {
    return waitFor(
        `info.connection to be ${connected}`,
        async () => (await getState(harness, 'wireless-mbus.0.info.connection'))?.val === connected,
        timeout,
    );
}

/**
 * Noting the variant is the last thing the adapter does with a telegram, so
 * once a new one is there everything else about its telegram is done as well.
 */
function waitForVariants(harness, id, count) {
    return waitFor(`${count} telegram variant(s) of ${id}`, async () => {
        const obj = await getObject(harness, id);
        return obj?.native.telegramVariants?.length >= count && obj;
    });
}

async function sendTelegram(telegram) {
    // The adapter is alive before its receiver listens, so the first attempts
    // may be refused
    await waitFor(
        'the receiver to accept a telegram',
        () =>
            new Promise((resolve, reject) => {
                const client = net.connect({ port: port, host: '127.0.0.1' }, () => {
                    client.end(JSON.stringify(telegram), () => resolve(true));
                });
                client.on('error', (/** @type {NodeJS.ErrnoException} */ err) =>
                    err.code === 'ECONNREFUSED' ? resolve(false) : reject(err),
                );
            }),
    );
}

/**
 * Send a telegram that leaves no trace but a line in the log, and wait for a
 * new one that matches.
 */
async function sendTelegramAndWaitForLog(harness, telegram, pattern) {
    const count = () => harness.getLogs().filter(log => pattern.test(log.message)).length;
    const before = count();
    await sendTelegram(telegram);
    await waitFor(`${pattern} in the log`, () => count() > before);
}

/**
 * A receiver that answers the two commands a CUL sends while it initialises,
 * and nothing else.
 *
 * @returns a function that stops it again - the adapter keeps its connection
 * open, so the sockets have to go before the server can close
 */
async function startCulServer() {
    /** @type {net.Socket[]} */
    const sockets = [];

    const server = net.createServer(socket => {
        sockets.push(socket);
        socket.on('data', data => {
            // Commands come with a leading separator, which culfw ignores
            const command = data.toString('ascii').replace(/^[\r\n]+/, '');
            if (command.startsWith('V')) {
                socket.write('V 1.30 CUL868\r\n');
            } else if (command.includes('br')) {
                socket.write('TMODE\r\n');
            }
        });
    });

    await new Promise(resolve => server.listen(culPort, '127.0.0.1', () => resolve(true)));

    return async () => {
        sockets.forEach(socket => socket.destroy());
        await new Promise(resolve => server.close(() => resolve(true)));
    };
}

async function prepareAdapterForCulOverTcp(harness) {
    return new Promise(resolve =>
        harness.objects.getObject('system.adapter.wireless-mbus.0', (err, obj) => {
            obj.native.deviceType = 'cul';
            obj.native.wmbusMode = 'T';
            obj.native.serialPort = `tcp://127.0.0.1:${culPort}`;
            harness.objects.setObject(obj._id, obj, () => resolve(true));
        }),
    );
}

tests.integration(path.join(__dirname, '..'), {
    allowedExitCodes: [11],

    defineAdditionalTests({ suite }) {
        // One receiver per run keeps it short, but a change to the framing has
        // to be tried with every one of them: WMBUS_TEST_RECEIVER picks the one
        // to use instead of leaving it to chance.
        const receivers = ['Amber', 'Cul', 'Ebi', 'Imst', 'ImstV2', 'Simple'];
        const pinnedReceiver = process.env.WMBUS_TEST_RECEIVER;
        const testedReceiver =
            pinnedReceiver && receivers.includes(pinnedReceiver)
                ? pinnedReceiver
                : receivers[Math.floor(Math.random() * receivers.length)];

        suite('Test receiver with mocks', getHarness => {
            it(`Test ${testedReceiver}`, async () => {
                const harness = getHarness();

                copyMocks(harness);
                await prepareAdapterWithMock(harness, testedReceiver);
                await harness.startAdapterAndWait();

                await waitForConnection(harness, true);

                const state = await getState(harness, 'wireless-mbus.0.info.connection');
                expect(state.ack).to.be.true;
                expect(state.val).to.equal(true);
            }).timeout(10000);
        });

        suite('Test receiver with mocks', getHarness => {
            it(`Test receiver fails (${testedReceiver} mock)`, async () => {
                const harness = getHarness();

                await prepareAdapterWithMock(harness, testedReceiver, true);
                await harness.startAdapterAndWait();

                // Not connected is also how it starts, so there is nothing to
                // wait for: give it the time to connect by mistake
                await delay(2000);

                const state = await getState(harness, 'wireless-mbus.0.info.connection');
                expect(state.ack).to.be.true;
                expect(state.val).to.equal(false);
            }).timeout(10000);
        });

        suite('Test reconnect', getHarness => {
            it('connects on a later attempt once the receiver answers', async () => {
                const harness = getHarness();
                await prepareAdapterForCulOverTcp(harness);

                // Nothing is listening yet, so the first attempt has to fail
                await harness.startAdapterAndWait();
                await waitFor('the first attempt to fail', () =>
                    harness.hasLog('Trying to connect to the receiver again'),
                );
                expect((await getState(harness, 'wireless-mbus.0.info.connection')).val).to.equal(false);

                // The receiver comes back - the first retry is five seconds out
                const stopCulServer = await startCulServer();
                try {
                    await waitForConnection(harness, true, 15000);
                } finally {
                    await stopCulServer();
                }
            }).timeout(40000);
        });

        suite('Test reconnect after a drop', getHarness => {
            it('connects again after the connection was lost', async () => {
                const harness = getHarness();
                await prepareAdapterForCulOverTcp(harness);

                let stopCulServer = await startCulServer();
                await harness.startAdapterAndWait();
                await waitForConnection(harness, true);

                // The receiver goes away - and the adapter must notice, rather
                // than reporting a connection it no longer has
                await stopCulServer();
                await waitForConnection(harness, false);

                // ... and comes back
                stopCulServer = await startCulServer();
                try {
                    await waitForConnection(harness, true, 15000);
                } finally {
                    await stopCulServer();
                }
            }).timeout(60000);
        });

        suite('Test sendTo()', getHarness => {
            let harness;
            before(async function () {
                this.timeout(ADAPTER_START_TIMEOUT);
                harness = getHarness();
                await prepareAdapter(harness);
                await harness.startAdapterAndWait();
            });

            it('Test listUart', async () => {
                const ports = await sendToAdapter(harness, 'listUart', null);
                expect(ports).to.have.lengthOf.at.least(0);
            }).timeout(10000);

            it('Test listReceiver', async () => {
                // jsonConfig selectSendTo expects [{ label, value }]
                const receivers = await sendToAdapter(harness, 'listReceiver', null);
                expect(receivers).to.be.an('array');
                expect(receivers.map(r => r.value).sort()).to.eql(['amber', 'cul', 'ebi', 'imst', 'imstv2', 'simple']);
                receivers.forEach(r => expect(r.label).to.be.a('string').and.not.be.empty);
            }).timeout(15000);

            it('Test listWmbusMode', async () => {
                const modes = await sendToAdapter(harness, 'listWmbusMode', { deviceType: 'amber' });
                expect(modes.map(m => m.value).sort()).to.eql(['C', 'CT', 'S', 'T']);

                const unknown = await sendToAdapter(harness, 'listWmbusMode', { deviceType: 'nope' });
                expect(unknown).to.eql([]);
            }).timeout(15000);

            it('Test needsKey', async () => {
                const telegram = {
                    frameType: 'A',
                    containsCrc: false,
                    data: '24442D2C692845631B168D3050209CD621B006B1140AEF4953AE5B86FAFC0B00E70705B84689',
                };
                await sendTelegram(telegram);

                const devices = await waitFor('a device that needs a key', async () => {
                    const waiting = await sendToAdapter(harness, 'needsKey', null);
                    return waiting.length && waiting;
                });
                expect(devices).to.have.lengthOf(1);
                expect(devices[0]).to.equal('KAM-63452869');
            }).timeout(15000);

            it('Test importNeedsKey', async () => {
                // The list to merge into is the one in the open form, not the
                // saved configuration: what the user has typed since the last
                // save has to survive, and a saved key the running instance
                // has not picked up yet must not disappear either
                const typed = [{ id: 'ELS-7654321', key: 'FFF102030405060708090A0B0C0D0E0F' }];

                const response = await sendToAdapter(harness, 'importNeedsKey', { aeskeys: typed });

                expect(response.native.aeskeys).to.eql([
                    { id: 'ELS-7654321', key: 'FFF102030405060708090A0B0C0D0E0F' },
                    { id: 'KAM-63452869', key: 'UNKNOWN' },
                ]);
                expect(response.result).to.equal('devicesAdded');
                expect(response.args).to.eql([1]);
            }).timeout(15000);
        });

        suite('Test telegrams', getHarness => {
            let harness;
            before(async function () {
                this.timeout(ADAPTER_START_TIMEOUT);
                harness = getHarness();
                await prepareAdapter(harness);
                await harness.startAdapterAndWait();
            });

            it('Test telegram', async () => {
                const telegram = {
                    frameType: 'B',
                    containsCrc: true,
                    data: '1444AE0C7856341201078C2027780B134365877AC5',
                };
                await sendTelegram(telegram);

                const obj = await waitForObject(harness, 'wireless-mbus.0.CEN-12345678.data.1-0-VIF_VOLUME');
                expect(obj.type).to.equal('state');
                expect(obj.common.unit).to.equal('m³');
            }).timeout(10000);

            it('Test encrypted telegram', async () => {
                const telegram = {
                    frameType: 'A',
                    containsCrc: true,
                    data: '434493157856341233037AC98C2075900F002C25B30A000021924D4FBA372FB66E017A75002007109058475F4BC9D1281DF878B80A1B0F98B629024AAC7279429398BFC549233C0140829B93BAA1',
                };
                await sendTelegram(telegram);

                const obj = await waitForObject(harness, 'wireless-mbus.0.ELS-12345678');
                expect(obj.type).to.equal('device');
                expect(obj.common.name).to.equal('ELS-12345678');
            }).timeout(10000);
        });

        suite('Test telegrams', getHarness => {
            it('Test encrypted telegram with radio adapter', async () => {
                const harness = getHarness();

                await prepareAdapter(harness);
                await harness.startAdapterAndWait();

                const telegram = {
                    frameType: 'A',
                    containsCrc: true,
                    data: '53082448443322110337D0468E80753A63665544330A31900F002C25E00AB30A0000AF5D74DF73A600D972785634C027129315330375002007109058475F4BC955CF1DF878B80A1B0F98B629024AAC7279429398BFC549233C0140829B93BAA1',
                };
                await sendTelegram(telegram);

                const obj = await waitForObject(harness, 'wireless-mbus.0.ELS-12345678');
                expect(obj.type).to.equal('device');
                expect(obj.common.name).to.equal('ELS-12345678');
            }).timeout(10000);
        });

        suite('Test unknown devices', getHarness => {
            it('only handles devices that already have an object tree', async () => {
                const harness = getHarness();

                await prepareAdapter(harness, { ignoreUnknownDevices: true });
                // the devices of the object tree are read when the adapter
                // starts, so this one has to be there before
                await createDeviceObject(harness, 'LSE-58511882');
                await harness.startAdapterAndWait();

                await sendTelegram({
                    frameType: 'A',
                    containsCrc: false,
                    data: '2C446532821851582C067AE1000000046D1906D9180C1334120000426CBF1C4C1300000000326CFFFF01FD7300',
                });
                const known = await waitForState(harness, 'wireless-mbus.0.LSE-58511882.data.2-0-VIF_VOLUME');
                expect(known.val, 'the known device was not updated').to.be.closeTo(1.234, 0.001);

                await sendTelegramAndWaitForLog(
                    harness,
                    {
                        frameType: 'B',
                        containsCrc: true,
                        data: '1444AE0C7856341201078C2027780B134365877AC5',
                    },
                    /has no object tree and is ignored: CEN-12345678/,
                );

                const unknown = await getObject(harness, 'wireless-mbus.0.CEN-12345678');
                expect(unknown, 'the unknown device should not have been created').to.be.null;

                // ... and a device the adapter cannot decode is just as much
                // none of the user's business
                await sendTelegramAndWaitForLog(
                    harness,
                    {
                        frameType: 'A',
                        containsCrc: false,
                        data: '24442D2C692845631B168D3050209CD621B006B1140AEF4953AE5B86FAFC0B00E70705B84689',
                    },
                    /Parser failed to parse telegram from device KAM-63452869/,
                );
                // the line comes before the adapter would publish anything
                await delay(500);

                const waiting = await sendToAdapter(harness, 'needsKey', null);
                expect(waiting, 'an unknown device was queued for a key').to.be.empty;

                const rawdata = await getState(harness, 'wireless-mbus.0.info.rawdata');
                expect(rawdata && rawdata.val, 'the telegram of an unknown device was published').to.not.be.ok;
            }).timeout(30000);
        });

        suite('Test data state objects', getHarness => {
            // A Sensus water meter whose second record is the current volume.
            // The two others are derived from it: one has a maximum there
            // instead, the other a flow temperature, which is a state of its
            // own.
            const telegram =
                '2C446532821851582C067AE1000000046D1906D9180C1334120000426CBF1C4C1300000000326CFFFF01FD7300';
            const maximum = telegram.replace('0C1334120000', '1C1378560000');
            const flowTemperature = telegram.replace('0C1334120000', '0C5B34120000');
            const deviceId = 'wireless-mbus.0.LSE-58511882';
            const volumeId = `${deviceId}.data.2-0-VIF_VOLUME`;

            let harness;
            before(async function () {
                this.timeout(ADAPTER_START_TIMEOUT);
                harness = getHarness();

                await prepareAdapter(harness);
                // the volume as a version of the adapter before the check
                // left it behind: no record of its own, and a unit and name
                // that are not what the adapter would create it with
                await createDeviceObject(harness, 'LSE-58511882');
                await setObject(harness, {
                    _id: volumeId,
                    type: 'state',
                    common: { name: 'Volume', role: 'value', type: 'mixed', read: true, write: false, unit: 'l' },
                    native: { id: '.data.2-0-VIF_VOLUME', StorageNumber: 0, Tariff: 0 },
                });
                await harness.startAdapterAndWait();
            });

            it('takes the first record for the one an existing state stands for', async () => {
                await sendTelegram({ frameType: 'A', containsCrc: false, data: telegram });
                await waitForVariants(harness, deviceId, 1);

                const obj = await getObject(harness, volumeId);
                expect(obj.native.record).to.eql({
                    storageNo: 0,
                    tariff: 0,
                    deviceUnit: 0,
                    functionField: 0,
                    vifExtensions: [],
                    manufacturerSpecific: false,
                });
                // nobody can tell any more whether somebody changed them, so
                // they are taken for what the adapter wrote
                expect(obj.common.unit).to.equal('l');
                expect(obj.common.name).to.equal('Volume');
                expect(obj.native.metadata).to.eql({ name: 'Volume', role: 'value', unit: 'l' });

                const state = await getState(harness, volumeId);
                expect(state.val).to.be.closeTo(1.234, 0.001);
            }).timeout(15000);

            it('skips the value of a different record at the same position', async () => {
                await sendTelegram({ frameType: 'A', containsCrc: false, data: maximum });
                await waitForVariants(harness, deviceId, 2);

                const state = await getState(harness, volumeId);
                expect(state.val, 'the maximum was written to the state of the volume').to.be.closeTo(1.234, 0.001);
            }).timeout(15000);

            it('creates the state of a record the first telegram did not have', async () => {
                await sendTelegram({ frameType: 'A', containsCrc: false, data: flowTemperature });
                await waitForVariants(harness, deviceId, 3);

                const temperatureId = 'wireless-mbus.0.LSE-58511882.data.2-0-VIF_FLOW_TEMP';
                const obj = await getObject(harness, temperatureId);
                expect(obj, 'the state was not created').to.not.be.null;
                expect(obj.common.unit).to.equal('°C');

                const state = await getState(harness, temperatureId);
                expect(state.val).to.equal(1234);
            }).timeout(15000);

            it('creates a state again that was deleted while the adapter runs', async () => {
                const temperatureId = 'wireless-mbus.0.LSE-58511882.data.2-0-VIF_FLOW_TEMP';
                await delObject(harness, temperatureId);
                await delObject(harness, deviceId);
                await delay(500);

                await sendTelegram({ frameType: 'A', containsCrc: false, data: flowTemperature });

                await waitForObject(harness, temperatureId);
                const device = await waitForObject(harness, deviceId);
                expect(device.type).to.equal('device');
            }).timeout(15000);
        });

        suite('Test telegram variants', getHarness => {
            // The Sensus meter of the data state tests, with a second layout
            // that has a flow temperature where the first one has the volume
            const telegram =
                '2C446532821851582C067AE1000000046D1906D9180C1334120000426CBF1C4C1300000000326CFFFF01FD7300';
            const other = telegram.replace('0C1334120000', '0C5B34120000');
            const device = 'wireless-mbus.0.LSE-58511882';

            let harness;
            let ignored;
            before(async function () {
                this.timeout(ADAPTER_START_TIMEOUT);
                harness = getHarness();

                const crc = (await dataRecordHeadersOf(other)).crc;
                ignored = crc.toString(16).toUpperCase().padStart(4, '0');

                await prepareAdapter(harness, { ignoredVariants: [{ id: 'LSE-58511882', variant: ignored }] });
                await harness.startAdapterAndWait();
            });

            it('keeps the variants of a device with it', async () => {
                await sendTelegram({ frameType: 'A', containsCrc: false, data: telegram });

                const obj = await waitForVariants(harness, device, 1);
                expect(obj.native.telegramVariants).to.have.lengthOf(1);
                expect(obj.native.telegramVariants[0]).to.include({
                    crc: (await dataRecordHeadersOf(telegram)).crc,
                    count: 1,
                });
                expect(obj.native.telegramVariants[0].frames).to.eql(['full']);
            }).timeout(15000);

            it('drops the telegrams of an ignored variant, but counts them', async () => {
                await sendTelegram({ frameType: 'A', containsCrc: false, data: other });
                const obj = await waitForVariants(harness, device, 2);

                const temperature = await getObject(harness, `${device}.data.2-0-VIF_FLOW_TEMP`);
                expect(temperature, 'a value of the ignored variant was written').to.be.null;

                expect(obj.native.telegramVariants).to.have.lengthOf(2);
            }).timeout(15000);

            it('lists the variants for the admin UI', async () => {
                const answer = await sendToAdapter(harness, 'listTelegramVariants', {
                    ignored: [{ id: 'LSE-58511882', variant: ignored }],
                });

                expect(answer.result).to.equal('telegramVariantsListed');
                const rows = answer.native.telegramVariants;
                expect(rows).to.have.lengthOf(2);
                expect(rows.find(row => row.variant === ignored).ignored).to.equal('✓');
            }).timeout(10000);
        });

        suite('Test compact telegrams', getHarness => {
            // A Kamstrup meter, whose compact telegram carries no more than a
            // signature of the record layout - the layout itself is the one of
            // the full telegram before it.
            const full =
                '5C442D2C06357260190C8D207B70032F21271D7802F9FF15011104061765000004EEFF07BFA8000004EEFF08D24F00000414B1FB000002FD170000026CE919426CFF184406F76400004414E8FA0000043B0B0000000259DB11025D1C0B5B';

            it('keeps the record layout of a full telegram with the device', async () => {
                const harness = getHarness();

                await prepareAdapter(harness);
                await harness.startAdapterAndWait();

                await sendTelegram({ frameType: 'A', containsCrc: false, data: full });

                const device = await waitForVariants(harness, 'wireless-mbus.0.KAM-60723506', 1);
                expect(device.native.dataRecordHeaders).to.eql([await dataRecordHeadersOf(full)]);
            }).timeout(15000);
        });

        suite('Test compact telegrams', getHarness => {
            const full =
                '5C442D2C06357260190C8D207B70032F21271D7802F9FF15011104061765000004EEFF07BFA8000004EEFF08D24F00000414B1FB000002FD170000026CE919426CFF184406F76400004414E8FA0000043B0B0000000259DB11025D1C0B5B';
            const compact =
                '3F442D2C06357260190C8D207C71032F21255C79DD829283011117650000BFA80000D24F0000B1FB00000000E919FF18F7640000E8FA00000B000000DB111C0B5B';

            it('decodes a compact telegram with the layout a device object kept', async () => {
                const harness = getHarness();

                await prepareAdapter(harness);
                // what the adapter left behind when it last saw a full
                // telegram of this meter - the state after a restart
                await createDeviceObject(harness, 'KAM-60723506', {
                    dataRecordHeaders: [await dataRecordHeadersOf(full)],
                });
                await harness.startAdapterAndWait();

                // The parser of this run has never seen a full telegram of the
                // meter, so without the stored layout the telegram is dropped
                await sendTelegram({ frameType: 'A', containsCrc: false, data: compact });

                const temperature = await waitForState(
                    harness,
                    'wireless-mbus.0.KAM-60723506.data.13-0-VIF_RETURN_TEMP',
                );
                expect(temperature.val).to.be.closeTo(28.44, 0.01);
            }).timeout(15000);
        });

        suite('Test manufacturer specific descriptions', getHarness => {
            // An Itron smoke detector, whose blob the parser describes itself -
            // a configured description replaces that one, which is what makes
            // the two values below the only ones it yields.
            const itron =
                '4e44972678563412001a7a211300002f2f066d1220ee483200077f80802002533e170c' +
                '0f0000010100000101000001012927283418311b39000001010000010100000000' +
                '14310f370d00460100002f';
            const descriptions = JSON.stringify({
                ITW: [
                    { byte: 4, description: 'Battery', unit: 'month', legacyName: 'VIF_BATTERY_MONTHS' },
                    { byte: 5, description: 'Product code' },
                ],
            });

            let harness;
            before(async function () {
                this.timeout(ADAPTER_START_TIMEOUT);
                harness = getHarness();
                await prepareAdapter(harness, { manufacturerSpecific: descriptions });
                await harness.startAdapterAndWait();
            });

            it('writes the values a configured description names', async () => {
                await sendTelegram({ frameType: 'A', containsCrc: false, data: itron });
                await waitForVariants(harness, 'wireless-mbus.0.ITW-12345678', 1);

                const battery = await getState(harness, 'wireless-mbus.0.ITW-12345678.data.3-0-VIF_BATTERY_MONTHS');
                expect(battery, 'the described value was not written').to.not.be.null;
                expect(battery.val).to.equal(83);

                const obj = await getObject(harness, 'wireless-mbus.0.ITW-12345678.data.3-0-VIF_BATTERY_MONTHS');
                expect(obj.common.unit).to.equal('month');
                expect(obj.common.name).to.match(/^Battery/);

                // the description of the parser is replaced, not added to
                const builtIn = await getObject(harness, 'wireless-mbus.0.ITW-12345678.data.27-0-VIF_NETWORK_MODE');
                expect(builtIn, 'the built-in description was used as well').to.be.null;
            }).timeout(15000);

            it('Test checkManufacturerSpecific', async () => {
                // The report is the result itself: a mapped result would be
                // alerted a second time in its raw form, which is what showed
                // the name of a text instead of the text.
                const ok = await sendToAdapter(harness, 'checkManufacturerSpecific', { descriptions });
                expect(ok.result).to.match(/ITW: 2 field\(s\)/);
                expect(ok.args).to.be.undefined;

                const broken = await sendToAdapter(harness, 'checkManufacturerSpecific', {
                    descriptions: '{"ITW":[{"byte":0,"bit":9,"description":"Flag"}]}',
                });
                expect(broken.result).to.match(/bit 9 is outside of the field/);

                const noJson = await sendToAdapter(harness, 'checkManufacturerSpecific', { descriptions: '{oops' });
                expect(noJson.result).to.match(/not valid JSON/);

                const empty = await sendToAdapter(harness, 'checkManufacturerSpecific', { descriptions: '{}' });
                expect(empty.result).to.match(/No description is configured/);
            }).timeout(15000);

            it('Test loadBuiltInManufacturerSpecific', async () => {
                const empty = await sendToAdapter(harness, 'loadBuiltInManufacturerSpecific', { descriptions: '{}' });
                expect(empty.result).to.equal('manufacturerSpecificBuiltInLoaded');
                expect(JSON.parse(empty.native.manufacturerSpecific)).to.have.property('ITW');

                // what somebody wrote is never overwritten, not even a
                // description that does not parse yet
                const merged = await sendToAdapter(harness, 'loadBuiltInManufacturerSpecific', { descriptions });
                if (merged.native) {
                    // the parser describes further manufacturers by now
                    const { ITW } = JSON.parse(merged.native.manufacturerSpecific);
                    expect(ITW).to.eql(JSON.parse(descriptions).ITW);
                } else {
                    expect(merged.result).to.match(/Nothing was loaded/);
                }

                const halfTyped = await sendToAdapter(harness, 'loadBuiltInManufacturerSpecific', {
                    descriptions: '{"ITW": [',
                });
                expect(halfTyped.native).to.be.undefined;
            }).timeout(15000);

            it('Test previewManufacturerSpecific', async () => {
                const preview = await sendToAdapter(harness, 'previewManufacturerSpecific', {
                    descriptions,
                    telegram: itron,
                });

                expect(preview.result).to.equal('manufacturerSpecificPreviewOk');
                expect(preview.args).to.eql([2]);

                // the rows of the table the tab shows
                const rows = preview.native.manufacturerSpecificPreview;
                expect(rows).to.have.lengthOf(4);
                expect(rows[2]).to.eql({
                    state: 'ITW-12345678.data.3-0-VIF_BATTERY_MONTHS',
                    name: 'Battery',
                    value: '83',
                    unit: 'month',
                    // the parser decodes some manufacturer specific records
                    // itself, so this does not say that a description did
                    source: 'manufacturer',
                });
                expect(rows[0].source).to.equal('telegram');

                const notHex = await sendToAdapter(harness, 'previewManufacturerSpecific', {
                    descriptions,
                    telegram: 'no telegram',
                });
                expect(notHex.result).to.equal('manufacturerSpecificNoTelegram');

                const tooShort = await sendToAdapter(harness, 'previewManufacturerSpecific', {
                    descriptions,
                    telegram: '4e449726785634',
                });
                expect(tooShort.result).to.equal('manufacturerSpecificReport');
                expect(tooShort.args[0]).to.match(/could not be decoded/);
            }).timeout(15000);
        });

        suite('Other tests', getHarness => {
            let harness;
            before(async function () {
                this.timeout(ADAPTER_START_TIMEOUT);
                harness = getHarness();
                await prepareAdapter(harness);
                await harness.startAdapterAndWait();
            });

            it('Test wmbus decoder failed', async () => {
                const telegramCutOff = {
                    frameType: 'A',
                    containsCrc: true,
                    data: '53082448443322110337D0468E80753A63665544',
                };

                await sendTelegram(telegramCutOff);

                const state = await waitForState(harness, 'wireless-mbus.0.info.rawdata');
                expect(state.ack).to.be.true;
                expect(state.val.toUpperCase()).to.equal('53082448443322110337D0468E80753A63665544');
            }).timeout(10000);

            it('Test blocking of device', async () => {
                const telegram = {
                    frameType: 'A',
                    containsCrc: false,
                    data: '1844AE4C4225222068077A670000000413CFE20100023B0000',
                };

                await sendTelegramAndWaitForLog(harness, telegram, /Device is blocked: SEN-20222542/);

                const obj = await getObject(harness, 'wireless-mbus.0.SEN-20222542');
                expect(obj, 'Device should have been rejected!').to.be.null;
            }).timeout(10000);

            it('Test temporary block of device', async () => {
                const telegramCutOff = {
                    frameType: 'A',
                    containsCrc: true,
                    data: '53082448443322110337D0468E80753A63665544',
                };

                for (let i = 0; i < 10; i++) {
                    await sendTelegramAndWaitForLog(
                        harness,
                        telegramCutOff,
                        /Parser failed to parse telegram from device RAD-11223344|Device is blocked: RAD-11223344/,
                    );
                }

                const telegram = {
                    frameType: 'A',
                    containsCrc: true,
                    data: '53082448443322110337D0468E80753A63665544330A31900F002C25E00AB30A0000AF5D74DF73A600D972785634C027129315330375002007109058475F4BC955CF1DF878B80A1B0F98B629024AAC7279429398BFC549233C0140829B93BAA1',
                };

                await sendTelegramAndWaitForLog(harness, telegram, /Device is blocked: RAD-11223344/);

                const obj = await getObject(harness, 'wireless-mbus.0.ELS-12345678');
                expect(obj, 'Device should have been rejected!').to.be.null;
            }).timeout(60000);
        });
    },
});
