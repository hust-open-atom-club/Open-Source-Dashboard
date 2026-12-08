const axios = require('axios');

const PAGE = 'pageInfo { hasNextPage endCursor }';
const LIST_QUERY = `query ClubPullRequests($owner:String!,$name:String!,$cursor:String) {
  repository(owner:$owner,name:$name) { id databaseId isPrivate
    pullRequests(first:50,after:$cursor,states:OPEN,orderBy:{field:UPDATED_AT,direction:DESC}) {
      nodes { number } ${PAGE}
    }
  }
}`;
const DETAIL_QUERY = `query ClubPullRequest($owner:String!,$name:String!,$number:Int!,
  $labels:String,$reviews:String,$requests:String,$checks:String,
  $wantLabels:Boolean!,$wantReviews:Boolean!,$wantRequests:Boolean!,$wantChecks:Boolean!) {
  repository(owner:$owner,name:$name) { id databaseId isPrivate
    pullRequest(number:$number) {
      id number title url state isDraft headRefOid baseRefOid baseRefName
      createdAt updatedAt mergeable mergeStateStatus reviewDecision
      author { login url }
      labels(first:100,after:$labels) @include(if:$wantLabels) { nodes { name } ${PAGE} }
      latestOpinionatedReviews(first:100,after:$reviews) @include(if:$wantReviews) {
        nodes { state author { login url } commit { oid } } ${PAGE}
      }
      reviewRequests(first:100,after:$requests) @include(if:$wantRequests) {
        nodes { requestedReviewer { __typename
          ... on User { login url } ... on Bot { login url }
          ... on Team { name slug url }
        } } ${PAGE}
      }
      statusCheckRollup @include(if:$wantChecks) {
        contexts(first:100,after:$checks) { nodes {
          __typename
          ... on CheckRun { id name status conclusion detailsUrl isRequired(pullRequestNumber:$number) }
          ... on StatusContext { id context state targetUrl isRequired(pullRequestNumber:$number) }
        } ${PAGE} }
      }
    }
  }
}`;

class SourceError extends Error {
    constructor(code) { super(code); this.code = code; }
}

// Public list requests must never sleep until a rate-limit reset. The service
// keeps its previous snapshot and exposes a retry time instead.
function createGitHubClient(token, request = axios.post) {
    return async (query, variables) => {
        if (!token) throw new SourceError('credentials');
        try {
            const response = await request('https://api.github.com/graphql', { query, variables }, {
                timeout: 15000,
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            });
            if (response.data.errors?.length) {
                const types = response.data.errors.map(e => e.type || e.extensions?.code);
                throw new SourceError(types.includes('RATE_LIMITED') ? 'rate_limit'
                    : types.some(t => ['FORBIDDEN', 'NOT_FOUND', 'UNAUTHORIZED'].includes(t)) ? 'access' : 'upstream');
            }
            if (!response.data.data) throw new SourceError('upstream');
            return response.data.data;
        } catch (error) {
            if (error instanceof SourceError) throw error;
            const status = error.response?.status;
            const headers = error.response?.headers || {};
            throw new SourceError(status === 401 ? 'credentials'
                : status === 429 || (status === 403 && (headers['retry-after'] || headers['x-ratelimit-remaining'] === '0'))
                    ? 'rate_limit' : [403, 404].includes(status) ? 'access' : 'upstream');
        }
    };
}

function nextCursor(connection, previous, seen) {
    if (!connection || !Array.isArray(connection.nodes) || connection.nodes.some(n => !n)
        || typeof connection.pageInfo?.hasNextPage !== 'boolean') throw new SourceError('incomplete');
    if (!connection.pageInfo.hasNextPage) return null;
    const cursor = connection.pageInfo.endCursor;
    if (!cursor || cursor === previous || seen.has(cursor)) throw new SourceError('incomplete');
    seen.add(cursor);
    return cursor;
}

function publicRepository(data, repo) {
    const source = data?.repository;
    // Compare stable IDs, not just names, including after a transfer/recreation.
    if (!source || String(source.databaseId) !== String(repo.github_id)) throw new SourceError('access');
    if (source.isPrivate === true) throw new SourceError('private_repository');
    if (source.isPrivate !== false) throw new SourceError('access');
    return source;
}

async function fetchPullRequest(graphql, owner, repo, number) {
    const connections = ['labels', 'reviews', 'requests', 'checks'];
    const cursors = Object.fromEntries(connections.map(k => [k, null]));
    const done = new Set(), seen = Object.fromEntries(connections.map(k => [k, new Set()]));
    const all = Object.fromEntries(connections.map(k => [k, []]));
    let result;
    do {
        const data = await graphql(DETAIL_QUERY, { owner, name: repo.name, number, ...cursors,
            ...Object.fromEntries(connections.map(k => [`want${k[0].toUpperCase()}${k.slice(1)}`, !done.has(k)])) });
        const pr = publicRepository(data, repo).pullRequest;
        if (!pr || pr.state !== 'OPEN') return null;
        if (!pr.id || !pr.headRefOid || !pr.baseRefOid) throw new SourceError('incomplete');
        if (result && (result.headRefOid !== pr.headRefOid || result.baseRefOid !== pr.baseRefOid
            || result.updatedAt !== pr.updatedAt)) throw new SourceError('changed');
        result = pr;
        const pages = { labels: pr.labels, reviews: pr.latestOpinionatedReviews, requests: pr.reviewRequests,
            checks: pr.statusCheckRollup?.contexts };
        for (const key of connections.filter(k => !done.has(k))) {
            if (key === 'checks' && pr.statusCheckRollup === null) { done.add(key); continue; }
            const cursor = nextCursor(pages[key], cursors[key], seen[key]);
            all[key].push(...pages[key].nodes);
            cursors[key] = cursor;
            if (!cursor) done.add(key);
        }
    } while (done.size !== connections.length);
    return { ...result, labels: all.labels, reviews: all.reviews,
        reviewers: all.requests.map(r => r.requestedReviewer).filter(Boolean).map(r => ({ ...r,
            name: r.name || r.login || r.slug || '审查者信息不可见' })), checks: all.checks };
}

async function fetchRepositoryPRs(graphql, owner, repo) {
    let cursor = null;
    const seen = new Set(), numbers = new Set();
    do {
        const data = await graphql(LIST_QUERY, { owner, name: repo.name, cursor });
        const source = publicRepository(data, repo);
        const next = nextCursor(source.pullRequests, cursor, seen);
        for (const pr of source.pullRequests.nodes) {
            if (!Number.isSafeInteger(pr.number) || pr.number < 1) throw new SourceError('incomplete');
            numbers.add(pr.number);
        }
        cursor = next;
    } while (cursor);
    const items = [];
    for (const number of numbers) {
        let pr;
        try { pr = await fetchPullRequest(graphql, owner, repo, number); }
        catch (error) {
            if (error.code !== 'changed') throw error;
            pr = await fetchPullRequest(graphql, owner, repo, number);
        }
        if (pr) items.push(pr);
    }
    return items;
}

module.exports = { LIST_QUERY, DETAIL_QUERY, SourceError, createGitHubClient, fetchRepositoryPRs };
