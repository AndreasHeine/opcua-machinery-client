"use strict";

const REFRESH_MS = 10000;
/* Browser-only history limits: 15 last-message values per machine, 1000 fleet events. */
const MAX_MESSAGE_HISTORY = 15;
const MAX_EVENTS = 1000;
const MAX_RENDERED_EVENTS = 150;
/* Status enum values that are not an alarm condition (OPC 40001-2 §7.1 Table 25). */
const NORMAL_STATUS_NAMES = ["NONE", "UNKNOWN", "WITHIN_TOLERANCE"];
const state = {
    machines: null, server: null, selected: null, lastFetch: null,
    detailPending: false, tab: "machines",
    /* History kept in the browser only - never sent back to the API. */
    messages: new Map(), conditions: new Map(), values: new Map(),
    events: [], machineIds: new Set(), connected: null,
};
const byId = (id) => document.getElementById(id);
const elements = {
    machines: byId("machines"), message: byId("machine-message"), count: byId("machine-count"),
    search: byId("search"), errors: byId("errors"),
    connection: byId("connection-status"), snapshot: byId("snapshot-time"), fetch: byId("fetch-time"),
    serverInfo: byId("server-info"),
    dialog: byId("machine-dialog"), detailTitle: byId("detail-title"), detailNode: byId("detail-node"),
    detail: byId("detail-content"), freshness: byId("freshness-warning"),
    detailSelection: byId("detail-selection-warning"),
    alarms: byId("alarms"), alarmCount: byId("alarm-count"), alarmSelection: byId("alarm-selection-warning"),
    events: byId("events"), eventCount: byId("event-count"), eventSelection: byId("event-selection-warning"),
};
const TABS = [
    { key: "machines", tab: byId("tab-machines"), panel: byId("panel-machines") },
    { key: "alarms", tab: byId("tab-alarms"), panel: byId("panel-alarms") },
    { key: "events", tab: byId("tab-events"), panel: byId("panel-events") },
];

function node(tag, className, text) {
    const result = document.createElement(tag);
    if (className) result.className = className;
    if (text !== undefined) result.textContent = text;
    return result;
}

function text(value) {
    if (value === null || value === undefined || value === "") return "Not available";
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
}

/* Rounded display for sensor floats - full-precision numbers are unreadable in tables. */
const numberFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 6 });
function formatValue(value) {
    return typeof value === "number" && Number.isFinite(value) ? numberFormat.format(value) : text(value);
}

function nameOf(item) {
    return text(item.Attributes?.DisplayName || item.Attributes?.BrowseName || item.DisplayName || item.BrowseName || item.NodeId);
}

/* Resolve a machine NodeId to its display name for the Events table. */
function machineNameOf(nodeId) {
    const machine = state.machines?.find((item) => item.NodeId === nodeId);
    return machine ? nameOf(machine) : null;
}

function labelValue(parent, label, value) {
    const container = node("div");
    container.append(node("span", "label", label), node("span", "value", text(value)));
    parent.append(container);
}

function listValues(parent, values) {
    const entries = Object.entries(values || {});
    if (!entries.length) {
        parent.append(node("p", "muted", "No data reported."));
        return;
    }
    const list = node("dl");
    for (const [key, value] of entries) {
        list.append(node("dt", "", key), node("dd", "", text(value)));
    }
    parent.append(list);
}

function detailNode(key) {
    const details = node("details");
    details.dataset.detailKey = JSON.stringify(key);
    return details;
}

function jsonDetails(parent, label, value, key) {
    const details = node("details");
    if (key !== undefined) details.dataset.detailKey = JSON.stringify(key);
    else if (parent.dataset.detailKey) details.dataset.detailKey = `${parent.dataset.detailKey}:json`;
    details.append(node("summary", "", label), node("pre", "", JSON.stringify(value, null, 2)));
    parent.append(details);
}

function hasSelectionWithin(element) {
    const selection = document.getSelection();
    return selection !== null && !selection.isCollapsed &&
        (element.contains(selection.anchorNode) || element.contains(selection.focusNode));
}

function showSelectionWarning() {
    const message = "Updates in this section are paused while text is selected. Clear the selection to resume.";
    elements.detailSelection.hidden = !state.detailPending;
    elements.detailSelection.textContent = state.detailPending ? message : "";
    for (const [element, warning] of [[elements.alarms, elements.alarmSelection], [elements.events, elements.eventSelection]]) {
        warning.hidden = !element.dataset.paused;
        warning.textContent = element.dataset.paused ? message : "";
    }
}

function section(parent, title) {
    const result = node("section", "detail-section");
    result.append(node("h3", "", title));
    parent.append(result);
    return result;
}

function blocksOf(machine) {
    return Object.entries(machine.BuildingBlocks || {})
        .filter(([key, value]) => key !== "Foreign" && Array.isArray(value) && value.length);
}

