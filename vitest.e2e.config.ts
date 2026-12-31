import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'
import { closeDsh, fetchDsh, getDshErrors, launchDsh, openDshPage, openPetSettings } from './test/__setup__/commands'

export default defineConfig({
  test: {
    name: 'e2e',
    include: [
      'test/e2e/**/*.test.ts',
      'test/e2e/**/*.spec.ts',
      'test/e2e/**/*.test.tsx',
      'test/e2e/**/*.spec.tsx',
    ],
    testTimeout: 180_000,
    hookTimeout: 300_000,
    fileParallelism: false,
    browser: {
      enabled: true,
      headless: true,
      // 固定英文 locale，避免 E2E 结果随开发机系统语言漂移（CI 默认即英文）。
      provider: playwright({ contextOptions: { locale: 'en-US' } }),
      instances: [{ browser: 'chromium' }],
      commands: {
        launchDsh,
        fetchDsh,
        openDshPage,
        openPetSettings,
        getDshErrors,
        closeDsh,
      },
    },
    sequence: {
      groupOrder: 1,
    },
  },
})
