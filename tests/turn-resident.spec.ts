import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { apply, DEFAULT_CONFIG, HOOK_PATH, STATE_PATH, storePath } from '../src/index.ts'

/** Minimal structural doubles for the host surfaces the plugin touches. */

interface ResidentEvent {
  id: string
  source?: { kind?: string; watchIds?: string[]; watchId?: string }
  text?: string
  target?: string
}

interface ResidentLike {
  mode: string
  phase: string
  events: Array<ResidentEvent & { sessionId: string }>
  handler?: (sessionId: string, event: ResidentEvent, call: number) => unknown
  status(sessionId: string): { sessionId: string; mode: string; phase: string; turn: number }
  deliverEvent(sessionId: string, event: ResidentEvent): unknown
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function makeHarness(options: {
  mode?: string
  phase?: string
  withResidentService?: boolean
  agentStatus?: string
  liveAgent?: boolean
  resumeDelayMs?: number
  residentHandler?: ResidentLike['handler']
} = {}) {
  const followups: Array<{ content?: Array<{ text?: string; type?: string }>; source?: unknown }> = []
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const tools: Array<{ name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }> = []
  const cleanups: Array<() => void | Promise<void>> = []
  const live = new Map<string, ReturnType<typeof buildAgent>>()
  const routes: Array<{ path: string; handler: (req: unknown, res: unknown) => void }> = []
  const service: ResidentLike = {
    mode: options.mode ?? 'resident',
    phase: options.phase ?? 'parked',
    events: [],
    ...(options.residentHandler === undefined ? {} : { handler: options.residentHandler }),
    status(sessionId) { return { sessionId, mode: this.mode, phase: this.phase, turn: 7 } },
    deliverEvent(sessionId, event) {
      const copy = JSON.parse(JSON.stringify(event)) as ResidentEvent
      this.events.push({ sessionId, ...copy })
      if (this.handler !== undefined) return this.handler(sessionId, copy, this.events.length)
      return { delivered: true, duplicate: false, messageId: `msg-${String(this.events.length)}`, turn: 7 }
    },
  }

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
      logger: { warn: () => {} },
      tools: {
        register(definition: unknown) {
          tools.push(definition as (typeof tools)[number])
          return () => {}
        },
      },
    }
  }

  function buildAgent(id: string, status = options.agentStatus ?? 'running') {
    const agent = {
      id,
      session: { id, header: {} },
      status,
      followup(message: { content?: Array<{ text?: string; type?: string }>; source?: unknown }) {
        followups.push(message)
      },
      ctx: makeCtx(),
    }
    return agent
  }

  function addAgent(id: string, status = options.agentStatus ?? 'running') {
    const agent = buildAgent(id, status)
    live.set(id, agent)
    emit('agent/created', { agent })
    return agent
  }

  const agents: Record<string, unknown> = {
    get: (id: string) => live.get(id),
    async resume({ resumeSessionId, setup }: { resumeSessionId: string; setup?: (ctx: unknown, agent: unknown) => Promise<void> }) {
      if (options.resumeDelayMs !== undefined) await sleep(options.resumeDelayMs)
      const resumed = buildAgent(resumeSessionId, 'idle')
      await setup?.(resumed.ctx, resumed)
      live.set(resumeSessionId, resumed)
      emit('agent/created', { agent: resumed })
      return { agent: resumed, dispose: () => { live.delete(resumeSessionId) } }
    },
  }

  const services: Record<string, unknown> = {}
  if (options.withResidentService !== false) services['turnResident'] = service

  const rootCtx: Record<string, unknown> = {
    ...makeCtx(),
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    agents,
    get: (name: string) => services[name],
    webServer: {
      port: 3080,
      register(route: { path: string; handler: (req: unknown, res: unknown) => void }) {
        routes.push(route)
        return () => {}
      },
    },
  }
  services['webServer'] = rootCtx['webServer']
  rootCtx['inject'] = (_deps: string[], callback: (ctx: unknown) => void) => {
    callback(rootCtx)
    return () => {}
  }

  return { rootCtx, service, followups, tools, routes, cleanups, live, addAgent, emit, autoLive: options.liveAgent !== false }
}