function foreignCount(machine) {
    return (machine.BuildingBlocks?.Foreign?.length || 0) +
        (machine.ForeignMonitoringTypes?.length || 0) + (machine.ForeignJobCandidates?.length || 0);
}

function timeOf(at) {
    const time = new Date(at);
    return Number.isNaN(time.getTime()) ? "Not available" : time.toLocaleTimeString();
}

/* ---------- Last message history (browser-only, newest first, max 15 entries) ---------- */

function lastMessageOf(machine) {
    const blocks = machine.BuildingBlocks?.notifications || [];
    const values = blocks.map((block) => block.Members?.LastMessage)
        .filter((value) => value !== null && value !== undefined);
    return values.length ? values.join(" · ") : null;
}

function messagesOf(machine) {
    return state.messages.get(machine.NodeId) || [];
}

function observeLastMessage(machine, now) {
    const value = lastMessageOf(machine);
    if (value === null) return;
    const entries = state.messages.get(machine.NodeId) || [];
    const latest = entries[0];
    if (latest && latest.Value === value) {
        latest.Count += 1;
        latest.SeenAt = now;
        return;
    }
    entries.unshift({ Value: value, At: now, Count: 1 });
    if (entries.length > MAX_MESSAGE_HISTORY) entries.length = MAX_MESSAGE_HISTORY;
    state.messages.set(machine.NodeId, entries);
    pushEvent({ At: now, Kind: "Last message", Machine: machine.NodeId, Detail: value });
}

function renderMessageHistory(parent, machine) {
    const entries = messagesOf(machine);
    if (!entries.length) {
        parent.append(node("p", "muted", "No last message reported yet."));
        return;
    }
    const list = node("ul", "history");
    for (const entry of entries) {
        const item = node("li");
        item.append(
            node("span", "history-time", timeOf(entry.At)),
            node("span", "history-value", entry.Value),
            node("span", "muted", entry.Count > 1 ? `seen ${entry.Count}× since ${timeOf(entry.SeenAt)}` : "unchanged"),
        );
        list.append(item);
    }
    parent.append(list);
    parent.append(node("p", "muted", `Browser-only history of the last ${entries.length} of ${MAX_MESSAGE_HISTORY} message values.`));
}

/* ---------- Fleet events (browser-only, newest first, max 1000) ---------- */

function pushEvent(event) {
    state.events.unshift(event);
    if (state.events.length > MAX_EVENTS) state.events.length = MAX_EVENTS;
}

/* ---------- Alarms and conditions (current state of every active alarm) ---------- */

function statusName(status) {
    if (!status) return null;
    const raw = `${status.ValueName ?? status.displayName ?? ""}`;
    return raw.split(" - ")[0].trim() || null;
}

function unitOf(processValue) {
    const units = processValue.ActualValue?.EngineeringUnits;
    return units?.displayName || units?.displayUnit || null;
}

function breachedLimit(processValue) {
    const value = processValue.ActualValue?.Value?.Value;
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    const limits = processValue.Limits || {};
    for (const [name, key] of [["HighHighLimit", "high-high"], ["HighLimit", "high"], ["LowLimit", "low"], ["LowLowLimit", "low-low"]]) {
        const limit = limits[name];
        if (typeof limit !== "number" || !Number.isFinite(limit)) continue;
        if (key === "high-high" || key === "high") {
            if (value > limit) return `${key === "high-high" ? "above HighHighLimit" : "above HighLimit"} (${formatValue(limit)})`;
        } else if (value < limit) {
            return `${key === "low-low" ? "below LowLowLimit" : "below LowLimit"} (${formatValue(limit)})`;
        }
    }
    return null;
}

function alarmObjectState(alarm) {
    const children = alarm.Children || [];
    const triggered = children.filter((child) => child.Value === true);
    const detail = children
        .filter((child) => child.NodeClass === "Variable" && child.Value !== null && child.Value !== "")
        .map((child) => `${child.BrowseName}: ${text(child.Value)}`)
        .join(" · ");
    return { Active: triggered.length > 0, Detail: detail || "No variable reported" };
}

