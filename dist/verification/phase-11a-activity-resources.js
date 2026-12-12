import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { ACTIVITY_LIMITS, ActivityStore } from '../runtime/activities/ActivityStore.js';
import { ActivityWorker } from '../runtime/activities/ActivityWorker.js';
/**
 * Paired resource gate for the P11A activity scheduler in its enabled state.
 *
 * The gate decides red or green on three quantities that reproduce, with
 * immediate post-workload RSS kept as a diagnostic:
 *
 * 1. settled paired live heap — the JS data still reachable after the workload
 *    has been idle for `settleSeconds`, differenced across two fresh processes;
 * 2. native memory — `external` + `arrayBuffers` plus whatever page cache the
 *    enabled set declares, which is the known blind spot of quantity 1;
 * 3. peak RSS at production cadence — the high-water mark over a workload
 *    ticked at `pacedTickMs`, to catch bursts missed by a settled reading. It is slow enough to live in its own stage; see `mainPaced`.
 *
 * RSS at this harness's own snapshot point is a diagnostic. BETE-84 measured
 * why: a probe that runs no scheduler code at all and only decodes the same
 * wire 120 times reads 13.39 MiB, the same workload ticked at the production
 * 5000 ms instead of back-to-back reads +2.05 MiB peak instead of +14.56 MiB,
 * the same sample's live heap is 0.45 MiB either way, and the paired delta goes
 * negative often enough that an upper bound on it has no resolving power. What
 * the reading tracks is V8's heap-growth heuristic reacting to allocation rate,
 * whether the idle collector happened to run, and `heap_size_limit` — which
 * differs between this machine and the deployment host. An RSS bound belongs on
 * a whole-process host gate, not on a per-path component probe.
 *
 * Four scenarios x five repetitions x two arms = 20 pairs in 40 fresh
 * processes. The baseline arm imports the same modules and stops there; the
 * candidate arm builds the store and worker and ticks them. Each candidate
 * also runs the workload twice: the first pass carries V8's compile and
 * inline-cache cost for the dispatch path, the second measures what the
 * enabled scheduler actually retains once warm. Reporting only the cold pass
 * charges one-time warmup to steady-state retention. Both arms then idle for
 * the same `settleSeconds`, so the settled difference does not contain the
 * waiting itself.
 *
 * Fake Redis, fake dispatch lease, no host, no provider and no QQ. This is a
 * component measurement of one path, not whole-process resource use.
 *
 * A fifth measurement runs on its own: five more fresh processes drive one
 * worker over a store whose bytes are reset to the same record before every
 * tick, so dispatch count is the only variable and the live-heap difference
 * between two dispatch counts is per-dispatch retention. The cross-scenario
 * regression this replaces mixed in each scenario's own prune and mutation
 * work, which is why it still read about 9 KB per dispatch after the retention
 * it was supposed to detect had been removed.
 */
