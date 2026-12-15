import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { apply, CANCEL_PATH, DASHBOARD_PATH, DEFAULT_CONFIG, HOOK_PATH, inject, STATE_PATH, storePath } from '../src/index.ts'

/** Minimal structural doubles for the host surfaces the plugin touches. */

function makeHarness(resumable: string[] = [], options: { headless?: boolean; savedPreset?: string; presetLookup?: 'service' | 'projection'; reasoningEffort?: string; legacyRoots?: boolean } = {}) {
  const followups: string[] = []
  // The wakeup's message-source attribution: our own declared `sentinel` kind
  // (DSH 0.1.7 dropped the shared `plugin` kind) plus the batch's `watchIds`.
  const sources: unknown[] = []
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const tools: Array<{
    name: string
    execute: (args: unknown, exec: unknown) => Promise<unknown>
    output: { render(args: unknown, value: unknown): Array<{ type: string; text?: string }> }
  }> = []
  const cleanups: Array<() => void | Promise<void>> = []
  const live = new Map<string, ReturnType<typeof buildAgent>>()
  const resumeCalls: string[] = []
  const resumedOptions: Array<Record<string, unknown> | undefined> = []
  const mountedPresets: Array<string | undefined> = []
  // Counts host `agents.roots()` probes: proves the legacy branch is exercised.
  const rootsCalls = { count: 0 }

  function emit(event: string, ...args: unknown[]): void {
    for (const callback of listeners.get(event) ?? []) callback(...args)
  }

  function makeCtx() {
    return {
      effect(body: () => () => void | Promise<void>) {
        const cleanup = body()
        cleanups.push(cleanup)
        return cleanup
      },
      on(event: string, callback: (...args: unknown[]) => void) {
        const list = listeners.get(event) ?? []
        list.push(callback)
        listeners.set(event, list)
        return () => {}
      },
      logger: { warn: (msg: string) => { console.warn(msg) } },
      tools: {
        register(definition: unknown) {
          tools.push(definition as (typeof tools)[number])
          return () => {}
        },
      },
    }
  }

  function buildAgent(id: string, header?: { origin?: 'subagent'; parentSession?: string }) {
    const session: { id: string; header?: { origin?: 'subagent'; parentSession?: string } } = { id }
    if (header !== undefined) session.header = header
    return {
      id,
      session,
      status: 'idle',
      followup(message: unknown) {
        const blocks = (message as { content?: Array<{ text?: string }> }).content ?? []
        followups.push(blocks.map(block => block.text ?? '').join(''))
        sources.push((message as { source?: unknown }).source)
      },
      ctx: makeCtx(),
    }
  }

  const agent = buildAgent('session-e2e')
  live.set(agent.id, agent)

  const routes: Array<{ path: string; auth?: string; handler: (req: unknown, res: unknown) => void }> = []
  // DSH 0.2.2-rc.2 removed AgentRegistry.roots(); `legacyRoots: false` models
  // that host. Both shapes classify roots the same way: live agents that are
  // not explicit subagents (durable fork lineage does not matter).
  const agents: Record<string, unknown> = {
    get: (id: string) => live.get(id),
    async resume({ resumeSessionId, agentOptions, setup }: { resumeSessionId: string; agentOptions?: Record<string, unknown>; setup?: (ctx: unknown, agent: unknown) => Promise<void> }) {
      resumeCalls.push(resumeSessionId)
      resumedOptions.push(agentOptions)
      if (!resumable.includes(resumeSessionId)) throw new Error(`no persisted session "${resumeSessionId}"`)
      const resumed = buildAgent(resumeSessionId)
      await setup?.(resumed.ctx, resumed)
      live.set(resumeSessionId, resumed)
      emit('agent/created', { agent: resumed })
      return { agent: resumed, dispose: () => { live.delete(resumeSessionId) } }
    },
  }
  if (options.legacyRoots !== false) {
    agents['roots'] = () => {
      rootsCalls.count += 1
      return [...live.values()].filter(candidate => candidate.session?.header?.origin !== 'subagent')
    }
  }
  const rootCtx: Record<string, unknown> = {
    ...makeCtx(),
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat', ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }) }) },
    agents,
  }
  let projectionStateOfCalls = 0
  const services: Record<string, unknown> = options.savedPreset === undefined ? {} : {
    agentPresets: {
      ...(options.presetLookup === 'service' ? {
        presetForSession: (session: { id: string }) => {
          expect(session.id).toBe('session-e2e')
          return options.savedPreset ?? null
        },
      } : {}),
      mount: async (_ctx: unknown, presetId?: string) => { mountedPresets.push(presetId ?? 'current-default') },
    },
    sessionProjections: { stateOf: (session: { id: string }, key: string) => {
      projectionStateOfCalls += 1
      expect(session.id).toBe('session-e2e')
      expect(key).toBe('agentPreset')
      return options.savedPreset
    } },
  }
  rootCtx['get'] = (name: string) => services[name]
  if (options.headless !== true) {
    rootCtx['webServer'] = {
      port: 3080,
      register(route: { path: string; auth?: string; handler: (req: unknown, res: unknown) => void }) {
        routes.push(route)
        return () => {}
      },
    }
    services['webServer'] = rootCtx['webServer']
  }
  // Cordis dynamic-injection double: fires only when the service exists.
  rootCtx['inject'] = (_deps: string[], callback: (ctx: unknown) => void) => {
    if (options.headless !== true) callback(rootCtx)
    return () => {}
  }

  return { agent, followups, sources, tools, routes, cleanups, rootCtx, live, resumeCalls, resumedOptions, mountedPresets, emit, buildAgent, rootsCalls, get projectionStateOfCalls() { return projectionStateOfCalls } }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function storeLines(): Promise<Array<{ sessionId: string; change: { change: string } }>> {
  const text = await readFile(storePath(), 'utf8')
  return text.split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as { sessionId: string; change: { change: string } })
}