function observeConditions(machine, now, seenKeys) {
    for (const processValue of machine.ProcessValues || []) {
        const status = processValue.Status;
        const name = statusName(status);
        const active = name !== null && !NORMAL_STATUS_NAMES.includes(name);
        const key = `${machine.NodeId}|${processValue.NodeId}|status`;
        seenKeys.add(key);
        if (!active) {
            const previous = state.conditions.get(key);
            if (previous) {
                pushEvent({ At: now, Kind: "Condition inactive", Machine: machine.NodeId, Detail: `${previous.Condition} → ${name ?? "normal"}` });
                state.conditions.delete(key);
            }
            continue;
        }
        const previous = state.conditions.get(key);
        if (previous === undefined || previous.Condition !== name) {
            pushEvent({
                At: now,
                Kind: previous === undefined ? "Condition active" : "Condition state changed",
                Machine: machine.NodeId,
                Detail: `${nameOf(processValue)}: ${status.ValueName ?? name}`,
            });
        }
        state.conditions.set(key, {
            Machine: nameOf(machine), MachineNodeId: machine.NodeId, ProcessValue: nameOf(processValue),
            Condition: name, ConditionText: status.ValueName ?? name,
            Value: processValue.ActualValue?.Value?.Value, Unit: unitOf(processValue),
            Limit: breachedLimit(processValue), Suppression: statusName(processValue.AlarmSuppression),
            StatusCode: processValue.ActualValue?.Value?.StatusCode ?? status.StatusCode ?? null,
            Since: previous?.Since ?? now, LastSeen: now, Count: (previous?.Count ?? 0) + 1,
        });
    }
    for (const processValue of machine.ProcessValues || []) {
        for (const alarm of processValue.Alarms || []) {
            const { Active, Detail } = alarmObjectState(alarm);
            const key = `${machine.NodeId}|${processValue.NodeId}|alarm|${alarm.NodeId}`;
            seenKeys.add(key);
            const previous = state.conditions.get(key);
            if (Active) {
                if (previous === undefined) {
                    pushEvent({ At: now, Kind: "Condition active", Machine: machine.NodeId, Detail: `${nameOf(processValue)}: ${alarm.BrowseName ?? nameOf(alarm)}` });
                }
                state.conditions.set(key, {
                    Machine: nameOf(machine), MachineNodeId: machine.NodeId, ProcessValue: nameOf(processValue),
                    Condition: alarm.BrowseName ?? nameOf(alarm), ConditionText: alarm.DisplayName ?? alarm.BrowseName ?? nameOf(alarm),
                    Value: null, Unit: null, Limit: null, Suppression: statusName(processValue.AlarmSuppression),
                    StatusCode: null, Detail, Since: previous?.Since ?? now, LastSeen: now, Count: (previous?.Count ?? 0) + 1,
                });
            } else if (previous) {
                pushEvent({ At: now, Kind: "Condition inactive", Machine: machine.NodeId, Detail: `${nameOf(processValue)}: ${alarm.BrowseName ?? nameOf(alarm)}` });
                state.conditions.delete(key);
            }
        }
    }
    /* DataChange: value diffs of subscribed ProcessValues between snapshots. */
    for (const processValue of machine.ProcessValues || []) {
        const actual = processValue.ActualValue?.Value;
        if (actual === undefined || actual === null) continue;
        const key = `${machine.NodeId}|${processValue.NodeId}|value`;
        const previous = state.values.get(key);
        if (previous !== undefined && previous !== actual.Value) {
            pushEvent({
                At: now, Kind: "DataChange", Machine: machine.NodeId,
                Detail: `${nameOf(processValue)}: ${formatValue(previous)} → ${formatValue(actual.Value)}${unitOf(processValue) ? ` ${unitOf(processValue)}` : ""}`,
            });
        }
        state.values.set(key, actual.Value);
    }
}

function renderTable(parent, columns, rows, emptyText, caption) {
    parent.replaceChildren();
    if (!rows.length) {
        parent.append(node("p", "muted", emptyText));
        return;
    }
    const table = node("table");
    if (caption) table.append(node("caption", "visually-hidden", caption));
    const headRow = node("tr");
    for (const column of columns) {
        const head = node("th", "", column.label);
        head.scope = "col";
        headRow.append(head);
    }
    const head = node("thead");
    head.append(headRow);
    const body = node("tbody");
    for (const row of rows) {
        const line = node("tr");
        for (const column of columns) {
            const cell = node("td", column.className?.(row) ?? "", column.value(row));
            const title = column.title?.(row);
            if (title) cell.title = title;
            const ariaLabel = column.ariaLabel?.(row);
            if (ariaLabel) cell.setAttribute("aria-label", ariaLabel);
            line.append(cell);
        }
        body.append(line);
    }
    table.append(head, body);
    parent.append(table);
}

const conditionColumns = [
    { label: "Machine", value: (row) => row.Machine },
    { label: "Process value", value: (row) => row.ProcessValue },
    { label: "Condition", value: (row) => row.ConditionText, className: () => "state-active" },
    { label: "Current value", value: (row) => `${formatValue(row.Value)}${row.Unit ? ` ${row.Unit}` : ""}` },
    { label: "Limit breach", value: (row) => row.Limit ?? "Not applicable" },
    { label: "Suppression", value: (row) => row.Suppression ?? "Not available" },
    { label: "Status code", value: (row) => row.StatusCode ?? "Not available" },
    { label: "Detail", value: (row) => row.Detail ?? "Not applicable" },
    { label: "Active since", value: (row) => timeOf(row.Since) },
    { label: "Observations", value: (row) => `${row.Count}` },
];