const scenarios = ['future_only', 'active', 'saturated', 'terminal_churn'];
const arms = ['baseline', 'candidate'];
export const PHASE_11A_RESOURCE_LIMITS = Object.freeze({
    pairs: 20,
    repetitions: 5,
    ticks: 30,
    records: ACTIVITY_LIMITS.records,
    wireBytes: ACTIVITY_LIMITS.bytes,
    /**
     * Criterion 1. Live JS data the enabled set still holds once the workload has
     * been idle `settleSeconds`, differenced across the two arms.
     *
     * 4 MiB is four times tighter than the 16 MiB RSS figure it replaces, and it
     * was derived from the host rather than carried over: 4 MiB is 1.1% of the
     * bot's 351.5 MiB resident set and 0.42% of the host's 946.4 MiB
     * `MemAvailable`. The enabled P11A set measures 0.26 MiB against it. This is
     * also the only quantity that accumulates monotonically, which is how
     * BETE-71 caught 10385 B of per-dispatch retention that every RSS reading
     * missed.
     *
     * Reported in both forms, both gating at the same bound: `paired` is the
     * criterion, `retained` is the same quantity measured inside the candidate
     * process. BETE-84 reproduced both to within 1 KiB over 20 samples x 4
     * scenarios x 2 Node, so either one moving means the heap really grew.
     */
    settledHeapBytes: 4 * 1_024 * 1_024,
    /**
     * Criterion 2, and it has to ship with criterion 1 rather than after it:
     * native allocations are not in the JS heap, so a path whose cost is a
     * SQLite page cache or a pool of `Buffer`s would pass criterion 1 for free.
     * P11D declares exactly that shape (a 2 MiB page cache), and it alone would
     * take half of this budget.
     */
    nativeMemoryBytes: 4 * 1_024 * 1_024,
    /**
     * Page cache and other native arenas an enabled direction declares but which
     * `process.memoryUsage()` cannot see from inside — a SQLite connection's
     * cache lives in the driver's own allocator. P11A opens no such connection,
     * so its declared amount is zero and the measured `external` + `arrayBuffers`
     * difference is the whole of criterion 2 here. A direction that declares one
     * has to add it, not reason around it.
     */
    declaredPageCacheBytes: 0,
    /**
     * Criterion 3. The high-water RSS over a workload ticked at the cadence the
     * production scheduler actually runs at. Measured in `mainPaced`, because
     * 30 ticks x 5000 ms is 150 s per sample.
     *
     * This is the one place RSS does gate, and for a reason the other readings
     * lack: a peak is sampled continuously during the workload, so it does not
     * depend on whether the idle collector ran. The original low-swap incident motivates
     * retaining this separate burst guard. Sampled RSS is not a bound on the host.
     */
    pacedPeakRssBytes: 8 * 1_024 * 1_024,
    /** Production `setInterval` period for the activity worker. */
    pacedTickMs: 5_000,
    pacedPairs: 20,
    pacedRepetitions: 5,
    /**
     * How long both arms idle before the settled snapshot. V8's idle memory
     * reclaimer needs seconds of real idle time, so this is a loop of yielding
     * and collecting rather than three back-to-back `gc()` calls.
     */
    settleSeconds: 10,
    /**
     * Live-heap growth charged to each dispatch. RSS is the wrong instrument for
     * this: the operating system reclaims the pages, so an RSS-only gate cannot
     * see a path that keeps a little JS heap per dispatch forever. A bounded
     * dispatch reads a record, renders one notification and commits state, so its
     * steady-state retention is nothing; 1 KiB leaves room for bookkeeping.
     *
     * Measured against the dedicated retention run, not the cross-scenario
     * regression: the composite-signal retention this threshold was written for
     * read 2567 B (Node 24) / 2253 B (Node 22) per dispatch before the fix and
     * 338 B / 64 B after, and its total stops growing with the batch size.
     */
    heapPerDispatchBytes: 1_024,
    retentionRepetitions: 5,
    retentionWarmupDispatches: 50,
    retentionBatchDispatches: 500,
    tickMs: 50,
    /**
     * The superseded 16/24 MiB pair, kept only to scale the RSS diagnostics so a
     * reader can still compare them with the Phase 8/9/10/11 records that were
     * judged against it. Nothing reads these two to decide `passed`.
     */
    diagnosticRetainedRssBytes: 16 * 1_024 * 1_024,
    diagnosticPeakRssBytes: 24 * 1_024 * 1_024
});
const percentile = (values, p) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
};
/** libuv reports `maxRSS` in KiB on every supported platform, including darwin. */
const processPeakBytes = () => process.resourceUsage().maxRSS * 1_024;
/** Least-squares slope, used to charge live-heap growth to the dispatch count. */
function slope(xs, ys) {
    const meanX = xs.reduce((total, x) => total + x, 0) / xs.length;
    const meanY = ys.reduce((total, y) => total + y, 0) / ys.length;
    const covariance = xs.reduce((total, x, index) => total + (x - meanX) * (ys[index] - meanY), 0);
    const variance = xs.reduce((total, x) => total + (x - meanX) ** 2, 0);
    return variance === 0 ? 0 : covariance / variance;
}
/** Same shape and wire budget as the 2026-10-12 P11A fixture, so the numbers stay comparable. */
function fixture(scenario, time) {
    const records = Array.from({ length: PHASE_11A_RESOURCE_LIMITS.records }, (_, i) => ({
        schemaVersion: 1, id: i.toString(16).padStart(16, '0'),
        kind: (i < 32 ? 'poll' : 'reminder'),
        botId: '10000', groupId: String(90_000 + Math.floor(i / 8)), ownerId: '7',
        requestKey: createHash('sha256').update(String(i)).digest('hex'),
        createdAt: time, updatedAt: time, dueAt: time + 1_000_000,
        state: 'pending', token: '', leaseUntil: 0, content: '界'.repeat(5),
        timeZone: 'Asia/Shanghai', intervalMs: 0, remaining: 1,
        options: i < 32 ? ['甲', '乙'] : [], multiple: false, votes: {}
    }));
    if (scenario === 'active')
        for (const r of records.slice(0, 8))
            r.dueAt = time - 1_000;
    if (scenario === 'saturated')
        for (const r of records)
            r.dueAt = time - 1_000;
    if (scenario === 'terminal_churn') {
        // Half the table is already terminal and past retention, so every tick also prunes.
        records.forEach((r, i) => {
            if (i < 8)
                r.dueAt = time - 1_000;
            else if (i % 2 === 0) {
                r.state = i % 4 === 0 ? 'completed' : 'cancelled';
                r.remaining = 0;
                r.updatedAt = time - ACTIVITY_LIMITS.retentionMs - 1_000;
            }
        });
    }
    let raw = '';
    for (let voters = 100; voters >= 0; voters--) {
        const votes = Object.fromEntries(Array.from({ length: voters }, (_, voter) => [createHash('sha256').update(String(voter)).digest('hex'), [1]]));
        for (const r of records.slice(0, 32))
            r.votes = votes;
        raw = JSON.stringify({ schemaVersion: 1, records });
        if (Buffer.byteLength(raw) <= PHASE_11A_RESOURCE_LIMITS.wireBytes)
            break;
    }
    return raw;
}
function snapshot() {
    const usage = process.memoryUsage();
    return { rss: usage.rss, heap: usage.heapUsed, external: usage.external,
        arrayBuffers: usage.arrayBuffers, peak: processPeakBytes() };
}
/** `external` and `arrayBuffers` together: everything criterion 2 can see from inside the process. */
const nativeBytes = (reading) => reading.external + reading.arrayBuffers;
/**
 * A WeakRef keeps its target alive until the turn that created it ends, so a
 * `gc()` called in the same turn as the last dispatch reports composite signals
 * and timers as retained whether or not anything still holds them. Yield first,
 * then collect.
 */
