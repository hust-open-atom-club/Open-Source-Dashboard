const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchRepositoryPRs, createGitHubClient } = require('../club_pr_github');
const repo = { name: 'project', github_id: '123' };
const page = (nodes, cursor = null) => ({ nodes, pageInfo: { hasNextPage: Boolean(cursor), endCursor: cursor } });
const base = { id: 'repo-node', databaseId: 123, isPrivate: false };
function detail(overrides) { return { id: 'PR_1', number: 1, state: 'OPEN', headRefOid: 'head', baseRefOid: 'base', updatedAt: 'date',
    labels: page([]), latestOpinionatedReviews: page([]), reviewRequests: page([]), statusCheckRollup: { contexts: page([]) }, ...overrides }; }

test('paginates PRs and all nested connections without conflating same-number repositories', async () => {
    const calls = [];
    const graphql = async (query, v) => {
        calls.push(v);
        if (query.includes('query ClubPullRequests(')) return { repository: { ...base, pullRequests: page(v.cursor ? [{ number: 1 }, { number: 2 }] : [{ number: 1 }], v.cursor ? null : 'repo-page-2') } };
        if (v.number === 2) return { repository: { ...base, pullRequest: detail({ state: 'MERGED' }) } };
        const more = !v.labels;
        return { repository: { ...base, pullRequest: detail({
            labels: page([{ name: more ? 'first' : 'second' }], more ? 'labels-2' : null),
            latestOpinionatedReviews: page([{ state: 'APPROVED', author: { login: more ? 'one' : 'two' } }], more ? 'reviews-2' : null),
            reviewRequests: page([{ requestedReviewer: { login: more ? 'three' : 'four' } }], more ? 'requests-2' : null),
            statusCheckRollup: { contexts: page([{ id: more ? 'check-1' : 'check-2' }], more ? 'checks-2' : null) },
        }) } };
    };
    const result = await fetchRepositoryPRs(graphql, 'club', repo);
    assert.equal(result.length, 1); assert.deepEqual(result[0].labels.map(l => l.name), ['first', 'second']);
    for (const key of ['reviews', 'reviewers', 'checks']) assert.equal(result[0][key].length, 2);
    assert.equal(calls.filter(v => v.number === 1).length, 2);
});

test('rejects incomplete pagination, private/recreated repositories, and changing heads', async () => {
    await assert.rejects(fetchRepositoryPRs(async () => ({ repository: { ...base, pullRequests: page([], 'repeat') } }), 'club', repo), /incomplete/);
    for (const [changed, code] of [
        [{ isPrivate: true }, 'private_repository'],
        [{ databaseId: 999, isPrivate: true }, 'access'],
        [{ isPrivate: null }, 'access'],
    ]) {
        await assert.rejects(fetchRepositoryPRs(async () => ({ repository: { ...base, ...changed, pullRequests: page([]) } }), 'club', repo), { code });
    }
    let n = 0;
    await assert.rejects(fetchRepositoryPRs(async (query, v) => ({ repository: { ...base,
        ...(query.includes('query ClubPullRequests(') ? { pullRequests: page([{ number: 1 }]) } : {
            pullRequest: detail({ headRefOid: `${++n}`, labels: page([], v.labels ? null : 'next') }),
        }) } }), 'club', repo), /changed/);
});

test('public GitHub client bounds requests and sanitizes partial GraphQL and HTTP errors', async () => {
    for (const [response, code] of [
        [{ data: { errors: [{ type: 'RATE_LIMITED', message: 'token' }] } }, 'rate_limit'],
        [{ data: { errors: [{ type: 'FORBIDDEN' }] } }, 'access'],
        [{ data: {} }, 'upstream'],
    ]) await assert.rejects(createGitHubClient('secret', async () => response)('query', {}), e => e.code === code && !e.message.includes('token'));
    await assert.rejects(createGitHubClient(null)('q'), /credentials/);
    const request = async (url, body, options) => { assert.equal(options.timeout, 15000); return { data: { data: { ok: true } } }; };
    assert.deepEqual(await createGitHubClient('secret', request)('q'), { ok: true });
    for (const [status, headers, code] of [[429, {}, 'rate_limit'], [403, { 'retry-after': '60' }, 'rate_limit'],
        [401, {}, 'credentials'], [403, {}, 'access'], [500, {}, 'upstream']]) {
        const failingRequest = async () => { const error = new Error('secret authorization'); error.response = { status, headers }; throw error; };
        await assert.rejects(createGitHubClient('secret', failingRequest)('q'), error => error.code === code && !error.message.includes('secret'));
    }
});
