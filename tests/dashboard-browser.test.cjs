const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { startHttpServer } = require("../dst/src/http-server");

const browserPath = [
    process.env.CHROME_PATH,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((candidate) => candidate && fs.existsSync(candidate));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("dashboard preserves interactions and reports snapshot and job quality", {
    skip: browserPath ? false : "Chromium-based browser not available; set CHROME_PATH",
    timeout: 60000,
}, async () => {
    const data = {
        Server: {
            Connected: true, SnapshotTime: new Date().toISOString(), SnapshotIntervalMs: 10000,
            Endpoint: "opc.tcp://fixture:4843", ServerState: 0, ServiceLevel: 255,
            ServerStatus: {
                StartTime: new Date(Date.now() - 3600000).toISOString(), CurrentTime: new Date().toISOString(),
                BuildInfo: { ManufacturerName: "Fixture GmbH", ProductName: "FixtureServer", SoftwareVersion: "1.2.3" },
            },
            OperationalLimits: { MaxSubscriptionsPerSession: 10, MaxMonitoredItemsPerSubscription: 1000, MaxMonitoredItemsPerCall: 100 },
        },
        Machinery: { Machines: [
            {
                NodeId: "job-machine", Attributes: { DisplayName: "Job machine" },
                Identification: { SerialNumber: "before" }, Components: [],
                BuildingBlocks: { Foreign: [{ NodeId: "foreign-block" }] }, ProcessValues: [],
                ForeignMonitoringTypes: [{ NodeId: "foreign-monitoring" }],
                ForeignJobCandidates: [{ NodeId: "foreign-jobs" }],
                Jobs: [{
                    NodeId: "jobs", BrowseName: "JobManagement",
                    JobOrderControl: { NodeId: "control", Members: [{
                        NodeId: "orders", BrowseName: "JobOrderList", StatusCode: "UncertainInitialValue",
                        Value: [{ jobOrder: { jobOrderID: "123" }, state: [{ stateText: "Ended" }] }],
                    }] },
                }],
            },
            {
                NodeId: "block-machine", Attributes: { DisplayName: "Block machine" },
                Identification: {}, Components: [], ProcessValues: [], Jobs: [],
                BuildingBlocks: {
                    itemState: [
                        { NodeId: "block-a", BrowseName: "First", Members: {} },
                        { NodeId: "block-b", BrowseName: "Second", Members: {} },
                    ],
                    Foreign: [],
                },
            },
        ] },
    };
    const server = startHttpServer(() => data, 0);
    await new Promise((resolve) => server.once("listening", resolve));
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "machinery-dashboard-"));
    const browser = spawn(browserPath, [
        "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
        "--disable-background-networking", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    const exited = new Promise((resolve) => browser.once("exit", resolve));
    let send;
    try {
        const url = await new Promise((resolve, reject) => {
            let output = "";
            const timeout = setTimeout(() => reject(new Error("Browser startup timed out")), 15000);
            browser.stderr.on("data", (chunk) => {
                output += chunk;
                const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/);
                if (match) { clearTimeout(timeout); resolve(match[1]); }
            });
            browser.once("error", (error) => { clearTimeout(timeout); reject(error); });
            browser.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`Browser exited: ${code}`)); });
        });
        const socket = new WebSocket(url);
        await new Promise((resolve, reject) => {
            socket.addEventListener("open", resolve, { once: true });
            socket.addEventListener("error", reject, { once: true });
        });
        let nextId = 0;
        const pending = new Map();
        socket.addEventListener("message", (event) => {
            const message = JSON.parse(event.data);
            const request = pending.get(message.id);
            if (!request) return;
            pending.delete(message.id);
            if (message.error) request.reject(new Error(message.error.message));
            else request.resolve(message.result);
        });
        send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
            const id = ++nextId;
            pending.set(id, { resolve, reject });
            socket.send(JSON.stringify({ id, method, params, sessionId }));
        });
        const target = await send("Target.createTarget", { url: `http://127.0.0.1:${server.address().port}/` });
        const { sessionId } = await send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
        const evaluate = async (expression) => {
            const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
            if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
            return result.result.value;
        };
        let ready = false;
        for (let attempt = 0; attempt < 100 && !ready; attempt++) {
            await wait(100);
            ready = await evaluate("document.querySelectorAll('.detail-button').length === 2");
        }
        assert.ok(ready, "dashboard did not load");
        assert.equal(await evaluate("document.querySelector('.skeleton')"), null, "skeletons should be replaced once data arrived");
        assert.equal(await evaluate("document.querySelector('meta[name=\"color-scheme\"]').content"), "light dark");
        assert.match(await evaluate("document.querySelector('[data-machine-id=\"job-machine\"]').closest('.card').innerText"), /3 extensions/);
        assert.equal(await evaluate("document.querySelector('#coverage')"), null);
        assert.equal(await evaluate("document.querySelector('#errors').hidden"), true);
        assert.match(await evaluate("document.querySelector('#fetch-time').textContent"), /Last complete API fetch/);
        await evaluate("document.querySelector('#server-details').open = true");
        const serverInfo = await evaluate("document.querySelector('#server-info').innerText");
        assert.match(serverInfo, /opc\.tcp:\/\/fixture:4843/);
        assert.match(serverInfo, /State\s+Running/);
        assert.match(serverInfo, /FixtureServer/);
        assert.match(serverInfo, /Max monitored items/);

        data.Server.SnapshotTime = new Date(Date.now() - 31000).toISOString();
        assert.match(await evaluate("refresh().then(() => document.querySelector('#freshness-warning').textContent)"), /stale/i);
        data.Server.SnapshotIntervalMs = 60000;
        assert.equal(await evaluate("refresh().then(() => document.querySelector('#freshness-warning').hidden)"), true);
        delete data.Server.SnapshotIntervalMs;
        assert.match(await evaluate("refresh().then(() => document.querySelector('#freshness-warning').textContent)"), /unknown/i);
        data.Server.SnapshotIntervalMs = 10000;
        data.Server.SnapshotTime = new Date(Date.now() + 31000).toISOString();
        assert.match(await evaluate("refresh().then(() => document.querySelector('#freshness-warning').textContent)"), /future/i);
        data.Server.SnapshotTime = new Date().toISOString();
        await evaluate("refresh()");

        await evaluate("document.querySelector('[data-machine-id=\"job-machine\"]').click()");
        const extensionText = await evaluate("document.querySelector('#detail-content').innerText");
        assert.match(extensionText, /Extensions \(3\)/);
        assert.match(extensionText, /not counted as spec-matched implementations/);
        assert.match(extensionText, /Job extensions \(1\)/);
        await evaluate("[...document.querySelectorAll('#detail-content summary')].find(x => x.textContent === 'JobManagement').click()");
        const jobText = await evaluate("document.querySelector('#detail-content').innerText");
        assert.match(jobText, /JobOrderList \(1\).*UncertainInitialValue/);
        await evaluate("[...document.querySelectorAll('#detail-content summary')].find(x => x.textContent.startsWith('JobOrderList')).click()");
        await evaluate("[...document.querySelectorAll('#detail-content summary')].find(x => x.textContent === 'ID: 123').click()");
        assert.match(await evaluate("document.querySelector('#detail-content').innerText"), /Ended/);
        const offsets = await evaluate(`(() => {
            const summaries = [...document.querySelectorAll('#detail-content summary')];
            return ['JobManagement', 'JobOrderList', 'ID: 123', 'Complete entry data'].map(
                title => summaries.find(item => item.textContent.startsWith(title)).getBoundingClientRect().left
            );
        })()`);
        for (let index = 1; index < offsets.length; index++) {
            assert.ok(offsets[index] > offsets[index - 1], "nested details should be indented");
        }
        const borders = await evaluate(`(() => {
            const details = [...document.querySelectorAll('#detail-content details')];
            const open = details.find(item => item.open);
            const closed = details.find(item => !item.open);
            return [getComputedStyle(open).borderLeftColor, getComputedStyle(closed).borderLeftColor];
        })()`);
        assert.notEqual(borders[0], borders[1], "open details should have a visible boundary");
        await send("Emulation.setDeviceMetricsOverride", { width: 320, height: 720, deviceScaleFactor: 1, mobile: false }, sessionId);
        const dimensions = await evaluate(`(() => {
            const dialog = document.querySelector('#machine-dialog');
            return { width: dialog.clientWidth, contentWidth: dialog.scrollWidth };
        })()`);
        assert.ok(dimensions.contentWidth <= dimensions.width, "nested details should fit on a narrow screen");
        await send("Emulation.clearDeviceMetricsOverride", {}, sessionId);

        const selection = await evaluate(`(() => {
            const value = [...document.querySelectorAll('#detail-content dd')].find(x => x.textContent === 'before');
            const range = document.createRange(); range.selectNodeContents(value);
            const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
            return selection.toString();
        })()`);
        assert.equal(selection, "before");
        data.Machinery.Machines[0].Identification.SerialNumber = "after";
        assert.equal(await evaluate("refresh().then(() => document.getSelection().toString())"), "before");
        assert.match(await evaluate("document.querySelector('#detail-selection-warning').textContent"), /paused/);
        assert.match(await evaluate("document.querySelector('#detail-content').innerText"), /before/);
        await evaluate("document.getSelection().removeAllRanges()");
        for (let attempt = 0; attempt < 20; attempt++) {
            if (await evaluate("document.querySelector('#detail-content').innerText.includes('after')")) break;
            await wait(50);
        }
        assert.match(await evaluate("document.querySelector('#detail-content').innerText"), /after/);

        await evaluate("document.querySelector('#machine-dialog').close()");
        await wait(50);
        assert.equal(await evaluate("document.activeElement.dataset.machineId"), "job-machine");
        await evaluate("document.querySelector('[data-machine-id=\"block-machine\"]').click()");
        assert.equal(await evaluate("[...document.querySelectorAll('#detail-content details')].some(x => x.open)"), false);
        await evaluate("[...document.querySelectorAll('#detail-content summary')].find(x => x.textContent.includes('First')).click()");
        data.Machinery.Machines[1].BuildingBlocks.itemState.reverse();
        const open = await evaluate(`refresh().then(() => [...document.querySelectorAll('#detail-content details')]
            .filter(x => x.open).map(x => x.querySelector('summary').textContent))`);
        assert.deepEqual(open, ["itemState: First"]);
        await evaluate("document.querySelector('#machine-dialog').close()");

        /* Last message history: browser-only, newest first, capped at 15 entries. */
        const jobMachine = data.Machinery.Machines[0];
        jobMachine.BuildingBlocks.notifications = [
            { NodeId: "notifications", BrowseName: "Notifications", Members: { LastMessage: "MachineryItemState=Executing" } },
        ];
        await evaluate("refresh()");
        assert.match(await evaluate("document.querySelector('[data-machine-id=\"job-machine\"]').closest('.card').innerText"), /MachineryItemState=Executing/);
        jobMachine.BuildingBlocks.notifications[0].Members.LastMessage = "MachineryItemState=NotExecuting";
        await evaluate("refresh()");
        assert.match(await evaluate("document.querySelector('[data-machine-id=\"job-machine\"]').closest('.card').innerText"), /2 of 15 in history/);
        assert.equal(await evaluate("state.messages.get('job-machine').map(x => x.Value).join('|')"), "MachineryItemState=NotExecuting|MachineryItemState=Executing");

        await evaluate("document.querySelector('[data-machine-id=\"job-machine\"]').click()");
        assert.match(await evaluate("document.querySelector('#detail-content').innerText"), /Last message history \(2\)/);
        await evaluate("document.querySelector('#machine-dialog').close()");

        for (let index = 0; index < 20; index++) {
            jobMachine.BuildingBlocks.notifications[0].Members.LastMessage = `Message ${index}`;
            await evaluate("refresh()");
        }
        assert.equal(await evaluate("state.messages.get('job-machine').length"), 15);
        assert.equal(await evaluate("state.messages.get('job-machine')[0].Value"), "Message 19");

        /* Alarms and conditions: current state of every active alarm across the fleet. */
        jobMachine.ProcessValues = [{
            NodeId: "pv-temperature", Attributes: { DisplayName: "Temperature" },
            ActualValue: { Value: { Value: 95, StatusCode: "Good" }, EngineeringUnits: { displayName: "°C" } },
            Limits: { HighLimit: 90 }, Status: { ValueName: "ABOVE_HIGH_LIMIT - Value is above HighLimit", StatusCode: "Good" },
            AlarmSuppression: { ValueName: "NONE - no suppression" }, Alarms: [],
        }];
        await evaluate("refresh()");
        assert.equal(await evaluate("document.querySelector('#alarm-count').textContent"), "(1)");
        assert.equal(await evaluate("document.querySelector('#panel-machines').hidden"), false);
        assert.equal(await evaluate("document.querySelector('#panel-alarms').hidden"), true);
        assert.equal(await evaluate("document.querySelector('#tab-alarms').getAttribute('aria-selected')"), "false");

        await evaluate("document.querySelector('#tab-alarms').click()");
        assert.equal(await evaluate("document.querySelector('#tab-alarms').getAttribute('aria-selected')"), "true");
        assert.equal(await evaluate("document.querySelector('#panel-machines').hidden"), true);
        assert.equal(await evaluate("[...document.querySelectorAll('.tab-panel')].filter(x => !x.hidden).length"), 1);
        const alarmText = await evaluate("document.querySelector('#alarms').innerText");
        assert.match(alarmText, /ABOVE_HIGH_LIMIT/);
        assert.match(alarmText, /above HighLimit \(90\)/);
        assert.match(alarmText, /Temperature/);

        await evaluate("document.querySelector('#tab-events').click()");
        assert.match(await evaluate("document.querySelector('#events').innerText"), /Condition active.*Temperature: ABOVE_HIGH_LIMIT/);

        jobMachine.ProcessValues[0].ActualValue.Value.Value = 120.123456789;
        const eventsAfterValue = await evaluate("refresh().then(() => document.querySelector('#events').innerText)");
        assert.match(eventsAfterValue, /DataChange.*Temperature: 95 → 120[.,]123 °C/);
        assert.match(eventsAfterValue, /DataChange.*Job machine.*Temperature/);
        assert.match(await evaluate("document.querySelector('#alarms').innerText"), /120[.,]123 °C/);
        assert.match(await evaluate("[...document.querySelectorAll('#events td')].find((cell) => cell.textContent === 'Job machine').title"), /job-machine/);

        /* Table semantics, accessible type hints and tabular numerals. */
        assert.equal(await evaluate("document.querySelector('#events th').scope"), "col");
        assert.match(await evaluate("document.querySelector('#events table caption').textContent"), /Observed changes/);
        assert.ok(await evaluate("[...document.querySelectorAll('#events td')].find((cell) => cell.textContent === 'DataChange').getAttribute('aria-label').startsWith('DataChange -')"));
        assert.match(await evaluate("getComputedStyle(document.querySelector('#events td')).fontVariantNumeric"), /tabular-nums/);

        /* Dark mode follows the OS preference. */
        await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] }, sessionId);
        assert.equal(await evaluate("getComputedStyle(document.body).backgroundColor"), "rgb(13, 23, 32)");
        await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] }, sessionId);
        assert.equal(await evaluate("getComputedStyle(document.body).backgroundColor"), "rgb(243, 246, 248)");

        jobMachine.ProcessValues[0].Status.ValueName = "WITHIN_TOLERANCE - Value is in tolerance";
        await evaluate("refresh()");
        assert.equal(await evaluate("document.querySelector('#alarm-count').textContent"), "(0)");
        await evaluate("document.querySelector('#tab-events').click()");
        assert.match(await evaluate("document.querySelector('#events').innerText"), /Condition inactive/);

        await evaluate("document.querySelector('#tab-machines').click()");
        assert.equal(await evaluate("document.querySelector('#panel-machines').hidden"), false);
        assert.equal(await evaluate("document.querySelectorAll('#panel-machines .card').length"), 2);
        assert.match(await evaluate("document.querySelector('#panel-machines').innerText"), /Message 19/);
        assert.ok(await evaluate("state.events.length <= 1000"));
    } finally {
        if (send) await send("Browser.close").catch(() => {});
        let timeout;
        await Promise.race([exited, new Promise((resolve) => { timeout = setTimeout(resolve, 5000); })]);
        clearTimeout(timeout);
        if (browser.exitCode !== null) fs.rmSync(profile, { recursive: true, force: true });
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
});