function hookRequest(route: { handler: (req: unknown, res: unknown) => void }, id: string, sessionId: string, payload = ''): Promise<void> {
  return new Promise<void>(resolve => {
    const data: Array<(chunk?: unknown) => void> = []
    const ends: Array<(chunk?: unknown) => void> = []
    route.handler({
      method: 'POST',
      headers: {},
      url: `${HOOK_PATH}?id=${encodeURIComponent(id)}&s=${encodeURIComponent(sessionId)}`,
      on(event: string, callback: (chunk?: unknown) => void) { (event === 'data' ? data : ends).push(callback) },
    }, { writeHead() {}, end() { resolve() } })
    for (const listener of data) listener(payload)
    for (const listener of ends) listener()
  })
}

async function stateBody(route: { handler: (req: unknown, res: unknown) => void }, sessionId: string): Promise<{
  watches: Array<{ id: string; pendingWakeups: number }>
  droppedWakeups: Record<string, number>
  duty: { pid: number; stale: boolean }
}> {
  let body = ''
  await route.handler({ method: 'GET', headers: {}, url: `${STATE_PATH}?sessionId=${encodeURIComponent(sessionId)}` },
    { writeHead() {}, end(value: string) { body = value } })
  return JSON.parse(body) as { watches: Array<{ id: string; pendingWakeups: number }>; droppedWakeups: Record<string, number>; duty: { pid: number; stale: boolean } }
}

async function waitForLease(): Promise<void> {
  await expect.poll(async () => {
    try { await readFile(join(process.env['DSH_HOME'] ?? '', 'sentinel.lease'), 'utf8'); return true }
    catch { return false }
  }, { timeout: 2000 }).toBe(true)
  // The duty claim has a 150ms settle window after writing the lease.
  await sleep(220)
}

