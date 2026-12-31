import type { Page } from 'playwright'
import type { BrowserSeedCookie } from './shell.utils'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { x } from 'tinyexec'
import { hasUpstreamTypertZodBootFailure } from './dsh-errors'
import { dshCommand, exchangeProcessLaunchToken, freePort, stop, trustedProcessLaunchUrl } from './shell.utils'

export const HAS_DSH = dshCommand()

export interface ShellScaffold {
  baseUrl: string
  cookie: BrowserSeedCookie
  home: string
  api: (path: string, authenticated: boolean) => Promise<Response>
  hasUpstreamTypertZodFailure: () => boolean
  close: () => Promise<void>
}

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

export function logs(page: Page): { errors: () => string[] } {
  const errors: string[] = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const location = msg.location().url
      errors.push(location ? `${msg.text()} (${location})` : msg.text())
    }
  })
  page.on('response', (response) => {
    if (response.status() >= 400)
      errors.push(`${response.status()} ${response.url()}`)
  })
  page.on('pageerror', err => errors.push(String(err)))
  return { errors: () => [...errors] }
}

export async function launchShell(): Promise<ShellScaffold> {
  const command = dshCommand()
  if (!command)
    throw new Error('no dsh available — set DSH_E2E_DSH or put dsh on PATH')

  const home = mkdtempSync(join(tmpdir(), 'dsh-e2e-home-'))
  const env: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: home, CI: 'true' }
  // 桌面端会把当前 profile 注入到工具进程；不清掉的话，`--profile web`
  // 之外还会命中桌面 profile，测试结果随本机安装状态漂移。
  delete env.DSH_PROFILE
  delete env.DSH_PROFILE_DIR
  await x('pnpm', ['run', 'build'], {
    timeout: 300_000,
    throwOnError: true,
    nodeOptions: { cwd: REPO_ROOT, env, stdio: 'inherit' },
  })
  await x('pnpm', ['pack', '--pack-destination', home], {
    timeout: 300_000,
    throwOnError: true,
    nodeOptions: { cwd: REPO_ROOT, env, stdio: 'inherit' },
  })
  const tarball = join(home, readdirSync(home).find(name => name.endsWith('.tgz'))!)
  await x(command, ['plugin', '--profile', 'web', 'add', '--ignore-scripts', tarball], {
    timeout: 300_000,
    throwOnError: true,
    nodeOptions: { cwd: REPO_ROOT, env, stdio: 'inherit' },
  })

  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const cwd = process.env.DSH_E2E_DSH_CWD ?? REPO_ROOT
  const processResult = x(command, ['--profile', 'web', '--port', String(port), '--no-open'], {
    nodeOptions: {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  })
  const child = processResult.process
  if (!child)
    throw new Error('failed to start dsh web process')

  let closed = false
  const close = async (): Promise<void> => {
    if (closed)
      return
    closed = true
    await stop(child)
    rmSync(home, { recursive: true, force: true })
  }

  const launch = Promise.withResolvers<string>()
  const timeout = setTimeout(() => launch.reject(new Error('dsh boot timeout waiting for login URL')), 120_000)
  const hostLines: string[] = []
  child.once('error', launch.reject)
  child.once('exit', code => launch.reject(new Error(`dsh exited before login (code=${code})`)))
  for (const input of [child.stdout, child.stderr]) {
    if (!input)
      continue
    createInterface({ input }).on('line', (line) => {
      hostLines.push(line)
      const url = /^dsh web:\s+(https?:\/\/\S+)\s*$/u.exec(line)?.[1]
      if (url && trustedProcessLaunchUrl(baseUrl, url)?.searchParams.has('token'))
        launch.resolve(url)
    })
  }

  let cookie: BrowserSeedCookie
  try {
    const session = await exchangeProcessLaunchToken(baseUrl, await launch.promise)
    if (!session)
      throw new Error('dsh login did not return a session cookie')
    cookie = session.cookie
  }
  catch (error) {
    await close()
    throw error
  }
  finally {
    clearTimeout(timeout)
  }

  return {
    baseUrl,
    cookie,
    home,
    hasUpstreamTypertZodFailure: () => hasUpstreamTypertZodBootFailure(hostLines),
    api: async (path, authenticated) => {
      const url = new URL(path, baseUrl)
      if (url.origin !== baseUrl)
        throw new Error('DSH API requests must stay on the shell origin')
      return fetch(url, {
        headers: authenticated ? { cookie: `${cookie.name}=${cookie.value}` } : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      })
    },
    close,
  }
}
