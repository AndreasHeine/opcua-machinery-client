const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mapWithConcurrency } = require("../dst/src/ua-concurrency");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("results keep input order regardless of completion order", async () => {
    const items = [50, 10, 40, 20, 30];
    const results = await mapWithConcurrency(items, 3, async (item) => {
        await delay(item);
        return item * 2;
    });
    assert.deepEqual(results, [100, 20, 80, 40, 60]);
});

test("never runs more than limit tasks at a time", async () => {
    let active = 0;
    let peak = 0;
    const items = Array.from({ length: 20 }, (_, index) => index);
    const results = await mapWithConcurrency(items, 4, async (item) => {
        active += 1;
        peak = Math.max(peak, active);
        await delay(5);
        active -= 1;
        return item;
    });
    assert.equal(peak, 4);
    assert.deepEqual(results, items);
});

test("empty input and a limit larger than the list are handled", async () => {
    assert.deepEqual(await mapWithConcurrency([], 4, async (item) => item), []);
    const results = await mapWithConcurrency(["a", "b"], 10, async (item) => item.toUpperCase());
    assert.deepEqual(results, ["A", "B"]);
});

test("each task receives its index", async () => {
    const seen = [];
    await mapWithConcurrency(["x", "y", "z"], 2, async (item, index) => {
        seen.push([item, index]);
        return item;
    });
    assert.deepEqual(seen.sort(), [["x", 0], ["y", 1], ["z", 2]]);
});

test("a rejecting task rejects the pool", async () => {
    await assert.rejects(
        () => mapWithConcurrency([1, 2, 3], 2, async (item) => {
            if (item === 2) throw new Error("boom");
            return item;
        }),
        /boom/,
    );
});