import { defineConfig } from '@playwright/test';
import process from 'node:process';

export default defineConfig({
    testDir: './e2e',
    fullyParallel: true,
    workers: 2,
    retries: 0,
    use: { baseURL: 'http://127.0.0.1:4174', trace: 'retain-on-failure',
        channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL || undefined },
    projects: [
        { name: 'desktop', use: { viewport: { width: 1440, height: 1000 } } },
        { name: 'mobile', use: { viewport: { width: 390, height: 844 } } },
    ],
    webServer: { command: 'npm run dev -- --host 127.0.0.1 --port 4174 --strictPort',
        url: 'http://127.0.0.1:4174/e2e/club-pr-list.html', reuseExistingServer: false },
});