/* OPC UA terminology for the Events Type column. All kinds are derived by
   diffing API snapshots in the browser - none is a replayed server
   notification - so every entry carries a hint that says so. */
const KIND_META = {
    "DataChange": {
        className: "type-data",
        hint: "DataChange - a subscribed variable's value differs from the previous API snapshot (OPC 10000-4 DataChangeNotification analogue, observed by polling).",
    },
    "Condition active": {
        className: "state-active",
        hint: "Condition active - an alarm or limit condition became active (A&C: a Condition whose ActiveState is true), derived from polled condition state.",
    },
    "Condition state changed": {
        className: "type-condition",
        hint: "Condition state changed - the condition transitioned to another state (A&C condition states), derived from polled condition data.",
    },
    "Condition inactive": {
        className: "state-clear",
        hint: "Condition inactive - the condition returned to its normal (inactive) state, derived from polled condition data.",
    },
    "Last message": {
        className: "type-message",
        hint: "The machine's last reported message (MachineryItemState / MachineryOperationMode) changed between API snapshots.",
    },
    "Address space changed": {
        className: "type-discovery",
        hint: "Address space changed - a machine appeared or disappeared between API snapshots (information-model change observed via browsing).",
    },
    "Session": {
        className: "type-session",
        hint: "Session - the client session's connection state to the OPC UA server changed.",
    },
};

const eventColumns = [
    { label: "Time", value: (row) => timeOf(row.At) },
    {
        label: "Type", value: (row) => row.Kind,
        className: (row) => KIND_META[row.Kind]?.className ?? "",
        title: (row) => KIND_META[row.Kind]?.hint ?? "",
        /* The hint repeats the visible kind name first, so the accessible
           name stays complete while screen readers also hear the meaning. */
        ariaLabel: (row) => KIND_META[row.Kind]?.hint ?? "",
    },
    {
        label: "Machine",
        value: (row) => machineNameOf(row.Machine) ?? row.Machine ?? "Server",
        title: (row) => (row.Machine ? `NodeId: ${row.Machine}` : ""),
        ariaLabel: (row) => {
            if (!row.Machine) return "";
            const name = machineNameOf(row.Machine);
            return name && name !== row.Machine ? `${name}, NodeId ${row.Machine}` : row.Machine;
        },
    },
    { label: "Detail", value: (row) => row.Detail ?? "" },
];

function renderAlarms() {
    if (hasSelectionWithin(elements.alarms)) {
        elements.alarms.dataset.paused = "true";
        showSelectionWarning();
        return;
    }
    delete elements.alarms.dataset.paused;
    showSelectionWarning();
    const rows = Array.from(state.conditions.values()).sort((a, b) => b.LastSeen - a.LastSeen);
    elements.alarmCount.textContent = `(${rows.length})`;
    renderTable(elements.alarms, conditionColumns, rows, "No alarm or deviation condition is active in the current snapshot.", "Active alarm and deviation conditions");
}

function renderEvents() {
    if (hasSelectionWithin(elements.events)) {
        elements.events.dataset.paused = "true";
        showSelectionWarning();
        return;
    }
    delete elements.events.dataset.paused;
    showSelectionWarning();
    const rows = state.events.slice(0, MAX_RENDERED_EVENTS);
    elements.eventCount.textContent = `(${state.events.length}${state.events.length > rows.length ? ` of ${MAX_EVENTS} kept` : ""})`;
    renderTable(elements.events, eventColumns, rows, "No observations recorded yet - types use OPC UA terms but are derived from API snapshots, not replayed notifications.", "Observed changes");
}

function observeSnapshot(machines, server, now) {
    const ids = new Set(machines.map((machine) => machine.NodeId));
    for (const id of state.machineIds) {
        if (!ids.has(id)) pushEvent({ At: now, Kind: "Address space changed", Machine: id, Detail: "machine removed" });
    }
    for (const id of ids) {
        if (!state.machineIds.has(id)) pushEvent({ At: now, Kind: "Address space changed", Machine: id, Detail: "machine added" });
    }
    state.machineIds = ids;
    const connected = Boolean(server?.Connected);
    if (state.connected !== null && state.connected !== connected) {
        pushEvent({ At: now, Kind: "Session", Detail: connected ? "connected" : "disconnected" });
    }
    state.connected = connected;

    const seenKeys = new Set();
    for (const machine of machines) {
        observeLastMessage(machine, now);
        observeConditions(machine, now, seenKeys);
    }
    for (const key of Array.from(state.conditions.keys())) {
        if (!seenKeys.has(key)) {
            const condition = state.conditions.get(key);
            pushEvent({ At: now, Kind: "Condition inactive", Machine: condition.MachineNodeId, Detail: `${condition.ProcessValue}: ${condition.Condition}` });
            state.conditions.delete(key);
        }
    }
    /* Drop history of machines that no longer exist. */
    for (const id of Array.from(state.messages.keys())) {
        if (!ids.has(id)) state.messages.delete(id);
    }
    for (const key of Array.from(state.values.keys())) {
        if (!ids.has(key.split("|")[0])) state.values.delete(key);
    }
}

