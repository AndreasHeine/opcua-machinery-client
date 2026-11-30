"use strict";

const REFRESH_MS = 10000;
const state = {
    machines: null, server: null, selected: null, lastFetch: null,
    detailPending: false,
};
const byId = (id) => document.getElementById(id);
const elements = {
    machines: byId("machines"), message: byId("machine-message"), count: byId("machine-count"),
    search: byId("search"), errors: byId("errors"),
    connection: byId("connection-status"), snapshot: byId("snapshot-time"), fetch: byId("fetch-time"),
    dialog: byId("machine-dialog"), detailTitle: byId("detail-title"), detailNode: byId("detail-node"),
    detail: byId("detail-content"), freshness: byId("freshness-warning"),
    detailSelection: byId("detail-selection-warning"),
};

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

function nameOf(item) {
    return text(item.Attributes?.DisplayName || item.Attributes?.BrowseName || item.DisplayName || item.BrowseName || item.NodeId);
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

function renderMachines() {
    const activeNode = document.activeElement?.dataset.machineId;
    elements.machines.replaceChildren();
    if (!state.machines) return;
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
        const summary = node("p", "muted card-summary", `${(machine.ProcessValues || []).length} process values · ${(machine.Jobs || []).length} job management`);
        const button = node("button", "detail-button", "View details");
        button.type = "button";
        button.dataset.machineId = machine.NodeId;
        button.addEventListener("click", () => {
            state.selected = machine.NodeId;
            renderDetail();
            elements.dialog.showModal();
        });
        card.append(header, meta, blockLabel, badges, summary, button);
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
            Value: actual.Value?.Value,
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
            listValues(parent, { [name]: `${text(value)} (${quality})` });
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

async function refresh() {
    const results = await Promise.allSettled([fetchJson("/machines"), fetchJson("/server")]);
    const errors = [];
    const [machines, server] = results;
    if (machines.status === "fulfilled" && Array.isArray(machines.value)) state.machines = machines.value;
    else errors.push(machines.status === "rejected" ? `/machines: ${String(machines.reason)}` : "/machines: invalid response");
    if (server.status === "fulfilled" && (server.value === null || typeof server.value === "object")) state.server = server.value;
    else errors.push(server.status === "rejected" ? `/server: ${String(server.reason)}` : "/server: invalid response");
    if (!errors.length) state.lastFetch = new Date();
    elements.errors.hidden = errors.length === 0;
    elements.errors.textContent = errors.length ? `Some data could not be refreshed. Previously fetched data may be stale.\n${errors.join("\n")}` : "";
    if (state.machines) renderMachines();
    else elements.message.textContent = "Machines could not be loaded.";
    if (elements.dialog.open) renderDetail();
    renderServer();
    setTimeout(refresh, REFRESH_MS);
}

elements.search.addEventListener("input", renderMachines);
byId("close-dialog").addEventListener("click", () => elements.dialog.close());
elements.dialog.addEventListener("close", () => {
    const selected = state.selected;
    state.selected = null;
    state.detailPending = false;
    showSelectionWarning();
    if (document.activeElement === document.body || elements.dialog.contains(document.activeElement)) {
        const button = Array.from(elements.machines.querySelectorAll("button")).find((item) => item.dataset.machineId === selected);
        (button || elements.search).focus();
    }
});
document.addEventListener("selectionchange", () => {
    if (state.detailPending && elements.dialog.open && !hasSelectionWithin(elements.detail)) renderDetail();
});
refresh();