async function settle(gc) {
    for (let round = 0; round < 3; round++) {
        await new Promise(resolve => setTimeout(resolve, 10));
        gc?.();
    }
}
/**
 * Idle long enough for V8 to hand capacity back. One collection is not enough:
 * the idle memory reclaimer only runs after seconds of real idle time, so this
 * yields the event loop repeatedly instead of calling `gc()` three times in a
 * row. Both arms spend the same wall clock here.
 */
async function quiesce(seconds, gc) {
    const deadline = performance.now() + seconds * 1_000;
    while (performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 250));
        gc?.();
    }
}
/** One record, always pending, always due: the smallest shape that dispatches on every tick. */
function retentionFixture(time) {
    return JSON.stringify({
        schemaVersion: 1,
        records: [{
                schemaVersion: 1, id: 'a'.repeat(16), kind: 'reminder', botId: '10000', groupId: '90001', ownerId: '7',
                requestKey: createHash('sha256').update('retention').digest('hex'),
                createdAt: time - 10_000, updatedAt: time - 10_000, dueAt: time - 1_000,
                state: 'pending', token: '', leaseUntil: 0, content: '提醒内容', timeZone: 'Asia/Shanghai',
                intervalMs: 0, remaining: 1, options: [], multiple: false, votes: {}
            }]
    });
}
/**
 * Per-dispatch live-heap retention, isolated from everything else a tick does.
 *
 * The store's bytes are reset to the same record before every tick, so the
 * table neither grows nor prunes and dispatch count is the only thing that
 * changes between the two readings. Warm-up absorbs V8's compile and
 * inline-cache cost. Anything the difference still shows is held by the
 * dispatch path itself.
 */
async function retentionSample(sampleId) {
    const gc = globalThis.gc;
    const limits = PHASE_11A_RESOURCE_LIMITS;
    const time = 1_700_000_000_000;
    const base = retentionFixture(time);
    let raw = base;
    const store = new ActivityStore({
        get: async () => raw,
        eval: async (_script, input) => {
            if (input.arguments[0] !== raw)
                return 0;
            raw = input.arguments[1];
            return 1;
        }
    });
    let dispatches = 0;
    const worker = new ActivityWorker({
        store,
        now: () => time,
        acquire: async () => ({
            authorize: async () => 'allowed',
            deliver: async () => { dispatches++; return 'sent'; },
            release: async () => undefined
        })
    });
    const drive = async (count) => {
        for (let index = 0; index < count; index++) {
            raw = base;
            await worker.tick();
        }
    };
    await drive(limits.retentionWarmupDispatches);
    await settle(gc);
    const warmDispatches = dispatches;
    const heapBefore = process.memoryUsage().heapUsed;
    await drive(limits.retentionBatchDispatches);
    await settle(gc);
    const heapAfter = process.memoryUsage().heapUsed;
    const batchDispatches = dispatches - warmDispatches;
    await worker.close();
    return { sampleId, node: process.version, platform: process.platform, architecture: process.arch,
        gcAvailable: typeof gc === 'function', records: 1,
        warmupDispatches: warmDispatches, batchDispatches, heapBefore, heapAfter,
        bytesPerDispatch: Math.round((heapAfter - heapBefore) / batchDispatches) };
}
/**
 * One full enabled-state workload: fake Redis CAS, fake lease, bounded ticks.
 * The snapshot is taken while the store and worker are still reachable, so the
 * reading is the footprint of a live scheduler rather than of a released one.
 *
 * `gapMs` is the pause between ticks. Zero runs them back to back, which is
 * what the diagnostic arm does; `pacedTickMs` reproduces the cadence the
 * production `setInterval` runs at, where the same 30 dispatches are spread
 * over 150 s instead of 40 ms. `peakRss` is sampled around every tick, so it
 * is the only reading here that does not depend on collector timing.
 */