function renderSkeletons(count = 6) {
    elements.machines.replaceChildren();
    for (let index = 0; index < count; index += 1) {
        const card = node("article", "card");
        card.setAttribute("aria-hidden", "true");
        card.append(
            node("div", "skeleton skeleton-title"),
            node("div", "skeleton skeleton-line"),
            node("div", "skeleton skeleton-line"),
            node("div", "skeleton skeleton-button"),
        );
        elements.machines.append(card);
    }
}

function renderMachines() {
    const activeNode = document.activeElement?.dataset.machineId;
    elements.machines.replaceChildren();
    if (!state.machines) {
        renderSkeletons();
        return;
    }
    const query = elements.search.value.trim().toLocaleLowerCase();
    const matches = state.machines.filter((machine) => {
        const searchable = [nameOf(machine), machine.NodeId, ...Object.values(machine.Identification || {})];
        return searchable.some((value) => text(value).toLocaleLowerCase().includes(query));
    });
    elements.count.textContent = `(${matches.length}${query ? ` of ${state.machines.length}` : ""})`;
    elements.message.hidden = matches.length > 0;
    elements.message.textContent = state.machines.length === 0
        ? (state.server ? "No machines reported in the current snapshot." : "Waiting for the first server snapshot.")
        : "No machines match your search.";

    for (const machine of matches) {
        const card = node("article", "card");
        const header = node("div", "card-header");
        const title = node("div");
        title.append(node("h3", "", nameOf(machine)), node("p", "muted node-id", text(machine.NodeId)));
        header.append(title);
        const meta = node("div", "card-meta");
        labelValue(meta, "State", machine.MachineryItemState);
        labelValue(meta, "Operation mode", machine.MachineryOperationMode);
        labelValue(meta, "Manufacturer", machine.Identification?.Manufacturer);
        labelValue(meta, "Components", (machine.Components || []).length);
        const blockLabel = node("span", "label", "Spec-matched building blocks");
        const badges = node("div", "badges");
        for (const [key, entries] of blocksOf(machine)) {
            badges.append(node("span", "badge", `${key}${entries.length > 1 ? ` (${entries.length})` : ""}`));
        }
        if (!badges.childNodes.length) badges.append(node("span", "muted", "None reported"));
        if (foreignCount(machine)) {
            const count = foreignCount(machine);
            badges.append(node("span", "badge foreign", `${count} ${count === 1 ? "extension" : "extensions"}`));
        }
        const messages = messagesOf(machine);
        const lastMessage = node("p", "muted last-message");
        lastMessage.append(
            node("span", "label", "Last message"),
            node("span", "value", messages.length ? messages[0].Value : lastMessageOf(machine) ?? "Not available"),
        );
        if (messages.length > 1) lastMessage.append(node("span", "muted", ` · ${messages.length} of ${MAX_MESSAGE_HISTORY} in history`));
        const summary = node("p", "muted card-summary", `${(machine.ProcessValues || []).length} process values · ${(machine.Jobs || []).length} job management`);
        const button = node("button", "detail-button", "View details");
        button.type = "button";
        button.dataset.machineId = machine.NodeId;
        button.addEventListener("click", () => {
            state.selected = machine.NodeId;
            renderDetail();
            elements.dialog.showModal();
        });
        card.append(header, meta, blockLabel, badges, lastMessage, summary, button);
        elements.machines.append(card);
    }
    if (activeNode) {
        const button = Array.from(elements.machines.querySelectorAll("button")).find((item) => item.dataset.machineId === activeNode);
        if (button) button.focus();
    }
}

function renderComponents(parent, components) {
    const list = node("ul");
    for (const [index, component] of components.entries()) {
        const item = node("li");
        const details = detailNode(["component", component.NodeId ?? index]);
        details.append(node("summary", "", `${nameOf(component)} — ${text(component.NodeId)}`));
        listValues(details, component.Identification);
        if (component.Components?.length) renderComponents(details, component.Components);
        item.append(details);
        list.append(item);
    }
    parent.append(list);
}

