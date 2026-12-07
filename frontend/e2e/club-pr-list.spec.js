import { test, expect } from '@playwright/test';

const endpoint = '**/api/v1/organization/pull-requests?*';
const row = (number = 1, title = '公开 PR 标题') => ({ id: `PR_${number}`, number, title,
    url: `https://github.com/club/project/pull/${number}`, draft: false, head_sha: '1234567890abcdef',
    base_branch: 'main', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    checked_at: '2026-12-07T00:00:00Z', stale: false, repository: { id: 1, name: 'project', url: 'https://github.com/club/project' },
    sig: { id: 2, name: 'Agent SIG' }, author: { login: 'alice', url: 'https://github.com/alice' },
    labels: ['enhancement'], reviewers: [{ login: 'bob', url: 'https://github.com/bob' }], approvers: [],
    status: 'ready', reasons: [], review: 'APPROVED', ci: 'passed', mergeable: 'MERGEABLE', merge_state: 'CLEAN',
    checks: [{ id: 'test', name: 'CI Test', required: true, state: 'passed', conclusion: 'SUCCESS', url: 'https://github.com/club/project/actions' }] });
const response = (items = [row()], overrides = {}) => ({ items, total_count: items.length, page: 1, page_size: 20,
    refreshing: false, progress: { completed: 1, total: 1 }, partial: false, stale: false, errors: [],
    last_updated_at: '2026-12-07T00:00:00Z',
    repositories: [{ id: 1, name: 'project', sig_id: 2 }], sigs: [{ id: 2, name: 'Agent SIG' }], branches: ['main'], ...overrides });
const open = page => page.goto('/e2e/club-pr-list.html');

test('shows linked PR details and fits the viewport', async ({ page }) => {
    await page.route(endpoint, route => route.fulfill({ json: response() }));
    await open(page);
    await expect(page.getByTestId('club-pr-card')).toHaveCount(1);
    await expect(page.getByRole('link', { name: '#1 公开 PR 标题' })).toHaveAttribute('href', 'https://github.com/club/project/pull/1');
    await page.getByText('审查、检查与阻塞详情').click();
    await expect(page.getByRole('link', { name: 'bob' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'CI Test' })).toBeVisible();
    await expect(page.getByText('当前开放 PR', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath('club-pr-list.png'), fullPage: true });
});

test('combines filters, pages and resets page on filter changes', async ({ page }) => {
    const requests = [];
    await page.route(endpoint, route => {
        const params = Object.fromEntries(new URL(route.request().url()).searchParams); requests.push(params);
        return route.fulfill({ json: response([row(Number(params.page), `page ${params.page}`)], { total_count: 21, page: Number(params.page) }) });
    });
    await open(page); await expect(page.getByTestId('club-pr-card')).toHaveCount(1);
    await page.getByRole('button', { name: '下一页' }).click();
    await expect(page.getByRole('link', { name: '#2 page 2' })).toBeVisible();
    await page.getByLabel('筛选 PR SIG').selectOption('2');
    await expect(page.getByRole('link', { name: '#1 page 1' })).toBeVisible();
    await page.getByLabel('筛选 PR 仓库').selectOption('1');
    await page.getByLabel('筛选 PR 目标分支').selectOption('main');
    await page.getByLabel('搜索俱乐部 PR').fill('alice');
    await page.getByLabel('PR 排序', { exact: true }).selectOption('oldest');
    await expect.poll(() => requests.at(-1)?.sort).toBe('oldest');
    expect(requests.at(-1)).toMatchObject({ q: 'alice', sig: '2', repository: '1', branch: 'main', page: '1' });
});

test('late old responses cannot replace newer filters', async ({ page }) => {
    let release;
    await page.route(endpoint, async route => {
        const q = new URL(route.request().url()).searchParams.get('q');
        if (q === 'slow') { await new Promise(resolve => { release = resolve; }); }
        await route.fulfill({ json: response([row(1, q || 'initial')]) });
    });
    await open(page); await expect(page.getByRole('link', { name: '#1 initial' })).toBeVisible();
    await page.getByLabel('搜索俱乐部 PR').fill('slow');
    await expect.poll(() => typeof release).toBe('function');
    await page.getByLabel('搜索俱乐部 PR').fill('fast');
    await expect(page.getByRole('link', { name: '#1 fast' })).toBeVisible();
    release();
    await expect(page.getByRole('link', { name: '#1 fast' })).toBeVisible();
    await expect(page.getByRole('link', { name: '#1 slow' })).toHaveCount(0);
});

test('failed manual refresh retains cards but removes ready status', async ({ page }) => {
    let fail = false;
    await page.route(endpoint, route => route.fulfill(fail ? { status: 503, json: { error: '接口暂时不可用' } } : { json: response() }));
    await open(page); await expect(page.getByTestId('club-pr-card')).toHaveCount(1);
    fail = true;
    await page.getByRole('button', { name: '刷新俱乐部 PR 列表' }).click();
    await expect(page.getByRole('alert')).toHaveText('接口暂时不可用');
    await expect(page.getByTestId('club-pr-card')).toContainText('待确认');
    await expect(page.getByTestId('club-pr-card')).not.toContainText('已就绪');
});

test('polling reads background progress and manual/global refresh requests force once', async ({ page }) => {
    await page.clock.install();
    let synced = false; const requests = [];
    await page.route(endpoint, route => {
        requests.push(new URL(route.request().url()).searchParams.get('refresh'));
        return route.fulfill({ json: synced ? response() : response([], { refreshing: true, progress: { completed: 0, total: 1 } }) });
    });
    await open(page); await expect(page.getByText('正在同步当前开放 PR，请稍候…')).toBeVisible();
    synced = true; await page.clock.fastForward(5000);
    await expect(page.getByTestId('club-pr-card')).toHaveCount(1);
    await page.getByRole('button', { name: '全局刷新测试' }).click();
    await expect.poll(() => requests.at(-1)).toBe('1');
});

test('partial rate-limit errors explain stale data rather than empty success', async ({ page }) => {
    await page.route(endpoint, route => route.fulfill({ json: response([row()], {
        partial: true, stale: true, errors: [{ repository: 'project', code: 'rate_limit' }],
        items: [{ ...row(), stale: true, status: 'unknown' }],
    }) }));
    await open(page);
    await expect(page.getByText('部分仓库同步失败或数据过期', { exact: false })).toBeVisible();
    await page.getByText('查看同步失败的仓库').click();
    await expect(page.getByText('project：GitHub 限流，请稍后刷新')).toBeVisible();
    await expect(page.getByTestId('club-pr-card')).toContainText('待确认');
});

test('initial failures and genuine empty results are distinct', async ({ page }) => {
    await page.route(endpoint, route => route.fulfill({ status: 503, json: { error: '服务暂时不可用' } }));
    await open(page); await expect(page.getByRole('alert')).toHaveText('服务暂时不可用');
    await expect(page.getByText('没有符合筛选条件的开放 PR。')).toHaveCount(0);
    await page.unroute(endpoint);
    await page.route(endpoint, route => route.fulfill({ json: response([]) }));
    await page.getByRole('button', { name: '刷新俱乐部 PR 列表' }).click();
    await expect(page.getByText('没有符合筛选条件的开放 PR。')).toBeVisible();
});