describe('sentinel end-to-end (in-process)', () => {
  const dirs: string[] = []
  const harnesses: Array<ReturnType<typeof makeHarness>> = []
  const originalHome = process.env['DSH_HOME']
  afterEach(async () => {
    for (const harness of harnesses.splice(0)) for (const cleanup of harness.cleanups.splice(0)) await cleanup()
    await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true })))
    dirs.length = 0
    if (originalHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = originalHome
  })

  async function freshHome(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'sentinel-home-'))
    dirs.push(dir)
    process.env['DSH_HOME'] = dir
    return dir
  }

  it.each(['en', 'zh'] as const)('localizes tool receipts and webhook wakeups in %s without translating data', async locale => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, locale, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    await sleep(200)
    const watch = harness.tools.find(tool => tool.name === 'sentinel_watch')!
    const list = harness.tools.find(tool => tool.name === 'sentinel_list')!
    const cancel = harness.tools.find(tool => tool.name === 'sentinel_cancel')!
    const render = (tool: typeof watch, value: unknown) => tool.output.render({}, value).map(block => block.text ?? '').join('')
    expect(render(list, await list.execute({}, {}))).toBe(locale === 'en' ? 'No active sentinel watches.' : '没有活跃的哨兵订阅。')
    const command = await watch.execute({ kind: 'command', target: 'printf ready', note: 'user note', max_fires: 2 }, {})
    expect(render(watch, command)).toContain(locale === 'en' ? 'probe every 30s' : '每 30s 探测')
    const args = { kind: 'webhook', target: '用户 CI', note: 'Проверь 部署 $& {id}', max_fires: 1 }
    const created = await watch.execute(args, {}) as { id: string }
    const receipt = render(watch, created)
    expect(receipt).toContain(locale === 'en' ? 'Sentinel watch' : '哨兵订阅')
    expect(receipt).toContain(args.target)
    expect(receipt).toContain(locale === 'en' ? 'Push URL: POST' : '推送地址: POST')
    expect(receipt).toContain(locale === 'en' ? 'resident dsh process' : '需常驻 dsh 进程')
    expect(render(list, await list.execute({}, {}))).toContain(locale === 'en' ? 'fired 0/1' : '触发 0/1')
    const missing = render(cancel, await cancel.execute({ id: 'watch-999' }, {}))
    expect(missing).toContain(locale === 'en' ? 'No active watch' : '没有名为')
    const cancelled = render(cancel, await cancel.execute({ id: 'watch-1' }, {}))
    expect(cancelled).toContain(locale === 'en' ? 'cancelled' : '已取消')
    const hook = harness.routes.find(route => route.path === HOOK_PATH)!
    const payload = '部署 готов $& {note}'
    await new Promise<void>(resolve => {
      const data: Array<(chunk?: unknown) => void> = []
      const ends: Array<(chunk?: unknown) => void> = []
      hook.handler({ method: 'POST', url: `${HOOK_PATH}?id=${created.id}&s=session-e2e`,
        on(event: string, callback: (chunk?: unknown) => void) { (event === 'data' ? data : ends).push(callback) },
      }, { writeHead() {}, end() { resolve() } })
      for (const listener of data) listener(payload)
      for (const listener of ends) listener()
    })
    await expect.poll(() => harness.followups.length).toBe(1)
    const body = harness.followups[0]!
    expect(body).toContain(args.note)
    expect(body).toContain(payload)
    expect(body).toContain(locale === 'en' ? 'External push received (webhook)' : '外部推送到达（webhook）')
    expect(body).toContain(locale === 'en' ? 'This was the final fire' : '最后一次触发')
    const stateRoute = harness.routes.find(route => route.path === STATE_PATH)!
    let stateBody = ''
    await stateRoute.handler({ url: STATE_PATH }, { writeHead() {}, end(body: string) { stateBody = body } })
    const state = JSON.parse(stateBody) as { recentFires: Array<{ trigger: unknown; after: string }> }
    expect(state.recentFires[0]?.trigger).toEqual({ kind: 'webhook' })
    expect(state.recentFires[0]?.after).toBe(payload)
  })

  it('selects dashboard locale from the host link, then the request, then server fallback', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, locale: 'zh' })
    const route = harness.routes.find(route => route.path === DASHBOARD_PATH)!
    const render = async (query: string, accept?: string) => {
      let body = ''
      await route.handler({ url: `${DASHBOARD_PATH}${query}`, headers: accept === undefined ? {} : { 'accept-language': accept } },
        { writeHead() {}, end(value: string) { body = value } })
      return body.split('<script>')[0]!
    }
    expect(await render('?lang=en', 'zh-CN')).toContain('<html lang="en">')
    expect(await render('?lang=zh', 'en-US')).toContain('<html lang="zh-CN">')
    expect(await render('', 'en-US,en;q=0.9')).toContain('<html lang="en">')
    expect(await render('', 'zh-TW')).toContain('<html lang="zh-CN">')
    expect(await render('', 'zh-CN;q=0,en-US;q=1')).toContain('<html lang="en">')
    expect(await render('', 'en;q=0.1,zh;q=1')).toContain('<html lang="zh-CN">')
    expect(await render('', 'fr,zh;q=0.9')).toContain('<html lang="zh-CN">')
    expect(await render('?lang=en', 'en;q=0,zh;q=1')).toContain('<html lang="en">')
    expect(await render('', 'ru-RU')).toContain('<html lang="en">')
    expect(await render('')).toContain('<html lang="zh-CN">')
    expect(await render('?lang=%3Cscript%3E')).toContain('<html lang="en">')
  })

  it('reports malformed legacy fire facts during sidecar loading without an unhandled render failure', async () => {
    await freshHome()
    const at = '2026-10-27T00:00:00.000Z'
    const rows = [
      {
        v: 1, sessionId: 'corrupt-session', change: {
          version: 1, change: 'created', subscription: {
            id: 'watch-1', spec: { kind: 'webhook', target: 'corrupt-event', intervalSeconds: 30 },
            note: 'preserve the persisted data', maxFires: 1, cooldownSeconds: 60, createdAt: at,
          },
        },
      },
      {
        v: 1, sessionId: 'corrupt-session', change: {
          version: 1, change: 'fired', id: 'watch-1', at,
          fact: { fireNumber: 1, summary: null, before: '', after: 'ready', probeMs: 0 },
        },
      },
    ]
    const original = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
    await writeFile(storePath(), original)
    const warnings: string[] = []
    const harness = makeHarness()
    harnesses.push(harness)
    harness.rootCtx['logger'] = { warn: (message: string) => { warnings.push(message) } }
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 50 })
    await expect.poll(() => warnings.some(message => message.includes('sidecar log load failed: fire fact must carry string summary, before, and after'))).toBe(true)
    expect(harness.followups).toEqual([])
    expect(await readFile(storePath(), 'utf8')).toBe(original)
    // Vitest also fails this test if startup leaves the old unhandled TypeError.
  })

  it('finishes an in-flight duty claim before disposal returns', async () => {
    const dir = await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never)
    for (const cleanup of harness.cleanups.splice(0)) await cleanup()
    await expect(readFile(join(dir, 'sentinel.lease'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps the duty lease in the runtime home when DSH_HOME changes', async () => {
    const original = await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 50 })
    await sleep(250)
    const other = await freshHome()
    await sleep(100)
    for (const cleanup of harness.cleanups.splice(0)) await cleanup()
    await expect(readFile(join(other, 'sentinel.lease'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(original, 'sentinel.lease'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('registers the webhook route as anonymous while leaving UI and control routes on host-required auth', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    const byPath = new Map(harness.routes.map(route => [route.path, route]))
    expect(byPath.get(HOOK_PATH)?.auth).toBe('anonymous')
    expect(byPath.get(STATE_PATH)?.auth).toBeUndefined()
    expect(byPath.get(DASHBOARD_PATH)?.auth).toBeUndefined()
    expect(byPath.get(CANCEL_PATH)?.auth).toBeUndefined()
    for (const [path, route] of byPath) {
      if (path !== HOOK_PATH) expect(route.auth).toBeUndefined()
    }
  })

  it.each(['preset', 'preset-via-service', 'reasoning', 'preset-free composition'] as const)('preserves %s when a watch resumes a dormant session', async (field) => {
    await freshHome()
    const harness = makeHarness(['session-e2e'], {
      ...(field === 'preset-free composition' ? {} : { savedPreset: 'historical-preset' }),
      ...(field === 'preset-via-service' ? { presetLookup: 'service' as const } : {}),
      reasoningEffort: 'high',
    })
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    await sleep(250)
    const tool = harness.tools.find(tool => tool.name === 'sentinel_watch')!
    await tool.execute({ kind: 'webhook', target: 'resume-test', note: 'resume saved composition', max_fires: 1 }, {})
    harness.live.clear()
    const hook = harness.routes.find(route => route.path === HOOK_PATH)!
    await new Promise<void>(resolve => {
      const data: Array<(chunk?: unknown) => void> = []
      const ends: Array<(chunk?: unknown) => void> = []
      void hook.handler({
        method: 'POST', url: `${HOOK_PATH}?id=watch-1&s=session-e2e`,
        on(event: string, callback: (chunk?: unknown) => void) { (event === 'data' ? data : ends).push(callback) },
      }, { writeHead() {}, end() { resolve() } })
      for (const listener of data) listener('ready')
      for (const listener of ends) listener()
    })
    await expect.poll(() => harness.followups.length).toBe(1)
    if (field === 'preset' || field === 'preset-via-service') {
      expect(harness.mountedPresets).toEqual(['historical-preset'])
      expect(harness.projectionStateOfCalls).toBe(field === 'preset-via-service' ? 0 : 1)
    }
    else {
      expect(harness.resumedOptions[0]).toEqual({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' })
      if (field === 'preset-free composition') expect(harness.mountedPresets).toEqual([])
    }
  })

  it('attaches to a root agent and skips subagents on a DSH 0.2.2-rc.2 host without agents.roots()', async () => {
    await freshHome()
    // `legacyRoots: false` is the 0.2.2-rc.2 registry shape: get() exists, roots() is gone.
    const harness = makeHarness([], { legacyRoots: false, headless: true })
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })

    // Root on 0.2.2-rc.2: the exact live registry entry, session.header.origin undefined.
    const root = harness.buildAgent('session-root', {})
    harness.live.set(root.id, root)
    harness.emit('agent/created', { agent: root })
    expect(harness.rootsCalls.count).toBe(0)
    const names = harness.tools.map(tool => tool.name)
    expect(names).toContain('sentinel_watch')
    expect(names).toContain('sentinel_list')
    expect(names).toContain('sentinel_cancel')

    // The fallback path must be functional, not just non-throwing.
    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    const created = await watchTool.execute({ kind: 'process', target: 'definitely-not-running-proc', note: '0.2.2-rc.2 host smoke', max_fires: 1 }, {}) as { id: string }
    expect(created.id).toBe('watch-1')
    const listTool = harness.tools.find(tool => tool.name === 'sentinel_list')
    if (listTool === undefined) throw new Error('list tool missing')
    const listed = await listTool.execute({}, {}) as { subscriptions: Array<{ id: string }> }
    expect(listed.subscriptions.map(sub => sub.id)).toContain('watch-1')

    // A delegated child (explicit origin "subagent") is live but not a root.
    const subagent = harness.buildAgent('session-subagent', { origin: 'subagent' })
    harness.live.set(subagent.id, subagent)
    const beforeSubagent = harness.tools.length
    harness.emit('agent/created', { agent: subagent })
    expect(harness.tools.length).toBe(beforeSubagent)

    // Durable lineage does not decide root-ness: an ordinary fork keeps
    // parentSession but is still a root; only subagent origin excludes it.
    const fork = harness.buildAgent('session-fork', { parentSession: 'session-root' })
    harness.live.set(fork.id, fork)
    const beforeFork = harness.tools.length
    harness.emit('agent/created', { agent: fork })
    const forkTools = harness.tools.slice(beforeFork).map(tool => tool.name)
    expect(forkTools).toContain('sentinel_watch')

    // Stale/non-live entries are not attached (exact live-instance identity).
    const ghost = harness.buildAgent('session-ghost', {})
    const beforeGhost = harness.tools.length
    harness.emit('agent/created', { agent: ghost })
    expect(harness.tools.length).toBe(beforeGhost)
  })

  it('keeps the agents.roots() classification on hosts that still expose it', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    expect(harness.rootsCalls.count).toBeGreaterThan(0)
    expect(harness.tools.map(tool => tool.name)).toContain('sentinel_watch')

    // Legacy semantics preserved: a live subagent is not in roots(), so it never attaches.
    const subagent = harness.buildAgent('session-subagent', { origin: 'subagent' })
    harness.live.set(subagent.id, subagent)
    const before = harness.tools.length
    harness.emit('agent/created', { agent: subagent })
    expect(harness.tools.length).toBe(before)
  })

  it('never turns a drifted host-API shape into an agent/created session-creation failure', async () => {
    await freshHome()
    const harness = makeHarness([], { legacyRoots: false, headless: true })
    harnesses.push(harness)
    const warnings: string[] = []
    harness.rootCtx['logger'] = { warn: (message: string) => { warnings.push(message) } }
    // Future drift: neither roots() nor get() can establish root-ness.
    delete (harness.rootCtx['agents'] as Record<string, unknown>)['get']
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })

    expect(() => harness.emit('agent/created', { agent: harness.agent })).not.toThrow()
    expect(harness.tools.length).toBe(0)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('cannot verify root agents')

    // A malformed payload is inert too, and the warning does not repeat.
    expect(() => harness.emit('agent/created', {})).not.toThrow()
    expect(() => harness.emit('agent/created', { agent: harness.agent })).not.toThrow()
    expect(warnings).toHaveLength(1)
  })

  it('registers the tools, records sidecar changes, probes, and wakes the agent', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never)
    expect(harness.routes.some(route => route.path === STATE_PATH)).toBe(true)

    harness.emit('agent/created', { agent: harness.agent })
    const names = harness.tools.map(tool => (tool as { name: string }).name)
    expect(names).toContain('sentinel_watch')
    expect(names).toContain('sentinel_list')
    expect(names).toContain('sentinel_cancel')

    const dir = await mkdtemp(join(tmpdir(), 'sentinel-e2e-'))
    dirs.push(dir)
    const flag = join(dir, 'flag.txt')

    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    const created = await watchTool.execute({
      kind: 'file',
      target: flag,
      interval_seconds: 5,
      note: '触发后继续部署流程：build → env → systemd',
      max_fires: 1,
    }, {}) as { id: string }
    expect(created.id).toBe('watch-1')

    const createdRows = (await storeLines()).filter(row => row.change.change === 'created')
    expect(createdRows.length).toBe(1)
    expect(createdRows[0]?.sessionId).toBe('session-e2e')

    // Baseline probe happens within one heartbeat; then create the file and
    // wait past the probe interval for the transition to fire.
    await sleep(6500)
    await writeFile(flag, 'INSTALL-OK\n')
    await sleep(11_000)

    const fired = (await storeLines()).filter(row => row.change.change === 'fired')
    expect(fired.length).toBe(1)

    expect(harness.followups.length).toBe(1)
    const wakeup = harness.followups[0] ?? ''
    expect(wakeup).toContain('watch-1')
    expect(wakeup).toContain('触发后继续部署流程')
    expect(wakeup).toContain('This was the final fire')
    // Attribution contract: the wakeup declares the plugin's own source kind,
    // never the catch-all `plugin` kind that DSH 0.1.7 removed, and carries the
    // fired watch id structurally so listeners never parse the title.
    expect(harness.sources[0]).toEqual({ kind: 'sentinel', watchIds: ['watch-1'] })
  }, 30_000)

  it('folds durable subscriptions back to life across a server restart', async () => {
    await freshHome()
    const first = makeHarness()
    harnesses.push(first)
    apply(first.rootCtx as never)
    first.emit('agent/created', { agent: first.agent })
    const watchTool = first.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    await watchTool.execute({
      kind: 'process',
      target: 'definitely-not-running-proc',
      note: 'restart resilience check',
      max_fires: 3,
    }, {})
    for (const cleanup of first.cleanups.splice(0, first.cleanups.length)) await cleanup()

    // Same DSH_HOME, fresh process: the sidecar log is the only carrier.
    const second = makeHarness()
    harnesses.push(second)
    apply(second.rootCtx as never)
    await sleep(200)
    second.emit('agent/created', { agent: second.agent })
    const listTool = second.tools.find(tool => tool.name === 'sentinel_list')
    if (listTool === undefined) throw new Error('list tool missing')
    const listed = await listTool.execute({}, {}) as { subscriptions: Array<{ id: string }> }
    expect(listed.subscriptions.map(sub => sub.id)).toContain('watch-1')
  })

  it('compacts a history-heavy sidecar at boot without losing fire budget', async () => {
    await freshHome()
    const sid = 'session-e2e'
    const rows: string[] = []
    const push = (change: unknown): void => {
      rows.push(JSON.stringify({ v: 1, sessionId: sid, change }))
    }
    push({
      version: 1, change: 'created',
      subscription: {
        id: 'watch-9', spec: { kind: 'process', target: 'never-running-proc', intervalSeconds: 30 },
        note: 'compaction survivor', maxFires: 5, cooldownSeconds: 60, createdAt: '2026-08-13T00:00:00.000Z',
      },
    })
    push({ version: 1, change: 'fired', id: 'watch-9', at: '2026-08-13T01:00:00.000Z', fact: { fireNumber: 1, summary: 's', before: '', after: 'x', probeMs: 1 } })
    push({ version: 1, change: 'delivered', at: '2026-08-13T01:30:00.000Z' })
    push({ version: 1, change: 'fired', id: 'watch-9', at: '2026-08-13T02:00:00.000Z', fact: { fireNumber: 2, summary: 's', before: '', after: 'x', probeMs: 1 } })
    push({ version: 1, change: 'delivered', at: '2026-08-13T02:30:00.000Z' })
    for (let index = 0; index < 20; index += 1) {
      const id = `watch-c${String(index)}`
      push({
        version: 1, change: 'created',
        subscription: {
          id, spec: { kind: 'process', target: 'gone', intervalSeconds: 30 },
          note: 'cancelled history', maxFires: 1, cooldownSeconds: 60, createdAt: '2026-08-13T00:00:00.000Z',
        },
      })
      push({ version: 1, change: 'cancelled', id, at: '2026-08-13T03:00:00.000Z', reason: 'agent' })
    }
    await writeFile(storePath(), `${rows.join('\n')}\n`)

    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never)
    await sleep(400)
    harness.emit('agent/created', { agent: harness.agent })

    const compacted = await storeLines()
    // The rewrite lands first; the survivor's first probe may append one baseline row.
    expect(compacted.length).toBeLessThanOrEqual(2)
    expect(compacted[0]?.change.change).toBe('compacted')
    const listTool = harness.tools.find(tool => tool.name === 'sentinel_list')
    if (listTool === undefined) throw new Error('list tool missing')
    const listed = await listTool.execute({}, {}) as { subscriptions: Array<{ id: string; fireCount: number }> }
    expect(listed.subscriptions.map(sub => sub.id)).toContain('watch-9')
    expect(listed.subscriptions.find(sub => sub.id === 'watch-9')?.fireCount).toBe(2)
  })

  it('watches a dormant session server-side and resumes it to deliver the fire', async () => {
    await freshHome()
    const first = makeHarness()
    harnesses.push(first)
    apply(first.rootCtx as never)
    first.emit('agent/created', { agent: first.agent })

    const dir = await mkdtemp(join(tmpdir(), 'sentinel-dormant-'))
    dirs.push(dir)
    const flag = join(dir, 'release.txt')

    const watchTool = first.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    await watchTool.execute({
      kind: 'file',
      target: flag,
      pattern: 'READY',
      interval_seconds: 3600,
      note: '休眠期间的变化必须补触发',
      max_fires: 1,
    }, {})

    // Wait for the immediate first probe to persist the absent baseline.
    await sleep(300)
    expect((await storeLines()).filter(row => row.change.change === 'baseline').length).toBe(1)

    // Server restart with NO live agent: the session is fully dormant.
    for (const cleanup of first.cleanups.splice(0, first.cleanups.length)) await cleanup()
    const second = makeHarness(['session-e2e'])
    harnesses.push(second)
    second.live.clear()
    apply(second.rootCtx as never)

    // Boot fold arms the file watch; the dormant-era write must late-fire.
    await sleep(400)
    await writeFile(flag, 'RELEASE READY\n')
    await sleep(1600)

    expect(second.resumeCalls).toEqual(['session-e2e'])
    const fired = (await storeLines()).filter(row => row.change.change === 'fired')
    expect(fired.length).toBe(1)
    const observed = (fired[0]?.change as { observed?: { state: string } }).observed
    expect(observed?.state).toContain('exists')

    expect(second.followups.length).toBe(1)
    const wakeup = second.followups[0] ?? ''
    expect(wakeup).toContain('watch-1')
    expect(wakeup).toContain('休眠期间的变化必须补触发')
    expect(wakeup).toContain('READY')
  }, 15_000)

  it('fires a file watch via inotify push far below the probe interval', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never)
    harness.emit('agent/created', { agent: harness.agent })

    const dir = await mkdtemp(join(tmpdir(), 'sentinel-push-'))
    dirs.push(dir)
    const flag = join(dir, 'push.txt')

    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    await watchTool.execute({
      kind: 'file',
      target: flag,
      pattern: 'DONE',
      interval_seconds: 3600,
      note: 'push 通道必须秒级反应',
      max_fires: 1,
    }, {})

    // Let the baseline probe land, then write and expect a sub-second push fire
    // even though the polling interval is one hour.
    await sleep(500)
    await writeFile(flag, 'DONE\n')
    await sleep(2000)

    expect((await storeLines()).filter(row => row.change.change === 'fired').length).toBe(1)
    expect(harness.followups.length).toBe(1)
  }, 10_000)

  it('fires a webhook watch through the hook route, honoring the pattern', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never)
    harness.emit('agent/created', { agent: harness.agent })
    await sleep(400)

    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    const created = await watchTool.execute({
      kind: 'webhook',
      target: 'ci-pipeline',
      pattern: 'status=success',
      note: 'CI 成功后继续发布',
      max_fires: 2,
      cooldown_seconds: 0,
    }, {}) as { hookPath?: string }
    expect(created.hookPath).toBe(`http://localhost:3080${HOOK_PATH}?id=watch-1&s=session-e2e`)

    const hook = harness.routes.find(route => route.path === HOOK_PATH)
    if (hook === undefined) throw new Error('hook route missing')

    const call = async (payload: string, query = 'id=watch-1&s=session-e2e'): Promise<{ status: number; body: string }> => {
      return new Promise(resolve => {
        const dataListeners: Array<(chunk?: unknown) => void> = []
        const endListeners: Array<() => void> = []
        const req = {
          url: `${HOOK_PATH}?${query}`,
          method: 'POST',
          on(event: 'data' | 'end', callback: (chunk?: unknown) => void) {
            if (event === 'data') dataListeners.push(callback)
            else endListeners.push(callback as () => void)
          },
        }
        let status = 0
        const res = {
          writeHead(code: number) { status = code },
          end(body: string) { resolve({ status, body }) },
        }
        void hook.handler(req, res)
        for (const listener of dataListeners) listener(payload)
        for (const listener of endListeners) listener()
      })
    }

    const rejected = await call('status=failed')
    expect(rejected.status).toBe(202)

    const accepted = await call('status=success build=42')
    expect(accepted.status).toBe(200)
    await sleep(100)

    expect(harness.followups.length).toBe(1)
    expect(harness.followups[0]).toContain('status=success build=42')
  }, 10_000)

  it.each([false, true])('registers webhook watches in a real Cordis context (headless: %s)', async headless => {
    await freshHome()
    const harness = makeHarness([], { headless })
    harnesses.push(harness)
    const ctx = new Context()
    harness.cleanups.push(() => ctx.fiber.dispose())
    for (const service of inject) ctx.provide(service, harness.rootCtx[service])
    if (!headless) {
      const server = ctx.plugin((sctx) => {
        sctx.provide('webServer', { ...harness.rootCtx['webServer'] as object, port: 45678 })
      })
      await server.inertia
    }
    const fiber = ctx.plugin({ inject, apply: sctx => apply(sctx as unknown as Parameters<typeof apply>[0]) })
    await fiber.inertia
    expect(fiber.state).toBe(2)
    // 真实 Proxy 禁止插件从未声明注入的上下文直接访问 webServer。
    expect(() => (fiber.ctx as unknown as { webServer: unknown }).webServer)
      .toThrow('cannot get property "webServer" without inject')
    ctx.emit('agent/created', { agent: harness.agent } as never)

    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    const created = await watchTool.execute({ kind: 'webhook', target: 'ci-pipeline', note: 'regression #17', max_fires: 1 }, {}) as { hookPath?: string }
    const path = `${HOOK_PATH}?id=watch-1&s=session-e2e`
    expect(created.hookPath).toBe(headless ? path : `http://localhost:45678${path}`)
    expect(harness.routes.some(route => route.path === HOOK_PATH)).toBe(!headless)
  })

  it('fires a session watch on the target session\'s turn/end, honoring the reason pattern', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    await sleep(300)

    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    const created = await watchTool.execute({
      kind: 'session',
      target: 'session-other',
      pattern: '^completed$',
      note: '上一棒已完成，轮到你处理',
      max_fires: 1,
      cooldown_seconds: 0,
    }, {}) as { id: string; kind: string; target: string; intervalSeconds: number }
    expect(created).toMatchObject({ kind: 'session', target: 'session-other' })
    const receipt = watchTool.output.render({}, created).map(block => block.text ?? '').join('')
    expect(receipt).toContain('session-other')
    expect(receipt).toContain('no probing')

    const stateRoute = harness.routes.find(route => route.path === STATE_PATH)
    if (stateRoute === undefined) throw new Error('state route missing')
    const readState = async () => {
      let body = ''
      await stateRoute.handler({ url: STATE_PATH }, { writeHead() {}, end(value: string) { body = value } })
      return JSON.parse(body) as {
        watches: Array<{ kind: string; target: string; lastState?: string; lastProbeAt?: number; nextDueAt?: number }>
        recentFires: Array<{ trigger: unknown; after: string }>
      }
    }
    const initial = await readState()
    expect(initial.watches).toHaveLength(1)
    expect(initial.watches[0]).toMatchObject({ kind: 'session', target: 'session-other', lastState: 'awaiting turn end' })
    // Push-only: no heartbeat probe ever touches a session watch.
    expect(initial.watches[0]?.lastProbeAt).toBeUndefined()

    // Non-matching reasons, other event types and other target sessions stay silent.
    harness.emit('session/event', { id: 'session-other' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } })
    harness.emit('session/event', { id: 'session-other' }, { type: 'step/end', data: { turn: 1, step: 1 } })
    harness.emit('session/event', { id: 'session-elsewhere' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    harness.emit('session/event', { id: 'session-other' }, { type: 'turn/end', data: { turn: 2 } })
    await sleep(200)
    expect(harness.followups.length).toBe(0)

    harness.emit('session/event', { id: 'session-other' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await expect.poll(() => harness.followups.length).toBe(1)
    const body = harness.followups[0]!
    expect(body).toContain('上一棒已完成，轮到你处理')
    expect(body).toContain('session-other')
    expect(body).toContain('Session session-other ended turn 2 (completed)')
    expect(body).toContain('This was the final fire')

    const final = await readState()
    expect(final.watches).toHaveLength(0)
    expect(final.recentFires[0]?.trigger).toEqual({ kind: 'session', sessionId: 'session-other', turn: 2, reason: 'completed' })
    expect(final.recentFires[0]?.after).toBe('{"kind":"completed"}')
  }, 15_000)

  it('fires a session watch on any turn end when no pattern is given', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    await sleep(300)

    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    await watchTool.execute({
      kind: 'session',
      target: 'session-other',
      note: '任何回合结束都叫醒我',
      max_fires: 2,
      cooldown_seconds: 0,
    }, {})

    harness.emit('session/event', { id: 'session-other' }, { type: 'turn/end', data: { turn: 4, reason: { kind: 'aborted', reason: { kind: 'timeout' } } } })
    await expect.poll(() => harness.followups.length).toBe(1)
    expect(harness.followups[0]).toContain('Session session-other ended turn 4 (aborted)')
    expect(harness.followups[0]).toContain('任何回合结束都叫醒我')
  }, 15_000)

  it('honors cooldown for session fires', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    await sleep(300)

    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    await watchTool.execute({
      kind: 'session', target: 'session-other', note: 'cooldown smoke', max_fires: 3, cooldown_seconds: 3600,
    }, {})

    harness.emit('session/event', { id: 'session-other' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    await expect.poll(() => harness.followups.length).toBe(1)
    harness.emit('session/event', { id: 'session-other' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
    await sleep(300)
    expect(harness.followups.length).toBe(1)
    expect((await storeLines()).filter(row => row.change.change === 'fired')).toHaveLength(1)
  }, 15_000)

  it('buffers a matching turn/end that arrives while the sidecar fold is still loading', async () => {
    await freshHome()
    const first = makeHarness()
    harnesses.push(first)
    apply(first.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    first.emit('agent/created', { agent: first.agent })
    await sleep(300)
    const firstWatchTool = first.tools.find(tool => tool.name === 'sentinel_watch')
    if (firstWatchTool === undefined) throw new Error('watch tool missing')
    await firstWatchTool.execute({
      kind: 'session', target: 'session-other', note: 'boot-window chain', max_fires: 1,
    }, {})
    // Stop this runtime; the sidecar keeps the watch for the next process.
    for (const cleanup of first.cleanups.splice(0, first.cleanups.length)) await cleanup()

    const second = makeHarness()
    harnesses.push(second)
    apply(second.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    second.emit('agent/created', { agent: second.agent })
    // Arrives before claimDuty/loadPersisted completes: it must be buffered
    // and replayed against the folded watch set instead of hitting an empty one.
    second.emit('session/event', { id: 'session-other' }, { type: 'turn/end', data: { turn: 7, reason: { kind: 'completed' } } })
    await expect.poll(() => second.followups.length, { timeout: 5000 }).toBe(1)
    expect(second.followups[0]).toContain('boot-window chain')
    expect(second.followups[0]).toContain('Session session-other ended turn 7 (completed)')
  }, 15_000)

  it('scopes webhook hook URLs per session: identical watch ids never cross-fire', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never)
    harness.emit('agent/created', { agent: harness.agent })
    await sleep(300)

    const toolA = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (toolA === undefined) throw new Error('watch tool missing')
    const createdA = await toolA.execute({
      kind: 'webhook',
      target: 'ci-a',
      note: 'A 的钩子',
      max_fires: 3,
      cooldown_seconds: 0,
    }, {}) as { id: string; hookPath?: string }
    expect(createdA.hookPath).toContain('s=session-e2e')

    // Second live session in the same runtime: its watch counter also starts at watch-1.
    const followupsB: string[] = []
    const agentB = {
      id: 'session-b',
      status: 'idle',
      followup(message: unknown) {
        const blocks = (message as { content?: Array<{ text?: string }> }).content ?? []
        followupsB.push(blocks.map(block => block.text ?? '').join(''))
      },
      ctx: {
        effect(body: () => () => void) {
          const cleanup = body()
          harness.cleanups.push(cleanup)
          return cleanup
        },
        on: () => () => {},
        tools: {
          register(definition: unknown) {
            ;(harness.tools as unknown[]).push(definition)
            return () => {}
          },
        },
      },
    }
    harness.live.set('session-b', agentB as never)
    harness.emit('agent/created', { agent: agentB })
    const watchTools = harness.tools.filter(tool => tool.name === 'sentinel_watch')
    const toolB = watchTools[watchTools.length - 1]
    if (toolB === undefined) throw new Error('second watch tool missing')
    const createdB = await toolB.execute({
      kind: 'webhook',
      target: 'ci-b',
      note: 'B 的钩子',
      max_fires: 3,
      cooldown_seconds: 0,
    }, {}) as { id: string; hookPath?: string }
    expect(createdB.id).toBe('watch-1')
    expect(createdB.hookPath).toContain('s=session-b')

    const hook = harness.routes.find(route => route.path === HOOK_PATH)
    if (hook === undefined) throw new Error('hook route missing')
    const post = async (query: string, payload: string): Promise<number> => {
      return new Promise(resolve => {
        const dataListeners: Array<(chunk?: unknown) => void> = []
        const endListeners: Array<() => void> = []
        const req = {
          url: `${HOOK_PATH}?${query}`,
          method: 'POST',
          on(event: 'data' | 'end', callback: (chunk?: unknown) => void) {
            if (event === 'data') dataListeners.push(callback)
            else endListeners.push(callback as () => void)
          },
        }
        let status = 0
        const res = {
          writeHead(code: number) { status = code },
          end() { resolve(status) },
        }
        void hook.handler(req, res)
        for (const listener of dataListeners) listener(payload)
        for (const listener of endListeners) listener()
      })
    }

    // Session-qualified push wakes only B, never A.
    expect(await post('id=watch-1&s=session-b', 'push for b')).toBe(200)
    await sleep(150)
    expect(harness.followups.length).toBe(0)
    expect(followupsB.length).toBe(1)
    expect(followupsB[0]).toContain('B 的钩子')

    // Qualifier-less URLs (baked into external systems before the fix) still
    // resolve deterministically to the first matching webhook watch: A.
    expect(await post('id=watch-1', 'legacy push for a')).toBe(200)
    await sleep(150)
    expect(harness.followups.length).toBe(1)
    expect(harness.followups[0]).toContain('A 的钩子')

    // A session qualifier that matches nothing must not leak across sessions.
    expect(await post('id=watch-1&s=session-nobody', 'stray push')).toBe(404)
  }, 10_000)

  it('fences browser-marked cross-site and rebound requests away from the routes', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never)
    harness.emit('agent/created', { agent: harness.agent })
    await sleep(300)

    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    await watchTool.execute({
      kind: 'webhook',
      target: 'ci-fence',
      note: '栅栏验证',
      max_fires: 5,
      cooldown_seconds: 0,
    }, {})

    const hook = harness.routes.find(route => route.path === HOOK_PATH)
    if (hook === undefined) throw new Error('hook route missing')
    const post = async (headers: Record<string, string>): Promise<number> => {
      return new Promise(resolve => {
        const endListeners: Array<() => void> = []
        const dataListeners: Array<(chunk?: unknown) => void> = []
        const req = {
          url: `${HOOK_PATH}?id=watch-1&s=session-e2e`,
          method: 'POST',
          headers,
          on(event: 'data' | 'end', callback: (chunk?: unknown) => void) {
            if (event === 'data') dataListeners.push(callback)
            else endListeners.push(callback as () => void)
          },
        }
        let status = 0
        const res = { writeHead(code: number) { status = code }, end() { resolve(status) } }
        void hook.handler(req, res)
        for (const listener of dataListeners) listener('push')
        for (const listener of endListeners) listener()
      })
    }
    // Drive-by webpage: cross-site marker.
    expect(await post({ 'sec-fetch-site': 'cross-site', origin: 'http://evil.example' })).toBe(403)
    // DNS rebinding: Origin matches Host, but the authority is a DNS name.
    expect(await post({ origin: 'http://evil.example:3080', host: 'evil.example:3080', 'sec-fetch-site': 'same-origin' })).toBe(403)
    // Same-origin browser request from the dashboard: allowed.
    expect(await post({ origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080', 'sec-fetch-site': 'same-origin' })).toBe(200)
    // Headerless clients (curl, CI): allowed.
    expect(await post({})).toBe(200)

    const stateRoute = harness.routes.find(route => route.path === STATE_PATH)
    if (stateRoute === undefined) throw new Error('state route missing')
    const getState = async (headers: Record<string, string>): Promise<number> => {
      return new Promise(resolve => {
        const req = { url: STATE_PATH, method: 'GET', headers, on: () => {} }
        let status = 0
        const res = { writeHead(code: number) { status = code }, end() { resolve(status) } }
        void stateRoute.handler(req, res)
      })
    }
    expect(await getState({ host: 'evil.example:3080', 'sec-fetch-site': 'same-origin' })).toBe(403)
    expect(await getState({})).toBe(200)
  }, 10_000)

  it('cancels manually through the route and surfaces pending wakeups', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never)
    harness.emit('agent/created', { agent: harness.agent })
    await sleep(300)

    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    await watchTool.execute({
      kind: 'webhook',
      target: 'ci-manual',
      note: '手动取消验证',
      max_fires: 3,
      cooldown_seconds: 0,
    }, {})

    // The session goes dormant: the next fire cannot deliver and queues as pending.
    harness.live.delete('session-e2e')
    const hook = harness.routes.find(route => route.path === HOOK_PATH)
    if (hook === undefined) throw new Error('hook route missing')
    const fire = async (): Promise<number> => {
      return new Promise(resolve => {
        const endListeners: Array<() => void> = []
        const dataListeners: Array<(chunk?: unknown) => void> = []
        const req = {
          url: `${HOOK_PATH}?id=watch-1&s=session-e2e`,
          method: 'POST',
          on(event: 'data' | 'end', callback: (chunk?: unknown) => void) {
            if (event === 'data') dataListeners.push(callback)
            else endListeners.push(callback as () => void)
          },
        }
        let status = 0
        const res = { writeHead(code: number) { status = code }, end() { resolve(status) } }
        void hook.handler(req, res)
        for (const listener of dataListeners) listener('push')
        for (const listener of endListeners) listener()
      })
    }
    expect(await fire()).toBe(200)
    await sleep(200)

    const stateRoute = harness.routes.find(route => route.path === STATE_PATH)
    if (stateRoute === undefined) throw new Error('state route missing')
    const readState = async (query: string): Promise<{ watches: Array<{ id: string; pendingWakeups?: number }> }> => {
      return new Promise(resolve => {
        const req = {
          url: query === '' ? STATE_PATH : `${STATE_PATH}?${query}`,
          method: 'GET',
          on: (_event: string, _callback: (chunk?: unknown) => void) => {},
        }
        const res = {
          writeHead: () => {},
          end(body: string) { resolve(JSON.parse(body)) },
        }
        void stateRoute.handler(req, res)
      })
    }
    const state = await readState('sessionId=session-e2e')
    expect(state.watches).toHaveLength(1)
    expect(state.watches[0]?.pendingWakeups).toBe(1)

    const cancelRoute = harness.routes.find(route => route.path === CANCEL_PATH)
    if (cancelRoute === undefined) throw new Error('cancel route missing')
    const postCancel = async (query: string): Promise<{ status: number; body: string }> => {
      return new Promise(resolve => {
        const req = {
          url: `${CANCEL_PATH}?${query}`,
          method: 'POST',
          on: (_event: string, _callback: (chunk?: unknown) => void) => {},
        }
        let status = 0
        const res = {
          writeHead(code: number) { status = code },
          end(body: string) { resolve({ status, body }) },
        }
        void cancelRoute.handler(req, res)
      })
    }
    expect((await postCancel('sessionId=session-e2e')).status).toBe(400)
    expect((await postCancel('sessionId=session-e2e&id=watch-99')).status).toBe(404)
    const cancelled = await postCancel('sessionId=session-e2e&id=watch-1')
    expect(cancelled.status).toBe(200)
    expect(cancelled.body).toContain('"cancelled":true')
    await sleep(100)

    expect((await readState('')).watches).toHaveLength(0)
    const rows = (await storeLines()) as Array<{ sessionId: string; change: { change: string; reason?: string } }>
    const cancelledRows = rows.filter(row => row.change.change === 'cancelled')
    expect(cancelledRows).toHaveLength(1)
    expect(cancelledRows[0]?.change.reason).toBe('user')
  }, 10_000)

  it('activates in a headless profile: no routes, but runtime and tools work', async () => {
    await freshHome()
    const harness = makeHarness([], { headless: true })
    harnesses.push(harness)
    apply(harness.rootCtx as never)
    expect(harness.routes.length).toBe(0)

    harness.emit('agent/created', { agent: harness.agent })
    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    const created = await watchTool.execute({
      kind: 'process',
      target: 'definitely-not-running-proc',
      note: 'headless smoke',
      max_fires: 1,
    }, {}) as { id: string }
    expect(created.id).toBe('watch-1')

    const listTool = harness.tools.find(tool => tool.name === 'sentinel_list')
    if (listTool === undefined) throw new Error('list tool missing')
    const listed = await listTool.execute({}, {}) as { subscriptions: Array<{ id: string }> }
    expect(listed.subscriptions.map(sub => sub.id)).toContain('watch-1')
  })

  it('honors a tighter maxSubscriptionsPerSession from config', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, maxSubscriptionsPerSession: 1 })
    harness.emit('agent/created', { agent: harness.agent })
    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    await watchTool.execute({ kind: 'process', target: 'first-proc', note: 'config smoke', max_fires: 1 }, {})
    await expect(watchTool.execute({ kind: 'process', target: 'second-proc', note: 'over the cap', max_fires: 1 }, {}))
      .rejects.toThrow('subscription limit reached (1)')
  })

  it('requeues a fired-but-undelivered wakeup across a crash restart', async () => {
    await freshHome()
    // First process: register the watch, let it fire while the agent is busy
    // (delivery blocked), then "crash" — the sidecar has the fired row, the
    // in-memory wakeup queue is gone.
    const first = makeHarness()
    harnesses.push(first)
    apply(first.rootCtx as never)
    first.emit('agent/created', { agent: first.agent })
    first.agent.status = 'busy'

    const dir = await mkdtemp(join(tmpdir(), 'sentinel-crash-'))
    dirs.push(dir)
    const flag = join(dir, 'flag.txt')
    const watchTool = first.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    await watchTool.execute({ kind: 'file', target: flag, interval_seconds: 5, note: 'crash window recovery', max_fires: 1 }, {})
    await sleep(1000)
    await writeFile(flag, 'deploy ready')
    await sleep(7000)
    expect(first.followups.length).toBe(0)
    for (const cleanup of first.cleanups.splice(0, first.cleanups.length)) await cleanup()

    // Second process, same DSH_HOME: boot requeues the fire and delivers it.
    const second = makeHarness(['session-e2e'])
    harnesses.push(second)
    apply(second.rootCtx as never)
    second.emit('agent/created', { agent: second.agent })
    await sleep(7000)
    expect(second.followups.length).toBe(1)
    expect(second.followups[0]).toContain('[dsh-sentinel] Watch watch-1 fired')
    // The requeued wakeup restores its batch id from the fired sidecar rows.
    expect(second.sources[0]).toEqual({ kind: 'sentinel', watchIds: ['watch-1'] })

    // Delivery wrote its watermark: no third delivery of the same fire.
    const lines = await storeLines()
    expect(lines.some(line => line.change.change === 'delivered')).toBe(true)
  }, 30_000)

  it('runs one duty owner per DSH_HOME: passive instance defers, then takes over', async () => {
    await freshHome()
    // The owner renews its lease at each heartbeat, so the lease TTL must be
    // comfortably larger than the heartbeat: with TTL < heartbeat every cycle
    // leaves a stale window where a passive instance can legitimately take
    // over, making this assertion racy under load (observed on the 0.13.2
    // baseline too).
    const cfg = { ...DEFAULT_CONFIG, heartbeatMs: 200, dutyLeaseTtlMs: 2500 }

    // Owner claims the duty lease first.
    const owner = makeHarness()
    harnesses.push(owner)
    apply(owner.rootCtx as never, cfg)
    await sleep(700)

    // Second instance on the same DSH_HOME: passive — its tools work and
    // writes persist, but probing and delivery belong to the owner (which
    // adopts the new rows through the heartbeat store sync).
    const passive = makeHarness()
    harnesses.push(passive)
    apply(passive.rootCtx as never, cfg)
    passive.emit('agent/created', { agent: passive.agent })
    await sleep(300)
    const watchTool = passive.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    const leaseDir = await mkdtemp(join(tmpdir(), 'sentinel-lease-live-'))
    dirs.push(leaseDir)
    const leaseFlag = join(leaseDir, 'flag.txt')
    await watchTool.execute({ kind: 'file', target: leaseFlag, interval_seconds: 5, note: 'passive defers', max_fires: 1 }, {})
    await sleep(1500)
    await writeFile(leaseFlag, 'owner should deliver this')
    await sleep(2500)
    expect(passive.followups.length).toBe(0)
    expect(owner.followups.length).toBe(1)

    // Owner exits (lease released): the passive instance takes over within a
    // heartbeat and now probes and delivers itself.
    for (const cleanup of owner.cleanups.splice(0, owner.cleanups.length)) await cleanup()
    await sleep(1000)
    const dir = await mkdtemp(join(tmpdir(), 'sentinel-lease-'))
    dirs.push(dir)
    const flag = join(dir, 'flag.txt')
    await watchTool.execute({ kind: 'file', target: flag, interval_seconds: 5, note: 'takeover', max_fires: 1 }, {})
    await sleep(1200)
    await writeFile(flag, 'took over')
    await sleep(1500)
    expect(passive.followups.length).toBe(1)
    expect(passive.followups[0]).toContain('Watch watch-2 fired')
  }, 25_000)

  it('fans fires out to the optional notify webhook', async () => {
    await freshHome()
    const received: Array<Record<string, unknown>> = []
    const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
      let data = ''
      req.on('data', (chunk: Buffer) => { data += chunk.toString() })
      req.on('end', () => {
        try { received.push(JSON.parse(data) as Record<string, unknown>) } catch { /* not for us */ }
        res.writeHead(204)
        res.end()
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as { port: number }

    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 500, notifyWebhookUrl: `http://127.0.0.1:${String(port)}/hook` })
    harness.cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    harness.emit('agent/created', { agent: harness.agent })
    await sleep(400)

    const dir = await mkdtemp(join(tmpdir(), 'sentinel-notify-'))
    dirs.push(dir)
    const flag = join(dir, 'flag.txt')
    const watchTool = harness.tools.find(tool => tool.name === 'sentinel_watch')
    if (watchTool === undefined) throw new Error('watch tool missing')
    await watchTool.execute({ kind: 'file', target: flag, interval_seconds: 5, note: 'notify fanout', max_fires: 1 }, {})
    await expect.poll(async () => (await storeLines()).filter(row => row.change.change === 'baseline').length).toBe(1)
    await writeFile(flag, 'go')
    await expect.poll(() => received.length, { timeout: 5000 }).toBe(1)
    expect(received[0]?.['event']).toBe('fired')
    expect(received[0]?.['id']).toBe('watch-1')
    expect(received[0]?.['summary']).toContain('Snapshot changed')
    expect(received[0]?.['trigger']).toEqual({ kind: 'change' })
  }, 20_000)

  /** POST one payload through a harness's webhook route; resolves with the HTTP status. */
  async function pushHook(harness: ReturnType<typeof makeHarness>, payload: string, id = 'watch-1'): Promise<number> {
    const hook = harness.routes.find(route => route.path === HOOK_PATH)
    if (hook === undefined) throw new Error('hook route missing')
    return await new Promise<number>(resolve => {
      const dataListeners: Array<(chunk?: unknown) => void> = []
      const endListeners: Array<() => void> = []
      let status = 0
      void hook.handler({
        url: `${HOOK_PATH}?id=${id}&s=session-e2e`,
        method: 'POST',
        on(event: 'data' | 'end', callback: (chunk?: unknown) => void) {
          if (event === 'data') dataListeners.push(callback)
          else endListeners.push(callback as () => void)
        },
      }, {
        writeHead(code: number) { status = code },
        end() { resolve(status) },
      })
      for (const listener of dataListeners) listener(payload)
      for (const listener of endListeners) listener()
    })
  }

  function tool(harness: ReturnType<typeof makeHarness>, name: string): { execute: (args: unknown, exec: unknown) => Promise<unknown>; output: { render(args: unknown, value: unknown): Array<{ type: string; text?: string }> } } {
    const found = harness.tools.find(candidate => candidate.name === name)
    if (found === undefined) throw new Error(`${name} tool missing`)
    return found
  }

  it('batches queued fires into one wakeup whose source names every watch id, deduped in queue order', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    const watchTool = tool(harness, 'sentinel_watch')

    // A busy agent turns fires into a queue instead of separate wakeups. Fire
    // watch-2 first, then watch-1 twice: the batch must list queue order and
    // name the repeated watch once.
    harness.agent.status = 'busy'
    await watchTool.execute({
      kind: 'webhook', target: 'ci-a', note: 'first watch body', max_fires: 3, cooldown_seconds: 0,
    }, {})
    await watchTool.execute({
      kind: 'webhook', target: 'ci-b', note: 'second watch body', max_fires: 1,
    }, {})
    expect(await pushHook(harness, 'payload-b', 'watch-2')).toBe(200)
    expect(await pushHook(harness, 'payload-a1', 'watch-1')).toBe(200)
    expect(await pushHook(harness, 'payload-a2', 'watch-1')).toBe(200)
    expect(harness.followups.length).toBe(0)

    // One idle edge flushes the whole queue as a single message.
    harness.agent.status = 'idle'
    await expect.poll(() => harness.followups.length, { timeout: 3000 }).toBe(1)
    const body = harness.followups[0] ?? ''
    expect(body).toContain('first watch body')
    expect(body).toContain('second watch body')
    // Three fires (watch-1 twice, watch-2 once) share the one message text.
    expect(body.match(/first watch body/g)).toHaveLength(2)
    expect(body.match(/second watch body/g)).toHaveLength(1)
    // Deduped, queue order: watch-2 fired before watch-1, and watch-1's second
    // fire does not repeat its id.
    expect(harness.sources).toEqual([{ kind: 'sentinel', watchIds: ['watch-2', 'watch-1'] }])

    // Delivery cleared the queue and watermarked the batch.
    const stateRoute = harness.routes.find(route => route.path === STATE_PATH)
    if (stateRoute === undefined) throw new Error('state route missing')
    let stateBody = ''
    await stateRoute.handler({ url: `${STATE_PATH}?sessionId=session-e2e` }, { writeHead() {}, end(value: string) { stateBody = value } })
    const state = JSON.parse(stateBody) as { watches: Array<{ pendingWakeups?: number }> }
    expect(state.watches).toHaveLength(1)
    expect(state.watches[0]?.pendingWakeups).toBe(0)
    await expect.poll(async () => (await storeLines()).some(line => line.change.change === 'delivered'), { timeout: 2000 }).toBe(true)
  }, 15_000)

  it('wakes the agent with a timeout when a watch never fires before its deadline', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    const watchTool = tool(harness, 'sentinel_watch')

    const created = await watchTool.execute({
      kind: 'command',
      target: 'printf steady',
      interval_seconds: 5,
      note: 'stuck build: check progress and the watch target',
      max_fires: 1,
      timeout_seconds: 1,
    }, {}) as { id: string; timeoutSeconds: number }
    expect(created.timeoutSeconds).toBe(1)
    const receipt = watchTool.output.render({}, created).map(block => block.text ?? '').join('')
    expect(receipt).toContain('timeout wakeup fires if nothing triggers within 1s')

    await expect.poll(() => harness.followups.length, { timeout: 5000 }).toBe(1)
    const body = harness.followups[0] ?? ''
    expect(body).toContain('[dsh-sentinel] Watch watch-1 timed out')
    expect(body).toContain('stuck build: check progress and the watch target')
    expect(body).toContain('sentinel TIMEOUT wakeup')
    expect(body).toContain('Last observation')
    // A timeout is a fire like any other: the source still names the watch id.
    expect(harness.sources[0]).toEqual({ kind: 'sentinel', watchIds: ['watch-1'] })

    // At most one terminal wakeup and the watch is retired from the active set.
    await sleep(700)
    expect(harness.followups.length).toBe(1)
    const changes = await storeLines() as Array<{ change: { change: string; fact?: { trigger?: { kind?: string } } } }>
    const fired = changes.filter(row => row.change.change === 'fired')
    expect(fired).toHaveLength(1)
    expect(fired[0]?.change.fact?.trigger?.kind).toBe('timeout')
    const listed = await tool(harness, 'sentinel_list').execute({}, {}) as { subscriptions: unknown[] }
    expect(listed.subscriptions).toHaveLength(0)
    expect(changes.some(row => row.change.change === 'delivered')).toBe(true)
  }, 15_000)

  it('does not time out a watch that fired before its deadline', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    const watchTool = tool(harness, 'sentinel_watch')
    await watchTool.execute({
      kind: 'webhook', target: 'ci-pipeline', note: 'no timeout after a fire', max_fires: 1, timeout_seconds: 2,
    }, {})
    await sleep(100)
    expect(await pushHook(harness, 'status=success')).toBe(200)
    await expect.poll(() => harness.followups.length, { timeout: 3000 }).toBe(1)
    expect(harness.followups[0]).toContain('Watch watch-1 fired')

    // Deadline passes after the fire: the watch already ended, no timeout notice.
    await sleep(2600)
    expect(harness.followups.length).toBe(1)
    const changes = await storeLines() as Array<{ change: { change: string } }>
    expect(changes.filter(row => row.change.change === 'fired')).toHaveLength(1)
  }, 15_000)

  it('keeps expires_in_seconds a silent lifetime cap with no wakeup', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    await tool(harness, 'sentinel_watch').execute({
      kind: 'command', target: 'printf quiet', interval_seconds: 5,
      note: 'silent lifetime cap', max_fires: 3, expires_in_seconds: 1,
    }, {})
    await expect.poll(async () => {
      const rows = await storeLines() as Array<{ change: { change: string } }>
      return rows.filter(row => row.change.change === 'cancelled').length
    }, { timeout: 5000 }).toBe(1)
    const changes = await storeLines() as Array<{ change: { change: string; reason?: string } }>
    expect(changes.find(row => row.change.change === 'cancelled')?.change.reason).toBe('expired')
    expect(harness.followups.length).toBe(0)
    const listed = await tool(harness, 'sentinel_list').execute({}, {}) as { subscriptions: unknown[] }
    expect(listed.subscriptions).toHaveLength(0)
  }, 15_000)

  it('silently retires a repeat watch whose deadline passes after a fire', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    const watchTool = tool(harness, 'sentinel_watch')
    await watchTool.execute({
      kind: 'webhook', target: 'ci-pipeline', note: 'repeat watch retires at deadline',
      max_fires: 3, cooldown_seconds: 0, timeout_seconds: 2,
    }, {})
    await sleep(100)
    expect(await pushHook(harness, 'first')).toBe(200)
    await expect.poll(() => harness.followups.length, { timeout: 3000 }).toBe(1)

    // The "never fired" safety net must not double as a periodic debrief.
    await sleep(2600)
    expect(harness.followups.length).toBe(1)
    const listed = await tool(harness, 'sentinel_list').execute({}, {}) as { subscriptions: unknown[] }
    expect(listed.subscriptions).toHaveLength(0)
    const changes = await storeLines() as Array<{ change: { change: string; reason?: string } }>
    const cancelled = changes.filter(row => row.change.change === 'cancelled')
    expect(cancelled).toHaveLength(1)
    expect(cancelled[0]?.change.reason).toBe('expired')
  }, 15_000)

  it('times out a session watch that never observes a turn end', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    const watchTool = tool(harness, 'sentinel_watch')
    await watchTool.execute({
      kind: 'session', target: 'session-other', note: 'chain stalled: check the target session',
      max_fires: 1, timeout_seconds: 1,
    }, {})
    await expect.poll(() => harness.followups.length, { timeout: 5000 }).toBe(1)
    const body = harness.followups[0] ?? ''
    expect(body).toContain('timed out')
    expect(body).toContain('chain stalled: check the target session')
    expect(body).toContain('awaiting turn end')
  }, 15_000)

  it('late-fires a timeout after a restart and wakes the dormant session', async () => {
    await freshHome()
    const first = makeHarness()
    harnesses.push(first)
    apply(first.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    first.emit('agent/created', { agent: first.agent })
    await tool(first, 'sentinel_watch').execute({
      kind: 'command', target: 'printf slow', interval_seconds: 5,
      note: 'downtime deadline: the task outlived the daemon', max_fires: 1, timeout_seconds: 1,
    }, {})
    for (const cleanup of first.cleanups.splice(0, first.cleanups.length)) await cleanup()
    // The deadline passes while no resident process is up: late-fire on boot.
    await sleep(1200)

    const second = makeHarness(['session-e2e'])
    harnesses.push(second)
    second.live.clear()
    apply(second.rootCtx as never)
    await expect.poll(() => second.followups.length, { timeout: 6000 }).toBe(1)
    expect(second.resumeCalls).toEqual(['session-e2e'])
    const body = second.followups[0] ?? ''
    expect(body).toContain('timed out')
    expect(body).toContain('downtime deadline: the task outlived the daemon')
    const changes = await storeLines() as Array<{ change: { change: string } }>
    expect(changes.filter(row => row.change.change === 'fired')).toHaveLength(1)
  }, 20_000)

  it('requeues a fired timeout wakeup after a crash before delivery', async () => {
    await freshHome()
    const first = makeHarness()
    harnesses.push(first)
    first.agent.status = 'busy'
    apply(first.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    first.emit('agent/created', { agent: first.agent })
    await tool(first, 'sentinel_watch').execute({
      kind: 'command', target: 'printf idle', interval_seconds: 5,
      note: 'crash window: timeout fire must survive', max_fires: 1, timeout_seconds: 1,
    }, {})
    await expect.poll(async () => (await storeLines()).some(row => row.change.change === 'fired'), { timeout: 5000 }).toBe(true)
    expect(first.followups.length).toBe(0)
    for (const cleanup of first.cleanups.splice(0, first.cleanups.length)) await cleanup()

    // Boot requeues the undelivered fired row even though the watch was retired
    // by the timeout itself (a fire-then-cancel design would have dropped it).
    const second = makeHarness()
    harnesses.push(second)
    apply(second.rootCtx as never)
    second.emit('agent/created', { agent: second.agent })
    await expect.poll(() => second.followups.length, { timeout: 6000 }).toBe(1)
    expect(second.followups[0]).toContain('timed out')
    expect(second.followups[0]).toContain('crash window: timeout fire must survive')
    expect(second.sources[0]).toEqual({ kind: 'sentinel', watchIds: ['watch-1'] })
    await sleep(700)
    expect(second.followups.length).toBe(1)
  }, 20_000)

  it('exposes the planned deadline in receipts, list rows, the state route and the dashboard', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    const watchTool = tool(harness, 'sentinel_watch')
    const created = await watchTool.execute({
      kind: 'process', target: 'definitely-not-running-proc', note: 'deadline surface', max_fires: 1, timeout_seconds: 120,
    }, {}) as { id: string }
    const receipt = watchTool.output.render({}, created).map(block => block.text ?? '').join('')
    expect(receipt).toContain('timeout wakeup fires if nothing triggers within 120s')
    const listedText = tool(harness, 'sentinel_list').output.render({}, await tool(harness, 'sentinel_list').execute({}, {})).map(block => block.text ?? '').join('')
    expect(listedText).toContain('timeout at')

    const stateRoute = harness.routes.find(route => route.path === STATE_PATH)
    if (stateRoute === undefined) throw new Error('state route missing')
    let stateBody = ''
    await stateRoute.handler({ url: `${STATE_PATH}?sessionId=session-e2e` }, { writeHead() {}, end(body: string) { stateBody = body } })
    const state = JSON.parse(stateBody) as { watches: Array<{ id: string; timeoutAt?: string }> }
    expect(state.watches[0]?.id).toBe(created.id)
    expect(Date.parse(state.watches[0]?.timeoutAt ?? '')).not.toBeNaN()

    const dashboardRoute = harness.routes.find(route => route.path === DASHBOARD_PATH)
    if (dashboardRoute === undefined) throw new Error('dashboard route missing')
    let html = ''
    await dashboardRoute.handler({ url: DASHBOARD_PATH }, { writeHead() {}, end(body: string) { html = body } })
    expect(html).toContain('<th>Deadline</th>')
    expect(html).toMatch(/<td>\d+s<\/td>/)
  }, 15_000)

  it('rejects invalid or contradictory timeout deadlines', async () => {
    await freshHome()
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100 })
    harness.emit('agent/created', { agent: harness.agent })
    const watchTool = tool(harness, 'sentinel_watch')
    const base = { kind: 'file', target: '/tmp/never', note: 'invalid deadline' }
    await expect(watchTool.execute({ ...base, timeout_seconds: 0 }, {})).rejects.toThrow('timeout_seconds must be a positive')
    await expect(watchTool.execute({ ...base, timeout_seconds: -5 }, {})).rejects.toThrow('timeout_seconds must be a positive')
    // The tool schema rejects non-JSON numbers before our normalizer runs.
    await expect(watchTool.execute({ ...base, timeout_seconds: Number.NaN }, {})).rejects.toThrow(/timeout_seconds/)
    await expect(watchTool.execute({
      ...base, timeout_seconds: 60, expires_in_seconds: 30,
    }, {})).rejects.toThrow('must be shorter than expires_in_seconds')
    const listed = await tool(harness, 'sentinel_list').execute({}, {}) as { subscriptions: unknown[] }
    expect(listed.subscriptions).toHaveLength(0)
  }, 15_000)

  it('fans a timeout fire out to the notify webhook with a timeout trigger', async () => {
    await freshHome()
    const received: Array<Record<string, unknown>> = []
    const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
      let data = ''
      req.on('data', (chunk: Buffer) => { data += chunk.toString() })
      req.on('end', () => {
        try { received.push(JSON.parse(data) as Record<string, unknown>) } catch { /* not for us */ }
        res.writeHead(204)
        res.end()
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as { port: number }
    const harness = makeHarness()
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, heartbeatMs: 100, notifyWebhookUrl: `http://127.0.0.1:${String(port)}/hook` })
    harness.cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    harness.emit('agent/created', { agent: harness.agent })
    await sleep(300)
    await tool(harness, 'sentinel_watch').execute({
      kind: 'command', target: 'printf quiet', interval_seconds: 5, note: 'notify timeout', max_fires: 1, timeout_seconds: 1,
    }, {})
    await expect.poll(() => received.length, { timeout: 6000 }).toBe(1)
    expect(received[0]?.['event']).toBe('fired')
    expect(received[0]?.['id']).toBe('watch-1')
    expect(received[0]?.['trigger']).toEqual({ kind: 'timeout', deadline: expect.any(String) })
    expect(received[0]?.['summary']).toContain('No condition fire before the planned deadline')
    expect(typeof received[0]?.['timeoutAt']).toBe('string')
  }, 20_000)

  it('lets the duty owner fire and deliver a timeout created on a passive instance', async () => {
    await freshHome()
    const cfg = { ...DEFAULT_CONFIG, heartbeatMs: 200, dutyLeaseTtlMs: 2500 }
    const owner = makeHarness()
    harnesses.push(owner)
    apply(owner.rootCtx as never, cfg)
    await sleep(700)
    const passive = makeHarness()
    harnesses.push(passive)
    apply(passive.rootCtx as never, cfg)
    passive.emit('agent/created', { agent: passive.agent })
    await sleep(400)
    await tool(passive, 'sentinel_watch').execute({
      kind: 'command', target: 'printf passive', interval_seconds: 5, note: 'passive timeout', max_fires: 1, timeout_seconds: 1,
    }, {})
    await expect.poll(() => owner.followups.length, { timeout: 6000 }).toBe(1)
    expect(owner.followups[0]).toContain('timed out')
    expect(passive.followups.length).toBe(0)
  }, 20_000)
})