async function pass(initial, gc, gapMs = 0) {
    let raw = initial;
    const store = new ActivityStore({
        get: async () => raw,
        eval: async (_script, input) => {
            if (input.arguments[0] !== raw)
                return 0;
            raw = input.arguments[1];
            return 1;
        }
    });
    let dispatches = 0;
    const worker = new ActivityWorker({
        store,
        acquire: async () => ({
            authorize: async () => 'allowed',
            deliver: async () => { dispatches++; return 'sent'; },
            release: async () => undefined
        })
    });
    const start = performance.now();
    let peakRss = process.memoryUsage().rss;
    for (let tick = 0; tick < PHASE_11A_RESOURCE_LIMITS.ticks; tick++) {
        await worker.tick();
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
        if (gapMs > 0) {
            await new Promise(resolve => setTimeout(resolve, gapMs));
            peakRss = Math.max(peakRss, process.memoryUsage().rss);
        }
    }
    const elapsed = performance.now() - start - PHASE_11A_RESOURCE_LIMITS.ticks * gapMs;
    const tickMs = elapsed / PHASE_11A_RESOURCE_LIMITS.ticks;
    const data = await store.read();
    gc?.();
    const usage = process.memoryUsage();
    const result = { dispatches, tickMs, records: data.records.length,
        rss: usage.rss, heap: usage.heapUsed, peak: processPeakBytes(), peakRss };
    await worker.close();
    return result;
}
async function sample(scenario, arm, sampleId, fixturePath, paced = false) {
    const gc = globalThis.gc;
    const gcAvailable = typeof gc === 'function';
    const limits = PHASE_11A_RESOURCE_LIMITS;
    // The driver builds the fixture and both arms only read it. Building it here
    // would raise this process's RSS high-water before the snapshot and report
    // apparatus cost as scheduler cost.
    const raw = readFileSync(fixturePath, 'utf8');
    gc?.();
    const imported = snapshot();
    // The paced arm runs the workload once: 30 ticks x 5000 ms is already 150 s,
    // and the quantity it is there for is a high-water mark, not a warm/cold
    // comparison.
    const gapMs = paced ? limits.pacedTickMs : 0;
    const passes = paced ? 1 : 3;
    const common = { sampleId, scenario, arm, node: process.version, platform: process.platform,
        architecture: process.arch, gcAvailable, paced, gapMs, passes,
        settleSeconds: limits.settleSeconds, bytes: Buffer.byteLength(raw),
        importedRss: imported.rss, importedHeap: imported.heap,
        importedExternal: imported.external, importedArrayBuffers: imported.arrayBuffers,
        importedNative: nativeBytes(imported), importedPeak: imported.peak };
    const settledStart = performance.now();
    const afterIdle = async () => {
        const idleStart = performance.now();
        await quiesce(limits.settleSeconds, gc);
        const end = performance.now();
        const settled = snapshot();
        return {
            settledRss: settled.rss, settledHeap: settled.heap, settledNative: nativeBytes(settled),
            settledExternal: settled.external, settledArrayBuffers: settled.arrayBuffers,
            workMs: idleStart - settledStart, idleMs: end - idleStart, settledWallMs: end - settledStart,
            // Hash only after the measurement. Both children must have loaded identical bytes.
            fixtureSha256: createHash('sha256').update(raw).digest('hex')
        };
    };
    if (arm === 'baseline') {
        // The not-enabled arm holds the same fixture and module graph and nothing
        // else. It still burns the candidate's wall clock, or the paired settled
        // difference would contain the waiting rather than the scheduler. Its
        // high-water mark is its post-import reading: it runs no workload, so
        // there is no later moment for a peak to occur at.
        if (gapMs > 0)
            await quiesce(passes * limits.ticks * gapMs / 1_000, gc);
        gc?.();
        const immediate = snapshot();
        return { ...common, rss: immediate.rss, peak: immediate.peak, peakRss: imported.rss,
            records: limits.records, dispatches: 0, tickMs: 0,
            coldRetainedDelta: 0, coldPeakDelta: 0, coldHeapDelta: 0,
            warmRetainedDelta: 0, warmPeakDelta: 0, warmHeapDelta: 0,
            steadyRetainedDelta: 0, steadyPeakDelta: 0, steadyHeapDelta: 0,
            ...await afterIdle() };
    }
    if (paced) {
        const only = await pass(raw, gc, gapMs);
        gc?.();
        const immediate = snapshot();
        return { ...common, rss: immediate.rss, peak: immediate.peak, peakRss: only.peakRss,
            records: only.records, dispatches: only.dispatches, tickMs: only.tickMs,
            coldRetainedDelta: Math.max(0, only.rss - imported.rss),
            coldPeakDelta: Math.max(0, only.peak - imported.peak),
            coldHeapDelta: Math.max(0, only.heap - imported.heap),
            warmRetainedDelta: 0, warmPeakDelta: 0, warmHeapDelta: 0,
            steadyRetainedDelta: 0, steadyPeakDelta: 0, steadyHeapDelta: 0,
            ...await afterIdle() };
    }
    // Three identical workloads, all measured against the same not-enabled baseline.
    // The first carries V8's compile and inline-cache cost for the dispatch path;
    // warm minus cold and steady minus warm show what a repeat workload adds.
    const cold = await pass(raw, gc);
    const warm = await pass(raw, gc);
    const steady = await pass(raw, gc);
    return { ...common, rss: cold.rss, peak: cold.peak,
        peakRss: Math.max(cold.peakRss, warm.peakRss, steady.peakRss),
        records: cold.records, dispatches: cold.dispatches,
        warmRecords: warm.records, warmDispatches: warm.dispatches,
        steadyRecords: steady.records, steadyDispatches: steady.dispatches,
        tickMs: Math.max(cold.tickMs, warm.tickMs, steady.tickMs),
        coldRetainedDelta: Math.max(0, cold.rss - imported.rss),
        coldPeakDelta: Math.max(0, cold.peak - imported.peak),
        coldHeapDelta: Math.max(0, cold.heap - imported.heap),
        warmRetainedDelta: Math.max(0, warm.rss - imported.rss),
        warmPeakDelta: Math.max(0, warm.peak - imported.peak),
        warmHeapDelta: Math.max(0, warm.heap - imported.heap),
        steadyRetainedDelta: Math.max(0, steady.rss - imported.rss),
        steadyPeakDelta: Math.max(0, steady.peak - imported.peak),
        steadyHeapDelta: Math.max(0, steady.heap - imported.heap),
        ...await afterIdle() };
}
const metrics = ['settledHeapPairedDelta', 'settledHeapRetainedDelta', 'nativePairedDelta',
    'nativeRetainedDelta', 'peakRssPairedDelta', 'pairRetainedDelta', 'pairPeakDelta',
    'coldRetainedDelta', 'coldPeakDelta', 'coldHeapDelta', 'warmRetainedDelta', 'warmPeakDelta',
    'warmHeapDelta', 'steadyRetainedDelta', 'steadyPeakDelta', 'steadyHeapDelta',
    'settledRetainedDelta', 'settledPairedDelta', 'tickMs'];