describe('turn-resident delivery compatibility', () => {
  const dirs: string[] = []
  const harnesses: Array<ReturnType<typeof makeHarness>> = []
  const originalHome = process.env['DSH_HOME']

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) for (const cleanup of harness.cleanups.splice(0)) await cleanup()
    await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })))
    dirs.length = 0
    if (originalHome === undefined) delete process.env['DSH_HOME']
    else process.env['DSH_HOME'] = originalHome
  })

  async function freshHome(existing?: string): Promise<string> {
    if (existing !== undefined) {
      process.env['DSH_HOME'] = existing
      return existing
    }
    const dir = await mkdtemp(join(tmpdir(), 'sentinel-tr-'))
    dirs.push(dir)
    process.env['DSH_HOME'] = dir
    return dir
  }

  async function start(harness: ReturnType<typeof makeHarness>, config: Partial<typeof DEFAULT_CONFIG> = {}): Promise<string> {
    harnesses.push(harness)
    apply(harness.rootCtx as never, { ...DEFAULT_CONFIG, ...config })
    if (harness.autoLive) harness.addAgent('session-e2e')
    await waitForLease()
    return process.env['DSH_HOME'] ?? ''
  }

  async function watch(harness: ReturnType<typeof makeHarness>, args: Record<string, unknown>): Promise<{ id: string }> {
    const tool = harness.tools.find(entry => entry.name === 'sentinel_watch')
    if (tool === undefined) throw new Error('sentinel_watch not registered')
    return await tool.execute(args, {}) as { id: string }
  }

  it('routes parked resident wakeups through turnResident.deliverEvent and keeps the sentinel source', async () => {
    await freshHome()
    const harness = makeHarness({ mode: 'resident', phase: 'parked', agentStatus: 'running' })
    const dir = await start(harness, { heartbeatMs: 1000 })
    const sub = await watch(harness, { kind: 'webhook', target: 'ci', note: 'resident note', max_fires: 5 })
    const hook = harness.routes.find(route => route.path === HOOK_PATH)!
    await hookRequest(hook, sub.id, 'session-e2e', 'payload')
    await expect.poll(() => harness.service.events.length).toBe(1)
    const event = harness.service.events[0]!
    expect(event.sessionId).toBe('session-e2e')
    expect(event.id).toBe('sentinel-batch:watch-1:1')
    expect(event.target).toBe('steer')
    expect(event.source).toEqual({ kind: 'sentinel', watchIds: ['watch-1'] })
    expect(event.text).toContain('resident note')
    expect(harness.followups.length).toBe(0)
    await expect.poll(async () => readFile(join(dir, 'sentinel.jsonl'), 'utf8').then(text => text.includes('"change":"delivered"'))).toBe(true)
    const state = await stateBody(harness.routes.find(route => route.path === STATE_PATH)!, 'session-e2e')
    expect(state.duty.pid).toBe(process.pid)
    expect(state.duty.stale).toBe(false)
    expect(state.droppedWakeups['session-e2e']).toBeUndefined()
    for (const row of state.watches) expect(row.pendingWakeups).toBe(0)
  })

  it('does not drop resident triggers above maxPendingWakeups', async () => {
    await freshHome()
    const harness = makeHarness({ mode: 'resident', phase: 'parked', agentStatus: 'running' })
    await start(harness, { maxPendingWakeups: 1, heartbeatMs: 1000 })
    const ids: string[] = []
    for (let i = 0; i < 5; i += 1) {
      ids.push((await watch(harness, { kind: 'webhook', target: 'ci', note: `watch ${String(i + 1)}`, max_fires: 5 })).id)
    }
    const hook = harness.routes.find(route => route.path === HOOK_PATH)!
    await Promise.all(ids.map(id => hookRequest(hook, id, 'session-e2e', 'x')))
    await expect.poll(() => {
      const seen = new Set(harness.service.events.flatMap(event => event.source?.watchIds ?? []))
      return ids.every(id => seen.has(id))
    }, { timeout: 3000 }).toBe(true)
    for (const event of harness.service.events) {
      expect(event.source?.kind).toBe('sentinel')
      expect(Array.isArray(event.source?.watchIds)).toBe(true)
      expect(event.source?.watchIds?.length ?? 0).toBeGreaterThan(0)
      expect(event.target).toBe('steer')
    }
    expect(harness.followups.length).toBe(0)
    const state = await stateBody(harness.routes.find(route => route.path === STATE_PATH)!, 'session-e2e')
    expect(state.droppedWakeups['session-e2e']).toBeUndefined()
    for (const row of state.watches) expect(row.pendingWakeups).toBe(0)
  })

  it('retries with the same batch id and commits the watermark once delivered', async () => {
    const dir = await freshHome()
    let attempts = 0
    const harness = makeHarness({
      mode: 'resident', phase: 'parked', agentStatus: 'running',
      residentHandler: () => {
        attempts += 1
        return attempts === 1
          ? { delivered: false, duplicate: false, reason: 'route-failed' }
          : { delivered: true, duplicate: false, messageId: 'm2', turn: 7 }
      },
    })
    await start(harness, { heartbeatMs: 60 })
    const sub = await watch(harness, { kind: 'webhook', target: 'ci', note: 'retry note', max_fires: 5 })
    await hookRequest(harness.routes.find(route => route.path === HOOK_PATH)!, sub.id, 'session-e2e', 'x')
    await expect.poll(() => harness.service.events.length, { timeout: 3000 }).toBeGreaterThanOrEqual(2)
    expect(harness.service.events[0]!.id).toBe('sentinel-batch:watch-1:1')
    expect(harness.service.events[1]!.id).toBe(harness.service.events[0]!.id)
    await expect.poll(async () => readFile(join(dir, 'sentinel.jsonl'), 'utf8').then(text => text.includes('"change":"delivered"'))).toBe(true)
    await sleep(180)
    expect(harness.service.events.length).toBe(2)
  })

  it('requeues a crash-window fire with the same id and treats a Host duplicate as delivered', async () => {
    const dir = await freshHome()
    const first = makeHarness({
      mode: 'resident', phase: 'parked', agentStatus: 'running',
      residentHandler: () => ({ delivered: false, duplicate: false, reason: 'host-crashed-before-receipt' }),
    })
    await start(first, { heartbeatMs: 1000 })
    const sub = await watch(first, { kind: 'webhook', target: 'ci', note: 'crash note', max_fires: 5 })
    await hookRequest(first.routes.find(route => route.path === HOOK_PATH)!, sub.id, 'session-e2e', 'x')
    await expect.poll(() => first.service.events.length, { timeout: 3000 }).toBeGreaterThanOrEqual(1)
    expect(first.service.events[0]!.id).toBe('sentinel-batch:watch-1:1')
    expect(await readFile(join(dir, 'sentinel.jsonl'), 'utf8')).not.toContain('"change":"delivered"')
    for (const cleanup of first.cleanups.splice(0)) await cleanup()
    harnesses.splice(harnesses.indexOf(first), 1)

    // Simulate a crash after the Host recorded the message but before sentinel
    // wrote its delivered watermark: the same stable id returns duplicate:true.
    const second = makeHarness({
      mode: 'resident', phase: 'parked', liveAgent: false,
      residentHandler: () => ({ delivered: false, duplicate: true, messageId: 'existing', turn: 7 }),
    })
    await start(second, { heartbeatMs: 1000 })
    await expect.poll(() => second.service.events.length, { timeout: 3000 }).toBeGreaterThanOrEqual(1)
    expect(second.service.events[0]!.id).toBe('sentinel-batch:watch-1:1')
    expect(second.service.events[0]!.source).toEqual({ kind: 'sentinel', watchIds: ['watch-1'] })
    expect(second.followups.length).toBe(0)
    await expect.poll(async () => readFile(join(dir, 'sentinel.jsonl'), 'utf8').then(text => text.includes('"change":"delivered"'))).toBe(true)
    for (const cleanup of second.cleanups.splice(0)) await cleanup()
    harnesses.splice(harnesses.indexOf(second), 1)

    const third = makeHarness({ mode: 'resident', phase: 'parked', liveAgent: false })
    await start(third, { heartbeatMs: 1000 })
    await sleep(300)
    expect(third.service.events.length).toBe(0)
    expect(third.followups.length).toBe(0)
  })

  it('keeps the original followup path and bounded queue cap for non-resident sessions', async () => {
    await freshHome()
    const harness = makeHarness({ withResidentService: false, agentStatus: 'running' })
    await start(harness, { maxPendingWakeups: 1, heartbeatMs: 5000 })
    const agent = harness.live.get('session-e2e')!
    const hook = harness.routes.find(route => route.path === HOOK_PATH)!
    for (let i = 0; i < 3; i += 1) {
      const sub = await watch(harness, { kind: 'webhook', target: 'ci', note: `busy ${String(i + 1)}`, max_fires: 5 })
      await hookRequest(hook, sub.id, 'session-e2e', 'x')
      await sleep(30)
    }
    expect(harness.followups.length).toBe(0)
    const state = await stateBody(harness.routes.find(route => route.path === STATE_PATH)!, 'session-e2e')
    expect(state.droppedWakeups['session-e2e']).toBe(2)
    for (const row of state.watches) expect(row.pendingWakeups).toBe(1)
    agent.status = 'idle'
    harness.emit('agent/status', { status: 'idle' })
    await expect.poll(() => harness.followups.length).toBe(1)
    expect(harness.followups[0]!.source).toEqual({ kind: 'sentinel', watchIds: ['watch-3'] })
    expect(harness.service.events.length).toBe(0)
  })

  it('resumes a dormant resident session once and batches queued fires without trimming', async () => {
    await freshHome()
    const harness = makeHarness({ mode: 'resident', phase: 'parked', liveAgent: false, resumeDelayMs: 120 })
    await start(harness, { maxPendingWakeups: 1, heartbeatMs: 1000 })
    harness.addAgent('session-e2e', 'running')
    const sub = await watch(harness, { kind: 'webhook', target: 'ci', note: 'dormant resident', max_fires: 3, cooldown_seconds: 0 })
    await sleep(30) // let create()'s background drive settle before the burst
    harness.live.delete('session-e2e')
    const hook = harness.routes.find(route => route.path === HOOK_PATH)!
    for (let i = 0; i < 3; i += 1) await hookRequest(hook, sub.id, 'session-e2e', `p${String(i)}`)
    await expect.poll(() => harness.service.events.length, { timeout: 3000 }).toBe(1)
    const event = harness.service.events[0]!
    expect(event.id).toBe('sentinel-batch:watch-1:1+watch-1:2+watch-1:3')
    expect(event.source).toEqual({ kind: 'sentinel', watchIds: ['watch-1'] })
    expect(event.target).toBe('steer')
    expect(event.text?.split('\n\n---\n\n').length).toBe(3)
    expect(harness.followups.length).toBe(0)
    const state = await stateBody(harness.routes.find(route => route.path === STATE_PATH)!, 'session-e2e')
    expect(state.droppedWakeups['session-e2e']).toBeUndefined()
    for (const row of state.watches) expect(row.pendingWakeups).toBe(0)
  })
})