function renderDetail() {
    const sameMachine = elements.detail.dataset.machineId === state.selected;
    if (sameMachine && hasSelectionWithin(elements.detail)) {
        state.detailPending = true;
        showSelectionWarning();
        return;
    }
    state.detailPending = false;
    showSelectionWarning();
    const previousDetails = sameMachine ? Array.from(elements.detail.querySelectorAll("details")) : [];
    const focusedKey = previousDetails.find((item) => item.querySelector(":scope > summary") === document.activeElement)?.dataset.detailKey;
    const openDetails = new Map(previousDetails.map((item) => [item.dataset.detailKey, item.open]));
    const scrollTop = sameMachine ? elements.dialog.scrollTop : 0;
    elements.detail.replaceChildren();
    elements.detail.dataset.machineId = state.selected;
    const machine = state.machines?.find((item) => item.NodeId === state.selected);
    if (!machine) {
        elements.detailTitle.textContent = "Machine no longer available";
        elements.detailNode.textContent = text(state.selected);
        elements.detail.append(node("p", "empty", "This machine is not present in the latest snapshot."));
        return;
    }
    elements.detailTitle.textContent = nameOf(machine);
    elements.detailNode.textContent = text(machine.NodeId);
    const identification = section(elements.detail, "Identification");
    listValues(identification, machine.Identification);

    const messages = section(elements.detail, `Last message history (${messagesOf(machine).length})`);
    renderMessageHistory(messages, machine);

    const components = section(elements.detail, `Components (${(machine.Components || []).length} direct)`);
    if (machine.Components?.length) renderComponents(components, machine.Components);
    else components.append(node("p", "muted", "No components reported."));

    const blocks = section(elements.detail, "Spec-matched building blocks");
    const matched = blocksOf(machine);
    if (!matched.length) blocks.append(node("p", "muted", "No spec-matched building blocks reported."));
    for (const [key, entries] of matched) {
        for (const [index, block] of entries.entries()) {
            const details = detailNode(["block", block.NodeId ?? [key, index]]);
            details.append(node("summary", "", `${key}: ${text(block.DisplayName || block.BrowseName || block.NodeId)}`));
            listValues(details, block.Members);
            jsonDetails(details, "Complete block data", block);
            blocks.append(details);
        }
    }

    const values = section(elements.detail, `Process values (${(machine.ProcessValues || []).length})`);
    if (!machine.ProcessValues?.length) values.append(node("p", "muted", "No spec-matched process values reported."));
    for (const [index, value] of (machine.ProcessValues || []).entries()) {
        const details = detailNode(["processValue", value.NodeId ?? index]);
        details.append(node("summary", "", nameOf(value)));
        const actual = value.ActualValue || {};
        listValues(details, {
            NodeId: value.NodeId,
            Value: formatValue(actual.Value?.Value),
            Unit: actual.EngineeringUnits?.displayName || actual.EngineeringUnits?.displayUnit,
            StatusCode: actual.Value?.StatusCode,
            Status: value.Status,
            EURange: actual.EURange,
        });
        jsonDetails(details, "Complete process value data", value);
        values.append(details);
    }

    const jobs = section(elements.detail, `Job management (${(machine.Jobs || []).length})`);
    if (!machine.Jobs?.length) jobs.append(node("p", "muted", "No spec-matched job management reported."));
    for (const [index, job] of (machine.Jobs || []).entries()) {
        const jobKey = job.NodeId ?? index;
        const details = detailNode(["job", jobKey]);
        details.append(node("summary", "", text(job.DisplayName || job.BrowseName || job.NodeId)));
        for (const [title, container] of [["Job order control", job.JobOrderControl], ["Job order results", job.JobOrderResults]]) {
            if (!container) continue;
            details.append(node("h3", "", `${title}${container.ExpectedContainer ? " (foreign/vendor container)" : ""}`));
            if (container.Note) details.append(node("p", "muted", text(container.Note)));
            if (container.CurrentStateNote) details.append(node("p", "muted", text(container.CurrentStateNote)));
            renderJobMembers(details, container.Members || [], [jobKey, container.NodeId ?? title]);
        }
        jsonDetails(details, "Complete job management data", job);
        jobs.append(details);
    }

    const foreign = section(elements.detail, `Extensions (${foreignCount(machine)})`);
    foreign.append(node("p", "muted", "These extensions are not counted as spec-matched implementations. Foreign monitoring values are read once, not subscribed."));
    for (const [title, items] of [
        ["Building blocks", machine.BuildingBlocks?.Foreign || []],
        ["Monitoring types", machine.ForeignMonitoringTypes || []],
        ["Job extensions", machine.ForeignJobCandidates || []],
    ]) {
        if (items.length) jsonDetails(foreign, `${title} (${items.length})`, items, ["foreign", title]);
    }
    const newDetails = Array.from(elements.detail.querySelectorAll("details"));
    newDetails.forEach((item) => {
        item.open = openDetails.get(item.dataset.detailKey) || false;
    });
    if (focusedKey) newDetails.find((item) => item.dataset.detailKey === focusedKey)?.querySelector(":scope > summary")?.focus();
    elements.dialog.scrollTop = scrollTop;
}

