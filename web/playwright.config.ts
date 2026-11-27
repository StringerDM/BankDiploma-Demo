import { defineConfig } from '@playwright/test';
import {resolve} from 'node:path';
import {baseURL,selectedStack,browserLaunchOptions} from './e2e/stack.mjs';
export default defineConfig({
  testDir: './e2e', timeout: 60000, expect: {timeout: 10000}, workers: 1, retries: 0,
  outputDir:selectedStack?resolve(selectedStack.screenshotsDirectory,'../playwright-artifacts'):'test-results',
  reporter: [['list'], ['json', {outputFile: selectedStack?resolve(selectedStack.screenshotsDirectory,'../browser-results.json'):'test-results/results.json'}]],
  use: {baseURL, viewport: {width: 1280, height: 900},
    launchOptions:browserLaunchOptions,headless:true,trace: 'off', screenshot: 'off', video: 'off'},
});