function expectedDispatches(scenario, dispatches) {
    if (scenario === 'future_only')
        return dispatches === 0;
    // One dispatch per tick at most, so a fully due table is bounded by the tick count.
    if (scenario === 'saturated')
        return dispatches === PHASE_11A_RESOURCE_LIMITS.ticks;
    return dispatches === 8;
}
/** The churn fixture plants 60 terminal records past the retention window, and every tick prunes them. */
function expectedRecords(scenario) {
    return scenario === 'terminal_churn' ? 68 : PHASE_11A_RESOURCE_LIMITS.records;
}
/** Every differenced quantity for one pair, gating and diagnostic alike. */
function row(scenario, repetition, baseline, candidate) {
    const declared = PHASE_11A_RESOURCE_LIMITS.declaredPageCacheBytes;
    return { scenario, repetition, node: String(candidate.node),
        fixtureSha256: String(candidate.fixtureSha256), baselineFixtureSha256: String(baseline.fixtureSha256),
        bytes: Number(candidate.bytes), baselineBytes: Number(baseline.bytes), records: Number(candidate.records),
        ...(candidate.paced === true ? {} : {
            warmRecords: Number(candidate.warmRecords), warmDispatches: Number(candidate.warmDispatches),
            steadyRecords: Number(candidate.steadyRecords), steadyDispatches: Number(candidate.steadyDispatches)
        }),
        workMs: Number(candidate.workMs), idleMs: Number(candidate.idleMs),
        baselineWorkMs: Number(baseline.workMs), baselineIdleMs: Number(baseline.idleMs),
        baselineDispatches: Number(baseline.dispatches),
        dispatches: Number(candidate.dispatches), tickMs: Number(candidate.tickMs),
        settledWallMs: Number(candidate.settledWallMs),
        baselineSettledWallMs: Number(baseline.settledWallMs),
        // Criterion 1: live JS data after both arms idled the same wall clock.
        settledHeapPairedDelta: Number(candidate.settledHeap) - Number(baseline.settledHeap),
        settledHeapRetainedDelta: Number(candidate.settledHeap) - Number(candidate.importedHeap),
        // Criterion 2: native arenas the JS heap cannot see, plus what the enabled set declares.
        nativePairedDelta: Number(candidate.settledNative) - Number(baseline.settledNative) + declared,
        nativeRetainedDelta: Number(candidate.settledNative) - Number(candidate.importedNative) + declared,
        declaredPageCacheBytes: declared,
        settledExternal: Number(candidate.settledExternal),
        settledArrayBuffers: Number(candidate.settledArrayBuffers),
        // Criterion 3: high-water RSS over the workload. Only gating in the paced stage.
        peakRssPairedDelta: Number(candidate.peakRss) - Number(baseline.peakRss),
        peakRssRetainedDelta: Number(candidate.peakRss) - Number(candidate.importedRss),
        // Diagnostics from here down.
        baselineRss: Number(baseline.rss), candidateRss: Number(candidate.rss),
        pairRetainedDelta: Number(candidate.rss) - Number(baseline.rss),
        pairPeakDelta: Number(candidate.peak) - Number(baseline.peak),
        settledRetainedDelta: Number(candidate.settledRss) - Number(candidate.importedRss),
        settledPairedDelta: Number(candidate.settledRss) - Number(baseline.settledRss),
        coldRetainedDelta: Number(candidate.coldRetainedDelta),
        coldPeakDelta: Number(candidate.coldPeakDelta),
        coldHeapDelta: Number(candidate.coldHeapDelta),
        warmRetainedDelta: Number(candidate.warmRetainedDelta),
        warmPeakDelta: Number(candidate.warmPeakDelta),
        warmHeapDelta: Number(candidate.warmHeapDelta),
        steadyRetainedDelta: Number(candidate.steadyRetainedDelta),
        steadyPeakDelta: Number(candidate.steadyPeakDelta),
        steadyHeapDelta: Number(candidate.steadyHeapDelta) };
}
/**
 * Drive every scenario x repetition pair in fresh processes and return the
 * differenced rows. The fixture is written once per pair and both arms read
 * it from disk, so neither arm pays for building it.
 */
