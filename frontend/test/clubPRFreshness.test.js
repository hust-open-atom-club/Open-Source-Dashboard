import test from 'node:test';
import assert from 'node:assert/strict';
import { expirePRData, revalidationDelay } from '../src/utils/clubPRFreshness.js';

const now = Date.parse('2026-12-07T00:00:00Z');
const iso = milliseconds => new Date(milliseconds).toISOString();
const row = (id, deadline, extra = {}) => ({ id, status: 'ready', stale: false, reasons: [], expires_at: iso(deadline), ...extra });
const data = items => ({ items, refreshing: false, next_refresh_at: iso(now + 300000), stale: false });

test('a settled list schedules automatic revalidation without user interaction', () => {
    assert.equal(revalidationDelay(data([]), now), 300000);
    assert.equal(revalidationDelay({ ...data([]), refreshing: true }, now), 5000);
    assert.equal(revalidationDelay(null, now), 30000);
});

test('the earliest repository expiry takes precedence over the next full refresh and polling interval', () => {
    const input = data([row('earlier', now + 2000), row('later', now + 300000)]);
    assert.equal(revalidationDelay(input, now), 2000);
    assert.equal(revalidationDelay({ ...input, refreshing: true }, now), 2000);
});

test('expired ready results become unknown while the next API response is pending', () => {
    const input = data([row('earlier', now + 2000), row('later', now + 10000)]);
    const expired = expirePRData(input, now + 2000);
    assert.equal(expired.items[0].status, 'unknown');
    assert.equal(expired.items[0].stale, true);
    assert.equal(expired.items[1].status, 'ready');
    assert.equal(expired.stale, true);
    assert.equal(input.items[0].status, 'ready', 'Do not mutate a previous response');
    assert.equal(revalidationDelay(expired, now + 2000), 8000);
});

test('server-reported failed snapshots stay unknown until a successful replacement', () => {
    const failed = data([row('failed', now + 200000, { stale: true, status: 'unknown', reasons: ['上游同步失败'] })]);
    assert.equal(expirePRData(failed, now), failed);
    const replacement = data([row('fresh', now + 400000)]);
    assert.equal(expirePRData(replacement, now).items[0].status, 'ready');
});

test('overdue and invalid deadlines do not cause a zero-delay request loop', () => {
    assert.equal(revalidationDelay({ ...data([]), next_refresh_at: iso(now - 1) }, now), 1000);
    assert.equal(revalidationDelay({ items: [], next_refresh_at: 'invalid' }, now), 30000);
    assert.equal(expirePRData(null, now), null);
    const legacy = { ...data([{ id: 'old-api', status: 'ready', stale: false, reasons: [] }]), next_refresh_at: iso(now) };
    assert.equal(expirePRData(legacy, now).items[0].status, 'unknown');
});
