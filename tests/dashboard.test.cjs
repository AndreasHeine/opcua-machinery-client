const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { startHttpServer } = require("../dst/src/http-server");
const { OpcUaDeviceProxyClass } = require("../dst/src/ua-device");
const { config } = require("../dst/src/config");

const machine = {
    NodeId: "ns=2;s=machine/one",
    Identification: { Manufacturer: "Example" },
    BuildingBlocks: { itemState: [{ MatchedSpecType: "MachineryItemStateType" }], Foreign: [] },
    ProcessValues: [],
    Jobs: [],
};
let data = {
    Server: { Connected: true, SnapshotTime: "2026-01-01T00:00:00.000Z" },
    Machinery: { Machines: [machine] },
    Coverage: { Specs: [], Features: [] },
};
let server;
let base;

before(async () => {
    server = startHttpServer(() => data, 0);
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

test("serves dashboard assets alongside the existing machine API", async () => {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Machines overview/);
    for (const asset of ["/dashboard.css", "/dashboard.js"]) {
        assert.equal((await fetch(`${base}${asset}`)).status, 200);
    }
    assert.deepEqual(await (await fetch(`${base}/machines`)).json(), [machine]);
    assert.deepEqual(await (await fetch(`${base}/coverage`)).json(), data.Coverage);
    assert.deepEqual(await (await fetch(`${base}/machines/${encodeURIComponent(machine.NodeId)}`)).json(), machine);
    assert.equal((await (await fetch(`${base}/server`)).json()).SnapshotTime, data.Server.SnapshotTime);
});

test("empty fleet and unavailable coverage remain distinguishable", async () => {
    data = { Server: { Connected: true }, Machinery: { Machines: [] } };
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 503);
    assert.equal((await health.json()).Connected, true);
    assert.deepEqual(await (await fetch(`${base}/machines`)).json(), []);
    assert.equal((await fetch(`${base}/coverage`)).status, 503);
});

test("generated summaries expose the configured snapshot interval", () => {
    const proxy = Object.assign(Object.create(OpcUaDeviceProxyClass.prototype), {
        client: { isReconnecting: false },
        endpoint: "opc.tcp://example",
        machines: new Map(),
        _machinesFolderNodeId: null,
        namespaceArray: [],
        serverProfileArray: [],
        deviceLimits: new Map(),
        serverStatus: null,
    });
    proxy.updateSummery();
    assert.equal(proxy.summery.Server.SnapshotIntervalMs, config.refreshIntervalMs);
    assert.ok(Number.isFinite(Date.parse(proxy.summery.Server.SnapshotTime)));
});