function renderJobMembers(parent, members, containerKey) {
    if (!members.length) {
        parent.append(node("p", "muted", "No data reported."));
        return;
    }
    for (const [index, member] of members.entries()) {
        const name = member.BrowseName || `Member ${index + 1}`;
        const quality = `StatusCode: ${text(member.StatusCode)}`;
        const value = member.Value;
        const key = ["jobMember", ...containerKey, member.NodeId ?? name];
        if (value !== null && typeof value === "object") {
            const details = detailNode(key);
            const count = Array.isArray(value) ? ` (${value.length})` : "";
            details.append(node("summary", "", `${name}${count} — ${quality}`));
            if (Array.isArray(value)) {
                if (!value.length) details.append(node("p", "muted", "No entries."));
                for (const [entryIndex, entry] of value.entries()) {
                    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
                        const order = entry.jobOrder;
                        const id = order?.jobOrderID ?? entry.jobOrderID ?? entry.ID;
                        const entryDetails = detailNode([...key, "entry", id ?? "", entryIndex]);
                        entryDetails.append(node("summary", "", id == null ? `Entry ${entryIndex + 1}` : `ID: ${text(id)}`));
                        if (order) {
                            const states = Array.isArray(entry.state)
                                ? entry.state.map((item) => item?.stateText ?? item?.stateNumber).filter((item) => item != null)
                                : entry.state;
                            listValues(entryDetails, {
                                "Job order ID": order.jobOrderID, State: Array.isArray(states) ? states.join(", ") : states,
                                Description: order.description, "Work master ID": order.workMasterID,
                            });
                        } else if (id != null) {
                            listValues(entryDetails, { ID: id, Description: entry.description });
                        }
                        jsonDetails(entryDetails, "Complete entry data", entry);
                        details.append(entryDetails);
                    } else {
                        details.append(node("p", "value", text(entry)));
                    }
                }
            } else {
                jsonDetails(details, "Complete member data", value);
            }
            parent.append(details);
        } else {
            listValues(parent, { [name]: `${formatValue(value)} (${quality})` });
        }
    }
}

function renderServer() {
    const server = state.server;
    const time = server?.SnapshotTime && new Date(server.SnapshotTime);
    const validTime = time && !Number.isNaN(time.getTime());
    const interval = server?.SnapshotIntervalMs;
    let warning = "";
    if (server) {
        if (!validTime || typeof interval !== "number" || !Number.isFinite(interval) || interval <= 0) {
            warning = "Snapshot freshness is unknown: its generation time or refresh interval is unavailable.";
        } else {
            const age = Date.now() - time.getTime();
            const limit = Math.max(30000, interval * 3);
            if (age > limit) warning = "The snapshot is stale. Machine values and connection status may no longer be current.";
            else if (age < -limit) warning = "Snapshot freshness is unknown: its generation time is in the future.";
        }
    }
    elements.freshness.hidden = !warning;
    elements.freshness.textContent = warning;
    elements.connection.className = `status ${server ? (server.Connected && !warning ? "" : "warning") : "neutral"}`;
    elements.connection.textContent = server ? `At snapshot: ${server.Connected ? "connected" : "disconnected"}` : "Server status unavailable";
    elements.snapshot.textContent = validTime
        ? `Snapshot generated: ${time.toLocaleString()}`
        : "Snapshot time unavailable";
    elements.fetch.textContent = state.lastFetch
        ? `Last complete API fetch: ${state.lastFetch.toLocaleTimeString()}`
        : "No complete API fetch yet";
    renderServerInfo(server);
}

const SERVER_STATE_NAMES = { 0: "Running", 1: "Focused", 2: "Shutdown", 3: "Failed" };

function renderServerInfo(server) {
    const parent = elements.serverInfo;
    parent.replaceChildren();
    if (!server) {
        parent.append(node("p", "muted", "Server status unavailable."));
        return;
    }
    const status = server.ServerStatus || {};
    const build = status.BuildInfo || {};
    const limits = server.OperationalLimits || {};
    const at = (value) => (value && !Number.isNaN(new Date(value).getTime()) ? new Date(value).toLocaleString() : null);
    listValues(parent, {
        Endpoint: server.Endpoint,
        State: SERVER_STATE_NAMES[server.ServerState] ?? text(server.ServerState),
        "Service level": server.ServiceLevel,
        "Server time": at(status.CurrentTime),
        "Server start": at(status.StartTime),
        Manufacturer: build.ManufacturerName,
        Product: build.ProductName,
        "Software version": build.SoftwareVersion,
        "Max subscriptions": limits.MaxSubscriptionsPerSession,
        "Max monitored items": limits.MaxMonitoredItemsPerSubscription,
        "Max monitored items per call": limits.MaxMonitoredItemsPerCall,
    });
}

