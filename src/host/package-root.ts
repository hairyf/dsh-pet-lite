import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 包根：从本模块位置向上找到含 `package.json` 的目录。
 *
 * 不能只靠 `import.meta.dirname` 的上一级：`dist/index.js` 的上一级是包根，而
 * `src/host/package-root.ts` 的上一级是 `src/`。以 `package.json` 为锚点，构建产物与
 * 源码直跑两种布局都成立。
 */
export function resolvePackageRoot(): string {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    if (existsSync(join(directory, 'package.json')))
      return directory
    const parent = dirname(directory)
    if (parent === directory)
      return directory
    directory = parent
  }
}
