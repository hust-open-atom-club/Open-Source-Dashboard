const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { readiness, normalizePR, parseQuery, filterList, createClubPRService, registerClubPRRoute } = require('../club_pr_list');

const repo = { id: 1, github_id: '123', name: 'project', sig_id: 2, sig_name: 'Agent SIG', owner: 'club' };
const page = nodes => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
const check = overrides => ({ id: 'check', __typename: 'CheckRun', name: 'test', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', ...overrides });
const pr = overrides => ({ id: 'PR_1', number: 1, title: 'Fix kernel', url: 'https://github.com/club/project/pull/1', state: 'OPEN',
    isDraft: false, headRefOid: 'head', baseRefOid: 'base', baseRefName: 'main', author: { login: 'alice', url: 'https://github.com/alice' },
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', labels: [], reviewers: [], reviews: [], checks: [check()], ...overrides });

test('readiness follows required checks and GitHub review/rule state', () => {
    const cases = [
        [{}, 'ready'], [{ isDraft: true }, 'draft'],
        [{ reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED' }, 'waiting'],
        [{ reviewDecision: 'CHANGES_REQUESTED' }, 'blocked'],
        [{ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }, 'blocked'],
        [{ checks: [check({ conclusion: 'FAILURE' })] }, 'blocked'],
        [{ checks: [check({ status: 'IN_PROGRESS', conclusion: null })], mergeStateStatus: 'BLOCKED' }, 'checking'],
        [{ checks: [check({ conclusion: 'NEUTRAL' })] }, 'ready'],
        [{ checks: [check({ conclusion: 'SKIPPED' })] }, 'ready'],
        [{ checks: [], reviewDecision: null }, 'ready'],
        [{ checks: [], mergeStateStatus: 'BLOCKED' }, 'blocked'],
        [{ checks: [check({ isRequired: false, conclusion: 'FAILURE' })], mergeStateStatus: 'UNSTABLE' }, 'ready'],
        [{ mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }, 'unknown'],
        [{ mergeStateStatus: 'HAS_HOOKS' }, 'unknown'],
        [{ reviewDecision: undefined }, 'unknown'],
        [{ checks: [check({ isRequired: undefined })] }, 'unknown'],
    ];
    for (const [overrides, expected] of cases) assert.equal(readiness(pr(overrides)).status, expected, JSON.stringify(overrides));
    assert.equal(readiness(pr(), true).status, 'unknown');
    assert.equal(readiness(pr({ checks: [], mergeStateStatus: 'BLOCKED' })).ci, 'unknown');
    assert.equal(readiness(pr({ checks: [], reviewDecision: null })).ci, 'not_required');
});

test('multiple blockers are retained, earlier valid approvals are identified but not blindly invalidated', () => {
    const result = normalizePR(pr({ mergeable: 'CONFLICTING', reviewDecision: 'CHANGES_REQUESTED', checks: [check({ conclusion: 'FAILURE' })],
        reviews: [{ state: 'APPROVED', author: { login: 'reviewer' }, commit: { oid: 'older' } }] }), repo, 'now', false);
    assert(result.reasons.some(r => r.includes('冲突')));
    assert(result.reasons.some(r => r.includes('修改')));
    assert(result.reasons.some(r => r.includes('检查')));
    assert.equal(result.approvers[0].current_head, false);
});

test('filters compose, numbers are scoped to repositories, drafts and sorting are explicit', () => {
    const a = normalizePR(pr(), repo, 'now', false);
    const b = normalizePR(pr({ id: 'PR_2', number: 1, title: 'Other', isDraft: true }), { ...repo, id: 3, name: 'second' }, 'now', false);
    const c = normalizePR(pr({ id: 'PR_3', number: 8, createdAt: '2025-01-01', updatedAt: '2026-11-30' }), repo, 'now', false);
    assert.equal(filterList([a, b, c], parseQuery({})).total_count, 2);
    assert.equal(filterList([a, b], parseQuery({ drafts: 'include' })).total_count, 2);
    assert.equal(filterList([a, b], parseQuery({ drafts: 'only' })).items[0].id, 'PR_2');
    const query = parseQuery({ q: 'ALICE', sig: '2', repository: '1', branch: 'main', status: 'ready', page_size: '1', page: '2' });
    assert.equal(filterList([a, b, c], query).items[0].id, 'PR_3');
    assert.equal(filterList([a, c], parseQuery({ sort: 'oldest' })).items[0].id, 'PR_3');
    for (const input of [{ page: '-1' }, { page_size: '101' }, { sig: '1 OR 1=1' }, { refresh: ['1'] }, { drafts: 'yes' }, { status: 'x' }, { q: 'x'.repeat(201) }]) {
        assert.throws(() => parseQuery(input));
    }
});

function source() {
    const state = { calls: 0, mode: 'ok', head: 'head' };
    state.graphql = async (query, vars) => {
        state.calls++;
        if (state.mode === 'fail' || state.mode === 'rate_limit') { const error = new Error('secret must not leak'); error.code = state.mode === 'fail' ? 'upstream' : 'rate_limit'; throw error; }
        if (state.mode === 'inaccessible') return { repository: null };
        const base = { id: 'node', databaseId: 123, isPrivate: state.mode === 'private' };
        if (query.includes('query ClubPullRequests(')) return { repository: { ...base, pullRequests: page([{ number: 1 }]) } };
        return { repository: { ...base, pullRequest: { ...pr({ headRefOid: state.head, state: state.mode === 'closed' ? 'CLOSED' : 'OPEN' }),
            labels: page([]), latestOpinionatedReviews: page([]), reviewRequests: page([]), statusCheckRollup: { contexts: page([check()]) } } } };
    };
    return state;
}

test('background refresh, single-flight, TTL, manual throttle, updated heads and closed PRs', async () => {
    let clock = Date.parse('2026-12-07T00:00:00Z');
    const s = source();
    const service = createClubPRService({ owner: 'club', loadRepositories: async () => [repo], graphql: s.graphql, now: () => clock });
    assert.equal((await service.get(parseQuery({}))).refreshing, true);
    await Promise.all([service.get(parseQuery({})), service.get(parseQuery({}))]);
    await service.waitForRefresh();
    const initial = await service.get(parseQuery({}));
    assert.equal(initial.items[0].status, 'ready');
    assert.equal(Date.parse(initial.items[0].expires_at) - Date.parse(initial.items[0].checked_at), 300000);
    const calls = s.calls;
    await service.get(parseQuery({ refresh: '1' }));
    assert.equal(s.calls, calls);
    clock += 31000; s.head = 'new-head';
    await service.get(parseQuery({ refresh: '1' })); await service.waitForRefresh();
    assert.equal((await service.get(parseQuery({}))).items[0].head_sha, 'new-head');
    clock += 301000; s.mode = 'closed';
    await service.get(parseQuery({})); await service.waitForRefresh();
    assert.equal((await service.get(parseQuery({}))).total_count, 0);
});

test('private repositories are excluded without errors, while unknown access remains a failure', async () => {
    let clock = 1000000, repos = [repo];
    const s = source();
    const service = createClubPRService({ loadRepositories: async () => repos, graphql: s.graphql, now: () => clock });
    await service.get(parseQuery({})); await service.waitForRefresh();
    clock += 301000; s.mode = 'fail';
    await service.get(parseQuery({})); await service.waitForRefresh();
    const stale = await service.get(parseQuery({}));
    assert.equal(stale.items.length, 1); assert.equal(stale.items[0].status, 'unknown');
    assert.equal(stale.partial, true); assert(!JSON.stringify(stale).includes('secret'));
    clock += 301000; s.mode = 'private';
    await service.get(parseQuery({})); await service.waitForRefresh();
    const privateResult = await service.get(parseQuery({}));
    assert.deepEqual(privateResult.items, []);
    assert.deepEqual(privateResult.repositories, []);
    assert.deepEqual(privateResult.errors, []);
    assert.equal(privateResult.partial, false);
    assert.deepEqual(privateResult.progress, { completed: 1, total: 1 });

    clock += 301000; s.mode = 'inaccessible';
    await service.get(parseQuery({})); await service.waitForRefresh();
    const inaccessible = await service.get(parseQuery({}));
    assert.equal(inaccessible.partial, true);
    assert.deepEqual(inaccessible.errors, [{ repository: repo.name, repository_id: repo.id, code: 'access' }]);

    clock += 301000; s.mode = 'ok';
    await service.get(parseQuery({})); await service.waitForRefresh();
    assert.equal((await service.get(parseQuery({}))).total_count, 1);
    repos = [];
    assert.equal((await service.get(parseQuery({}))).items.length, 0);
    await service.waitForRefresh();
});

test('a cached sync error shows the current repository name before the retry completes', async () => {
    const s = source();
    let resume;
    const pending = new Promise(resolve => { resume = resolve; });
    const service = createClubPRService({
        loadRepositories: async () => [repo],
        graphql: async (...args) => { await pending; return s.graphql(...args); },
        cache: { get: async () => JSON.stringify({ version: 1, repositories: [],
            errors: [{ repository: `仓库 #${repo.id}`, repository_id: repo.id, code: 'access' }] }) },
    });
    try {
        const result = await service.get(parseQuery({}));
        assert.equal(result.refreshing, true);
        assert.deepEqual(result.errors, [{ repository: repo.name, repository_id: repo.id, code: 'access' }]);
    } finally {
        resume();
        await service.waitForRefresh();
    }
});

test('cache outage does not hide source results, rate limiting does not spin or erase prior data', async () => {
    let clock = 1000000;
    const s = source();
    const cache = { get: async () => { throw Error('offline'); }, set: async () => { throw Error('offline'); } };
    const service = createClubPRService({ loadRepositories: async () => [repo], graphql: s.graphql, cache, now: () => clock });
    await service.get(parseQuery({})); await service.waitForRefresh();
    assert.equal((await service.get(parseQuery({}))).total_count, 1);
    clock += 301000; s.mode = 'rate_limit';
    await service.get(parseQuery({})); await service.waitForRefresh();
    const result = await service.get(parseQuery({}));
    assert.equal(result.errors[0].code, 'rate_limit'); assert.equal(result.items[0].stale, true);
    const calls = s.calls;
    await service.get(parseQuery({ refresh: '1' })); assert.equal(s.calls, calls);
});

test('HTTP route validates parameters and reports unavailable source separately from empty lists', async t => {
    const app = express(); let fail = false;
    registerClubPRRoute(app, { get: async query => { if (fail) throw Error('password'); return { page: query.page, items: [] }; } });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}/api/v1/organization/pull-requests`;
    assert.equal((await fetch(url + '?page=0')).status, 400);
    const success = await fetch(url); assert.equal(success.headers.get('cache-control'), 'no-store');
    assert.equal((await success.json()).page, 1);
    fail = true; const failure = await fetch(url); assert.equal(failure.status, 503);
    assert(!JSON.stringify(await failure.json()).includes('password'));
});

test('a hanging Redis connection cannot stall collection or list responses', async () => {
    const s = source();
    const cache = { get: () => new Promise(() => {}), set: () => new Promise(() => {}) };
    const service = createClubPRService({ loadRepositories: async () => [repo], graphql: s.graphql, cache, cacheTimeoutMs: 5 });
    await service.get(parseQuery({})); await service.waitForRefresh();
    assert.equal((await service.get(parseQuery({}))).items[0].status, 'ready');
});

test('a broad upstream outage stops new source calls and does not immediately restart a long failed refresh', async () => {
    let clock = 1000000, calls = 0;
    const service = createClubPRService({
        loadRepositories: async () => Array.from({ length: 20 }, (_, i) => ({ ...repo, id: i + 1, name: `repo-${i}` })),
        now: () => clock,
        graphql: async () => { calls++; clock += 301000; const e = new Error('unavailable'); e.code = 'upstream'; throw e; },
    });
    await service.get(parseQuery({})); await service.waitForRefresh();
    const result = await service.get(parseQuery({}));
    assert.equal(result.refreshing, false); assert.equal(result.errors.length, 20);
    assert(calls <= 5, `Only already-started requests may finish after the circuit opens: ${calls}`);
    assert(Date.parse(result.next_refresh_at) > clock);
});

test('a SIG reassignment uses current metadata even with a fresh cached repository snapshot', async () => {
    let current = { ...repo };
    const s = source();
    const service = createClubPRService({ loadRepositories: async () => [current], graphql: s.graphql });
    await service.get(parseQuery({})); await service.waitForRefresh();
    current = { ...repo, sig_id: 99, sig_name: 'New SIG' };
    const changed = await service.get(parseQuery({ sig: '99' }));
    assert.equal(changed.items[0].sig.name, 'New SIG');
    await service.waitForRefresh();
});

test('failed snapshots remain unknown during a pending retry and after cache hydration', async () => {
    let clock = 1000000, mode = 'ok', release;
    let stored;
    const s = source();
    const cache = { get: async () => stored, set: async (_key, value) => { stored = value; } };
    const graphql = async (query, variables) => {
        if (mode === 'pending') await new Promise(resolve => { release = resolve; });
        return s.graphql(query, variables);
    };
    const options = { loadRepositories: async () => [repo], graphql, cache, now: () => clock };
    const service = createClubPRService(options);
    await service.get(parseQuery({})); await service.waitForRefresh();
    clock += 31000; s.mode = 'fail';
    await service.get(parseQuery({ refresh: '1' })); await service.waitForRefresh();
    assert.equal((await service.get(parseQuery({}))).items[0].status, 'unknown');
    clock += 31000; mode = 'pending'; s.mode = 'ok';
    const retry = await service.get(parseQuery({ refresh: '1' }));
    assert.equal(retry.items[0].stale, true); assert.equal(retry.items[0].status, 'unknown');
    assert.equal(retry.partial, true);
    mode = 'ok'; release(); await service.waitForRefresh();
    assert.equal((await service.get(parseQuery({}))).items[0].status, 'ready');
    // A process restart must not silently erase a recorded failed refresh.
    s.mode = 'fail'; clock += 31000;
    await service.get(parseQuery({ refresh: '1' })); await service.waitForRefresh();
    mode = 'pending'; s.mode = 'ok';
    const restarted = createClubPRService(options);
    const hydrated = await restarted.get(parseQuery({}));
    assert.equal(hydrated.items[0].status, 'unknown'); assert.equal(hydrated.partial, true);
    mode = 'ok'; release(); await restarted.waitForRefresh();
});

test('the HTTP API exposes per-repository expiry and suppresses readiness at expiry', async t => {
    let clock = 1000000;
    const s = source();
    const service = createClubPRService({ loadRepositories: async () => [repo], graphql: s.graphql, now: () => clock });
    const app = express(); registerClubPRRoute(app, service);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}/api/v1/organization/pull-requests`;
    await fetch(url); await service.waitForRefresh();
    const fresh = await (await fetch(url)).json();
    assert.equal(fresh.items[0].status, 'ready');
    assert.equal(Date.parse(fresh.items[0].expires_at), clock + 300000);
    assert.equal(Date.parse(fresh.next_refresh_at), clock + 300000);
    clock += 300000; s.mode = 'fail';
    const expired = await (await fetch(url)).json();
    assert.equal(expired.items[0].status, 'unknown'); assert.equal(expired.items[0].stale, true);
    await service.waitForRefresh();
    const failed = await (await fetch(url)).json();
    assert.equal(failed.partial, true); assert.equal(failed.items[0].status, 'unknown');
});

test('slow repository collection cannot give early PR observations a new TTL', async t => {
    const startedAt = Date.parse('2026-12-07T00:00:00Z');
    let clock = startedAt, stored;
    const s = source();
    const graphql = async (query, variables) => {
        const result = await s.graphql(query, variables);
        if (query.includes('query ClubPullRequests(')) {
            result.repository.pullRequests = page([{ number: 1 }, { number: 2 }]);
        } else {
            if (variables.number === 2) clock += 301000;
            result.repository.pullRequest.id = `PR_${variables.number}`;
            result.repository.pullRequest.number = variables.number;
        }
        return result;
    };
    const service = createClubPRService({ loadRepositories: async () => [repo], graphql, now: () => clock,
        cache: { get: async () => null, set: async (_key, value) => { stored = JSON.parse(value); } } });
    const app = express(); registerClubPRRoute(app, service);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const url = `http://127.0.0.1:${server.address().port}/api/v1/organization/pull-requests`;
    await fetch(url); await service.waitForRefresh();
    const result = await (await fetch(url)).json();
    assert.equal(result.items.length, 2);
    for (const item of result.items) {
        assert.equal(Date.parse(item.checked_at), startedAt);
        assert.equal(Date.parse(item.expires_at), startedAt + 300000);
        assert.equal(item.stale, true);
        assert.equal(item.status, 'unknown');
    }
    assert.equal(stored.repositories[0][1].checkedAt, startedAt);
    const ready = await (await fetch(`${url}?status=ready`)).json();
    assert.equal(ready.total_count, 0);
});