function collect(self, paced, timeoutMs) {
    const limits = PHASE_11A_RESOURCE_LIMITS;
    const directory = mkdtempSync(join(tmpdir(), `phase-11a-resources-${randomBytes(6).toString('hex')}-`));
    const repetitions = paced ? limits.pacedRepetitions : limits.repetitions;
    const flag = paced ? '--paced-sample' : '--sample';
    const run = (scenario, arm, repetition, fixturePath) => JSON.parse(execFileSync(process.execPath, ['--expose-gc', self, flag, scenario, arm, `${scenario}-${arm}-${repetition}`, fixturePath], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 65_536 }));
    const pairs = [];
    const rows = [];
    try {
        for (const scenario of scenarios) {
            const fixturePath = join(directory, `${scenario}.json`);
            for (let repetition = 1; repetition <= repetitions; repetition++) {
                // Rebuilt for every pair, not once per scenario. The fixture's due times
                // are absolute, and `future_only` is due 1000 s out; the paced stage
                // spends about 320 s on a single pair, so a fixture reused across five
                // repetitions goes due partway through and the last repetitions dispatch
                // on every tick instead of not at all. Both arms of one pair still read
                // the same bytes, which is what the pairing needs.
                writeFileSync(fixturePath, fixture(scenario, Date.now()), { mode: 0o600 });
                const baseline = run(scenario, 'baseline', repetition, fixturePath);
                const candidate = run(scenario, 'candidate', repetition, fixturePath);
                pairs.push({ baseline, candidate });
                rows.push(row(scenario, repetition, baseline, candidate));
            }
        }
    }
    finally {
        rmSync(directory, { recursive: true, force: true });
    }
    return { pairs, rows };
}
// Track only the measurement and the component it actually loads. An unrelated
// untracked log or a local operator guide must not invalidate a clean build.
const measuredFiles = [
    'package.json', 'scripts/measure-phase-11a-resources.mjs', 'scripts/measure-phase-11a-paced-resources.mjs',
    ...['verification/phase-11a-activity-resources', 'runtime/activities/ActivityStore',
        'runtime/activities/ActivityWorker', 'runtime/activities/GroupActivityService', 'tools/local-date-time']
        .flatMap(name => [`src/${name}.ts`, `dist/${name}.js`])
];
function revision() {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 5_000 }).trim();
    const commit = git('rev-parse', '--verify', 'HEAD');
    git('ls-files', '--error-unmatch', '--', ...measuredFiles);
    const hash = createHash('sha256');
    for (const file of measuredFiles)
        hash.update(file).update('\0').update(readFileSync(file)).update('\0');
    return { commit, sha256: hash.digest('hex'), clean: git('diff', '--name-only', commit, '--', ...measuredFiles) === '' };
}
function unchanged(before, after) {
    return before.clean && after.clean && before.commit === after.commit && before.sha256 === after.sha256;
}
function atLeast(value, threshold) {
    return typeof value === 'number' && Number.isFinite(value) && value >= threshold;
}
/** Validate each arm and each enabled workload independently of the memory thresholds. */
export function activitySampleChecks(rows, paced) {
    const limits = PHASE_11A_RESOURCE_LIMITS;
    const idle = limits.settleSeconds * 1_000;
    const work = limits.ticks * limits.pacedTickMs;
    return {
        sameFixture: rows.every(row => /^[a-f0-9]{64}$/.test(String(row.fixtureSha256)) &&
            row.fixtureSha256 === row.baselineFixtureSha256 && row.bytes === row.baselineBytes),
        settleObserved: rows.every(row => atLeast(row.idleMs, idle) && atLeast(row.baselineIdleMs, idle)),
        ...(paced ? { pacedWallClock: rows.every(row => atLeast(row.workMs, work) &&
                atLeast(row.baselineWorkMs, work)) } : {}),
        recordsAndWire: rows.every(row => {
            const records = expectedRecords(row.scenario);
            return atLeast(row.bytes, 1) && Number(row.bytes) <= limits.wireBytes &&
                row.records === records && (paced || (row.warmRecords === records && row.steadyRecords === records));
        }),
        dispatchCounts: rows.every(row => {
            const scenario = row.scenario;
            return scenarios.includes(scenario) && row.baselineDispatches === 0 &&
                expectedDispatches(scenario, Number(row.dispatches)) &&
                (paced || (expectedDispatches(scenario, Number(row.warmDispatches)) &&
                    expectedDispatches(scenario, Number(row.steadyDispatches))));
        })
    };
}
export async function main() {
    const self = fileURLToPath(import.meta.url);
    const limits = PHASE_11A_RESOURCE_LIMITS;
    const before = revision();
    const { pairs, rows } = collect(self, false, 120_000);
    const retention = [];
    for (let repetition = 1; repetition <= limits.retentionRepetitions; repetition++) {
        retention.push(JSON.parse(execFileSync(process.execPath, ['--expose-gc', self, '--retention', `retention-${repetition}`], { encoding: 'utf8', timeout: 120_000, maxBuffer: 65_536 })));
    }
    const values = (key) => rows.map(row => Number(row[key]));
    const range = (key) => ({
        min: Math.min(...values(key)), max: Math.max(...values(key)),
        p50: percentile(values(key), 0.5), p95: percentile(values(key), 0.95)
    });
    const retentionBytes = retention.map(row => Number(row.bytesPerDispatch));
    const heapPerDispatchBytes = Math.max(...retentionBytes);
    /**
     * Kept as a diagnostic only. Regressing one cold reading per scenario on that
     * scenario's dispatch count also absorbs how much each fixture prunes and
     * rewrites, so it read 10026 B per dispatch with the composite-signal
     * retention present and 9082 B with it removed. A number that barely moves
     * when the defect it is aimed at disappears cannot gate anything.
     */
    const crossScenarioHeapSlopeBytes = slope(values('dispatches'), values('coldHeapDelta'));
    const identifiers = new Set(pairs.flatMap(pair => [String(pair.baseline.sampleId), String(pair.candidate.sampleId)]));
    /**
     * One named entry per criterion, so a red gate says which criterion is red.
     * A single boolean made the per-dispatch retention defect and the RSS budget
     * overruns indistinguishable, and they have different causes and owners.
     *
     * Criteria 1 and 2 appear twice each, at the same bound: `Paired` is the
     * cross-process difference the criterion is written as, `Retained` is the
     * same quantity inside the candidate process. Both reproduced to within
     * 1 KiB across 20 samples x 4 scenarios x 2 Node, so either one moving means
     * the quantity really grew, and naming them separately says which.
     */
    const after = revision();
    const checks = {
        unchanged: unchanged(before, after),
        ...activitySampleChecks(rows, false),
        pairCount: rows.length === limits.pairs && identifiers.size === 2 * limits.pairs,
        gcAvailable: pairs.every(pair => pair.baseline.gcAvailable === true && pair.candidate.gcAvailable === true) &&
            retention.every(row => row.gcAvailable === true),
        retentionRuns: retention.length === limits.retentionRepetitions &&
            new Set(retention.map(row => String(row.sampleId))).size === limits.retentionRepetitions &&
            retention.every(row => Number(row.batchDispatches) === limits.retentionBatchDispatches &&
                Number(row.warmupDispatches) === limits.retentionWarmupDispatches),
        heapPerDispatch: heapPerDispatchBytes <= limits.heapPerDispatchBytes,
        tickLatency: rows.every(row => Number(row.tickMs) <= limits.tickMs),
        settledHeapPaired: rows.every(row => Number(row.settledHeapPairedDelta) <= limits.settledHeapBytes),
        settledHeapRetained: rows.every(row => Number(row.settledHeapRetainedDelta) <= limits.settledHeapBytes),
        nativeMemoryPaired: rows.every(row => Number(row.nativePairedDelta) <= limits.nativeMemoryBytes),
        nativeMemoryRetained: rows.every(row => Number(row.nativeRetainedDelta) <= limits.nativeMemoryBytes)
    };
    const failures = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
    const passed = failures.length === 0;
    const headroom = {
        settledHeapPairedBytes: limits.settledHeapBytes - Math.max(...values('settledHeapPairedDelta')),
        settledHeapRetainedBytes: limits.settledHeapBytes - Math.max(...values('settledHeapRetainedDelta')),
        nativePairedBytes: limits.nativeMemoryBytes - Math.max(...values('nativePairedDelta')),
        nativeRetainedBytes: limits.nativeMemoryBytes - Math.max(...values('nativeRetainedDelta')),
        heapPerDispatchBytes: limits.heapPerDispatchBytes - heapPerDispatchBytes
    };
    /** Shows the conclusion is not threshold shopping: the first number is the smallest limit every sample clears. */
    const sensitivity = {
        settledHeapPassAtOrAbove: Math.max(...values('settledHeapPairedDelta'), ...values('settledHeapRetainedDelta')),
        settledHeapAllFailBelow: Math.min(...values('settledHeapPairedDelta'), ...values('settledHeapRetainedDelta')),
        nativePassAtOrAbove: Math.max(...values('nativePairedDelta'), ...values('nativeRetainedDelta')),
        nativeAllFailBelow: Math.min(...values('nativePairedDelta'), ...values('nativeRetainedDelta')),
        heapPerDispatchPassAtOrAbove: heapPerDispatchBytes,
        heapPerDispatchAllFailBelow: Math.min(...retentionBytes)
    };
    /**
     * Reported, never gating. Each entry carries the superseded 16/24 MiB scale
     * so these readings stay comparable with the Phase 8/9/10/11 records that
     * were judged against it, and `overDiagnosticScale` says how many of the 20
     * samples would have been red under it.
     */
    const diagnostics = {
        note: 'rss_readings_are_diagnostic_only_see_PHASE_11A_RESOURCE_LIMITS',
        retainedScaleBytes: limits.diagnosticRetainedRssBytes,
        peakScaleBytes: limits.diagnosticPeakRssBytes,
        overDiagnosticScale: {
            coldRetainedRss: values('coldRetainedDelta').filter(v => v > limits.diagnosticRetainedRssBytes).length,
            coldPeakRss: values('coldPeakDelta').filter(v => v > limits.diagnosticPeakRssBytes).length,
            steadyRetainedRss: values('steadyRetainedDelta').filter(v => v > limits.diagnosticRetainedRssBytes).length,
            steadyPeakRss: values('steadyPeakDelta').filter(v => v > limits.diagnosticPeakRssBytes).length,
            pairedRetainedRss: values('pairRetainedDelta').filter(v => v > limits.diagnosticRetainedRssBytes).length,
            pairedPeakRss: values('pairPeakDelta').filter(v => v > limits.diagnosticPeakRssBytes).length
        },
        crossScenarioHeapSlopeBytes
    };
    process.stdout.write(JSON.stringify({ passed, failures, checks, pairs: rows.length,
        freshProcesses: 2 * rows.length + retention.length,
        stage: 'settled_heap_and_native_memory',
        method: 'four_scenarios_five_pairs_baseline_candidate_settled_after_10s_idle_plus_five_dispatch_retention_runs_fake_redis_no_host_provider_qq',
        pacedStage: 'criterion_3_paced_peak_rss_runs_separately_see_test_resources_phase11a_paced',
        commit: before.commit, before, after, node: process.version, platform: process.platform, architecture: process.arch,
        limits, headroom, sensitivity, diagnostics, heapPerDispatchBytes,
        heapPerDispatchRetention: { min: Math.min(...retentionBytes), max: heapPerDispatchBytes,
            p50: percentile(retentionBytes, 0.5), p95: percentile(retentionBytes, 0.95) },
        ...Object.fromEntries(metrics.map(key => [key, range(key)])), rows, retention }, null, 2) + '\n');
    if (!passed)
        process.exitCode = 1;
}
/**
 * Criterion 3 on its own stage: 20 pairs, 30 ticks each at the production
 * 5000 ms cadence, so one sample is 150 s of workload plus the shared 10 s
 * idle and the whole stage is around 110 minutes per Node. The diagnostic
 * stage cannot absorb that, and the quantity cannot be measured any faster —
 * compressing the cadence is exactly what makes the RSS reading meaningless.
 */
