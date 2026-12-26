import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { beijingDayBoundsMs, beijingDayString } from './group-report-stats.js';
const GROUP_ID_PATTERN = /^[1-9]\d{0,19}$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const DEFAULT_MAX_AGE_DAYS = 30;
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1_024 * 1_024;
const DEFAULT_CLEANUP_INTERVAL_MS = 6 * 3_600_000;
function isSafeKey(groupId, day) {
    return GROUP_ID_PATTERN.test(groupId) && DAY_PATTERN.test(day);
}
function writeFileAtomic(targetPath, content) {
    const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
    try {
        writeFileSync(tempPath, content, { mode: 0o600 });
        renameSync(tempPath, targetPath);
    }
    catch (error) {
        try {
            unlinkSync(tempPath);
        }
        catch { /* ignore cleanup failure */ }
        throw error;
    }
}
function safeUnlink(filePath) {
    try {
        if (existsSync(filePath))
            unlinkSync(filePath);
    }
    catch { /* ignore */ }
}
function isValidStoredRecord(value, groupId, day) {
    if (value === null || typeof value !== 'object' || Array.isArray(value))
        return false;
    const rec = value;
    if (rec.schemaVersion !== 2 || rec.groupId !== groupId || rec.day !== day)
        return false;
    if (typeof rec.text !== 'string' || typeof rec.hasImage !== 'boolean')
        return false;
    if (rec.stats === null || typeof rec.stats !== 'object' || Array.isArray(rec.stats))
        return false;
    const stats = rec.stats;
    if (stats.day !== day || typeof stats.totalMessages !== 'number' || !Number.isFinite(stats.totalMessages)) {
        return false;
    }
    if (rec.analysis !== null && (typeof rec.analysis !== 'object' || Array.isArray(rec.analysis))) {
        return false;
    }
    return true;
}
export function createGroupReportCache(cacheDir, options = {}) {
    const rootDir = path.resolve(cacheDir);
    const maxAgeDays = Math.max(1, Math.trunc(options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS));
    const maxTotalBytes = Math.max(1_024, Math.trunc(options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES));
    const cleanupIntervalMs = Math.max(0, Math.trunc(options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS));
    let lastPruneMs = 0;
    const resolvePaths = (groupId, day) => {
        if (!isSafeKey(groupId, day))
            return null;
        const dir = path.join(rootDir, groupId);
        const jsonPath = path.join(dir, `${day}.json`);
        const pngPath = path.join(dir, `${day}.png`);
        if (!jsonPath.startsWith(rootDir + path.sep) || !pngPath.startsWith(rootDir + path.sep)) {
            return null;
        }
        return { dir, jsonPath, pngPath };
    };
    const prune = (nowMs) => {
        try {
            if (!existsSync(rootDir))
                return;
            const todayBounds = beijingDayBoundsMs(beijingDayString(nowMs));
            const cutoffStartMs = todayBounds.startMs - maxAgeDays * DAY_MS;
            const entries = [];
            let totalBytes = 0;
            for (const groupEntry of readdirSync(rootDir, { withFileTypes: true })) {
                if (!groupEntry.isDirectory() || !GROUP_ID_PATTERN.test(groupEntry.name))
                    continue;
                const groupDir = path.join(rootDir, groupEntry.name);
                const files = readdirSync(groupDir);
                const jsonDays = new Set();
                for (const file of files) {
                    if (file.endsWith('.tmp')) {
                        safeUnlink(path.join(groupDir, file));
                        continue;
                    }
                    const jsonMatch = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(file);
                    if (jsonMatch !== null) {
                        jsonDays.add(jsonMatch[1]);
                    }
                }
                // Remove orphaned .png files with no metadata JSON
                for (const file of files) {
                    const pngMatch = /^(\d{4}-\d{2}-\d{2})\.png$/.exec(file);
                    if (pngMatch !== null && !jsonDays.has(pngMatch[1])) {
                        safeUnlink(path.join(groupDir, file));
                    }
                }
                for (const day of jsonDays) {
                    const jsonPath = path.join(groupDir, `${day}.json`);
                    const pngPath = path.join(groupDir, `${day}.png`);
                    let expired = false;
                    try {
                        expired = beijingDayBoundsMs(day).startMs < cutoffStartMs;
                    }
                    catch {
                        expired = true;
                    }
                    if (expired) {
                        safeUnlink(jsonPath);
                        safeUnlink(pngPath);
                        continue;
                    }
                    try {
                        const jsonStat = statSync(jsonPath);
                        let bytes = jsonStat.size;
                        let mtimeMs = jsonStat.mtimeMs;
                        if (existsSync(pngPath)) {
                            const pngStat = statSync(pngPath);
                            bytes += pngStat.size;
                            if (pngStat.mtimeMs > mtimeMs)
                                mtimeMs = pngStat.mtimeMs;
                        }
                        totalBytes += bytes;
                        entries.push({ jsonPath, pngPath, totalBytes: bytes, mtimeMs });
                    }
                    catch {
                        safeUnlink(jsonPath);
                        safeUnlink(pngPath);
                    }
                }
                try {
                    if (readdirSync(groupDir).length === 0)
                        rmSync(groupDir, { recursive: true, force: true });
                }
                catch { /* ignore */ }
            }
            if (totalBytes > maxTotalBytes) {
                entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
                for (const entry of entries) {
                    if (totalBytes <= maxTotalBytes)
                        break;
                    safeUnlink(entry.jsonPath);
                    safeUnlink(entry.pngPath);
                    totalBytes -= entry.totalBytes;
                    const parent = path.dirname(entry.jsonPath);
                    try {
                        if (readdirSync(parent).length === 0)
                            rmSync(parent, { recursive: true, force: true });
                    }
                    catch { /* ignore */ }
                }
            }
            lastPruneMs = nowMs;
        }
        catch {
            // Cache cleanup must never break report generation or delivery.
        }
    };
    return Object.freeze({
        read(groupId, day) {
            const paths = resolvePaths(groupId, day);
            if (paths === null)
                return null;
            try {
                if (!existsSync(paths.jsonPath))
                    return null;
                const parsed = JSON.parse(readFileSync(paths.jsonPath, 'utf8'));
                if (!isValidStoredRecord(parsed, groupId, day))
                    return null;
                let image = null;
                if (parsed.hasImage && existsSync(paths.pngPath)) {
                    try {
                        const buf = readFileSync(paths.pngPath);
                        if (buf.byteLength > 0)
                            image = buf;
                    }
                    catch {
                        image = null;
                    }
                }
                return Object.freeze({
                    stats: parsed.stats,
                    analysis: parsed.analysis,
                    html: '',
                    text: parsed.text,
                    image
                });
            }
            catch {
                return null;
            }
        },
        write(groupId, day, groupName, report, nowMs) {
            const paths = resolvePaths(groupId, day);
            if (paths === null)
                return;
            try {
                mkdirSync(paths.dir, { recursive: true });
                const hasImage = report.image !== null && report.image.byteLength > 0;
                if (hasImage) {
                    writeFileAtomic(paths.pngPath, report.image);
                }
                else {
                    safeUnlink(paths.pngPath);
                }
                const stored = {
                    schemaVersion: 2,
                    groupId,
                    groupName,
                    day,
                    createdAtMs: nowMs,
                    stats: report.stats,
                    analysis: report.analysis,
                    text: report.text,
                    hasImage
                };
                writeFileAtomic(paths.jsonPath, JSON.stringify(stored));
                if (lastPruneMs === 0 || nowMs - lastPruneMs >= cleanupIntervalMs) {
                    prune(nowMs);
                }
            }
            catch {
                // Disk cache write failures must never break report delivery.
            }
        },
        prune
    });
}