async function fetchJson(path) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
        const response = await fetch(path, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json();
    } finally {
        clearTimeout(timeout);
    }
}

async function doRefresh() {
    const results = await Promise.allSettled([fetchJson("/machines"), fetchJson("/server")]);
    const errors = [];
    const [machines, server] = results;
    if (machines.status === "fulfilled" && Array.isArray(machines.value)) state.machines = machines.value;
    else errors.push(machines.status === "rejected" ? `/machines: ${String(machines.reason)}` : "/machines: invalid response");
    if (server.status === "fulfilled" && (server.value === null || typeof server.value === "object")) state.server = server.value;
    else errors.push(server.status === "rejected" ? `/server: ${String(server.reason)}` : "/server: invalid response");
    if (!errors.length) state.lastFetch = new Date();
    const showErrors = () => {
        elements.errors.hidden = errors.length === 0;
        elements.errors.textContent = errors.length ? `Some data could not be refreshed. Previously fetched data may be stale.\n${errors.join("\n")}` : "";
    };
    showErrors();
    try {
        if (state.machines) {
            observeSnapshot(state.machines, state.server, Date.now());
            renderMachines();
            renderAlarms();
            renderEvents();
        } else {
            elements.message.textContent = "Machines could not be loaded.";
        }
        if (elements.dialog.open) renderDetail();
        renderServer();
    } catch (renderError) {
        /*
         * A render throw must not become an unhandled rejection in the browser console every 10s -
         * the polling chain reschedules via .finally either way. Surface it in the error banner.
         */
        console.error("dashboard: render failed", renderError);
        errors.push(`render: ${String(renderError)}`);
        showErrors();
    }
}

/* Single polling chain: refresh() reuses an in-flight run and always reschedules once. */
let refreshTimer = null;
let refreshPromise = null;
function scheduleRefresh(delay = REFRESH_MS) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, delay);
}
function refresh() {
    if (!refreshPromise) {
        refreshPromise = doRefresh().finally(() => {
            refreshPromise = null;
            scheduleRefresh();
        });
    }
    return refreshPromise;
}

/* Background tabs throttle timers; refresh promptly when the page becomes visible again. */
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    const age = state.lastFetch ? Date.now() - state.lastFetch.getTime() : Infinity;
    if (!state.machines || age >= REFRESH_MS) refresh();
    else scheduleRefresh(Math.max(0, REFRESH_MS - age));
});

elements.search.addEventListener("input", renderMachines);

/* Tabs: Machines / Alarms and conditions / Events. Hidden panels are still updated by refresh(). */
function activateTab(key, focusPanel = true) {
    state.tab = key;
    for (const tab of TABS) {
        const active = tab.key === key;
        tab.tab.setAttribute("aria-selected", String(active));
        tab.tab.tabIndex = active ? 0 : -1;
        tab.panel.hidden = !active;
        if (active && focusPanel) tab.panel.focus();
    }
    showSelectionWarning();
    if (key === "alarms") renderAlarms();
    else if (key === "events") renderEvents();
    else renderMachines();
}

for (const tab of TABS) {
    tab.tab.addEventListener("click", () => activateTab(tab.key, false));
    tab.tab.addEventListener("keydown", (event) => {
        const index = TABS.findIndex((candidate) => candidate.key === tab.key);
        const next = event.key === "ArrowRight" ? TABS[(index + 1) % TABS.length]
            : event.key === "ArrowLeft" ? TABS[(index - 1 + TABS.length) % TABS.length]
                : null;
        if (!next) return;
        event.preventDefault();
        activateTab(next.key);
        next.tab.focus();
    });
}

byId("close-dialog").addEventListener("click", () => elements.dialog.close());
elements.dialog.addEventListener("close", () => {
    const selected = state.selected;
    state.selected = null;
    state.detailPending = false;
    showSelectionWarning();
    if (document.activeElement === document.body || elements.dialog.contains(document.activeElement)) {
        const button = Array.from(elements.machines.querySelectorAll("button")).find((item) => item.dataset.machineId === selected);
        if (button) button.focus();
        else if (state.tab === "machines") elements.search.focus();
        else byId(`tab-${state.tab}`).focus();
    }
});
document.addEventListener("selectionchange", () => {
    if (state.detailPending && elements.dialog.open && !hasSelectionWithin(elements.detail)) renderDetail();
    for (const element of [elements.alarms, elements.events]) {
        if (element.dataset.paused && !hasSelectionWithin(element)) {
            delete element.dataset.paused;
            showSelectionWarning();
            if (element === elements.alarms) renderAlarms();
            else renderEvents();
        }
    }
});
refresh();