export async function mainPaced() {
    const self = fileURLToPath(import.meta.url);
    const limits = PHASE_11A_RESOURCE_LIMITS;
    const before = revision();
    const { pairs, rows } = collect(self, true, 900_000);
    const values = (key) => rows.map(row => Number(row[key]));
    const range = (key) => ({
        min: Math.min(...values(key)), max: Math.max(...values(key)),
        p50: percentile(values(key), 0.5), p95: percentile(values(key), 0.95)
    });
    const identifiers = new Set(pairs.flatMap(pair => [String(pair.baseline.sampleId), String(pair.candidate.sampleId)]));
    const after = revision();
    const checks = {
        unchanged: unchanged(before, after),
        ...activitySampleChecks(rows, true),
        pairCount: rows.length === limits.pacedPairs && identifiers.size === 2 * limits.pacedPairs,
        gcAvailable: pairs.every(pair => pair.baseline.gcAvailable === true && pair.candidate.gcAvailable === true),
        // Both arms have to have spent the production cadence, or the pairing is
        // between a paced candidate and an idle baseline of a different length.
        pacedCadence: pairs.every(pair => Number(pair.candidate.gapMs) === limits.pacedTickMs &&
            Number(pair.baseline.gapMs) === limits.pacedTickMs),
        pacedPeakRss: rows.every(row => Number(row.peakRssPairedDelta) <= limits.pacedPeakRssBytes)
    };
    const failures = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
    const passed = failures.length === 0;
    process.stdout.write(JSON.stringify({ passed, failures, checks, pairs: rows.length,
        freshProcesses: 2 * rows.length, stage: 'paced_peak_rss',
        method: 'four_scenarios_five_pairs_baseline_candidate_30_ticks_at_5000ms_peak_rss_sampled_every_tick_fake_redis_no_host_provider_qq',
        commit: before.commit, before, after, node: process.version, platform: process.platform, architecture: process.arch,
        limits, headroom: { pacedPeakRssBytes: limits.pacedPeakRssBytes - Math.max(...values('peakRssPairedDelta')) },
        sensitivity: { pacedPeakPassAtOrAbove: Math.max(...values('peakRssPairedDelta')),
            pacedPeakAllFailBelow: Math.min(...values('peakRssPairedDelta')),
            candidatePeakPassAtOrAbove: Math.max(...values('peakRssRetainedDelta')) },
        ...Object.fromEntries(metrics.map(key => [key, range(key)])), rows }, null, 2) + '\n');
    if (!passed)
        process.exitCode = 1;
}
if (process.argv[2] === '--sample' || process.argv[2] === '--paced-sample') {
    const scenario = process.argv[3];
    const arm = process.argv[4];
    if (!scenarios.includes(scenario) || !arms.includes(arm))
        throw new TypeError('resource scenario invalid');
    process.stdout.write(JSON.stringify(await sample(scenario, arm, process.argv[5], process.argv[6], process.argv[2] === '--paced-sample')) + '\n');
}
else if (process.argv[2] === '--retention') {
    process.stdout.write(JSON.stringify(await retentionSample(process.argv[3])) + '\n');
}
else if (process.argv[1] === fileURLToPath(import.meta.url)) {
    if (process.argv[2] === '--paced')
        await mainPaced();
    else
        await main();
}
