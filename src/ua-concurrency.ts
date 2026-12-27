/*
 * Bounded-concurrency helper for the discovery paths.
 *
 * Machine / component discovery is a long series of independent browse and read round trips.
 * Running them one after another makes startup time proportional to the number of machines
 * times the remote round-trip time. The pool runs at most `limit` tasks at a time and
 * resolves results in INPUT order, so callers can fill their model maps in a deterministic
 * order (the order of output.json must not depend on which machine answered first).
 *
 * `fn` is expected to handle its own errors (discoverSingleMachine catches per machine and
 * returns null). If `fn` rejects, the pool rejects with the first error - in-flight tasks
 * are still awaited by Promise.all, but their results are discarded.
 */
export async function mapWithConcurrency<T, R>(
    items: readonly T[],
    limit: number,
    fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    const results: R[] = new Array(items.length)
    const workerCount = Math.max(1, Math.min(limit, items.length))
    let nextIndex = 0
    const worker = async (): Promise<void> => {
        while (nextIndex < items.length) {
            const index = nextIndex
            nextIndex += 1
            results[index] = await fn(items[index], index)
        }
    }
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
    return results
}