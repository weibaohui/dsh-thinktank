/**
 * dsh-thinktank 宿主路由离线冒烟：mock ctx 直调 handler——
 * 信任栅栏拦截、目录/推荐/提示词/导入往返/报告增删查/config 读写、
 * 无 agents 服务时 /analyze 优雅 503、持久化重启读回。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const Host = require('../src/index.js')

const { normalizeAnalysisInput } = Host.__internals

function mockRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(s, headers) {
      this.status = s
      this.headers = {}
      for (const [k, v] of Object.entries(headers || {})) this.headers[k.toLowerCase()] = v
      return this
    },
    write(d) { this.body += String(d); return true },
    end(d) { if (d) this.body += String(d) },
  }
}

function mockReq(method, url, body) {
  const handlers = {}
  const req = {
    method, url,
    on(ev, fn) { handlers[ev] = fn; return this },
    destroy() {},
  }
  queueMicrotask(() => {
    if (body !== undefined && handlers.data) handlers.data(Buffer.from(body))
    if (handlers.end) handlers.end()
  })
  return req
}

/** 起一个 mock ctx：storageDomain 用共享 Map 模拟持久化介质（重启=新 ctx 同介质）。 */
function mockCtx(medium, options = {}) {
  const { mode = 'legacy', rejection, connection } = options
  const routes = []
  const cleanups = []
  const listeners = {}
  const authCalls = { requestRejection: 0, admit: 0 }
  const defaultConnection = mode === 'new'
    ? {
        requestRejection: () => { authCalls.requestRejection += 1; return 403 },
        admit: () => { authCalls.admit += 1; return { rejection: 403 } },
      }
    : {
        requestRejection: () => { authCalls.requestRejection += 1; return rejection },
      }
  const ctx = {
    storageDomain: {
      open: async ({ name }) => ({
        table: (t) => {
          const key = `${name}/${t}`
          if (!medium.has(key)) medium.set(key, new Map())
          const table = medium.get(key)
          return {
            get: (k) => table.get(k),
            put: async (k, v) => { table.set(k, v) },
            delete: async (k) => { table.delete(k) },
          }
        },
        close: async () => {},
      }),
    },
    webServer: { register: (r) => { routes.push(r); return () => {} } },
    on: (name, fn) => { listeners[name] = fn; return () => {} },
    effect: (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    get: () => undefined, // 无 agents/agentPresets：测降级路径
  }
  // 显式传入 connection: undefined 要真正覆盖「connection 缺失」分支。
  if (Object.prototype.hasOwnProperty.call(options, 'connection')) ctx.connection = connection
  else ctx.connection = defaultConnection
  return { ctx, routes, cleanups, listeners, authCalls }
}

test('normalizeAnalysisInput 校验', () => {
  assert.equal(normalizeAnalysisInput(null).ok, false)
  assert.equal(normalizeAnalysisInput({ question: '', modelIds: ['swot'] }).ok, false)
  assert.equal(normalizeAnalysisInput({ question: 'q', modelIds: [] }).ok, false)
  assert.equal(normalizeAnalysisInput({ question: 'q', modelIds: ['nope'] }).ok, false)
  const ok = normalizeAnalysisInput({ question: 'q', modelIds: ['swot', 'swot', 'pdca'] })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.input.modelIds, ['swot', 'pdca'], '去重')
  const tooMany = normalizeAnalysisInput({ question: 'q', modelIds: Array.from({ length: 40 }, (_, i) => require('../src/models.js').MODELS[i].id) })
  assert.equal(tooMany.ok, false, '超过 36 个被拒')
})

test('路由：目录/推荐/提示词/导入/报告/配置全旅程 + 重启读回', async () => {
  const medium = new Map()
  const { ctx, routes, cleanups } = mockCtx(medium)
  try {
    Host.apply(ctx)
    assert.equal(routes.length, 1)
    const route = routes[0]

    // /status：agents 缺席如实标注
    const st = mockRes()
    await route.handler(mockReq('GET', '/dsh-thinktank/api/status'), st)
    const status = JSON.parse(st.body)
    assert.equal(status.agentsAvailable, false)
    assert.ok(status.modelCount >= 100)

    // /models 目录
    const cat = mockRes()
    await route.handler(mockReq('GET', '/dsh-thinktank/api/models'), cat)
    assert.equal(JSON.parse(cat.body).models.length, status.modelCount)

    // /recommend
    const rec = mockRes()
    await route.handler(mockReq('POST', '/dsh-thinktank/api/recommend', JSON.stringify({ question: '要不要辞职创业做产品' })), rec)
    assert.ok(JSON.parse(rec.body).items.length > 0)

    // /analyze 在无 agents 时 503
    const an = mockRes()
    await route.handler(mockReq('POST', '/dsh-thinktank/api/analyze', JSON.stringify({ question: 'q', modelIds: ['swot'] })), an)
    assert.equal(an.status, 503)

    // /analyze 校验失败 400
    const an2 = mockRes()
    await route.handler(mockReq('POST', '/dsh-thinktank/api/analyze', JSON.stringify({ question: '', modelIds: ['swot'] })), an2)
    assert.equal(an2.status, 400)

    // /prompt 生成手动提示词
    const pr = mockRes()
    await route.handler(mockReq('POST', '/dsh-thinktank/api/prompt', JSON.stringify({ question: '扩张还是收缩？', modelIds: ['swot', 'porter-five'] })), pr)
    assert.equal(pr.status, 200)
    const promptText = JSON.parse(pr.body).prompt
    assert.match(promptText, /===MIND-JSON===/)
    assert.match(promptText, /porter-five/)

    // /import：粘回模拟 AI 输出 → 报告落库
    const fakeAiReply = [
      '### SWOT 分析',
      '优势在于……',
      '===MIND-JSON===',
      JSON.stringify({
        results: [
          { id: 'swot', verdict: '机会大于威胁', analysis: 'S 显著…', insights: ['品牌强'], actions: ['先做渗透'], signal: 'positive' },
          { id: 'porter-five', verdict: '竞争激烈', analysis: '五力…', insights: ['替代品多'], actions: [], signal: 'risk' },
          { id: 'not-in-library', verdict: '丢弃我' },
        ],
        synthesis: {
          summary: '综合来看应谨慎扩张',
          consensus: ['聚焦优势（swot）'],
          conflicts: [],
          blindspots: ['未验证需求'],
          priorities: [{ action: '先小步试点', why: 'porter-five 显示竞争激烈' }],
        },
      }),
    ].join('\n')
    const imp = mockRes()
    await route.handler(mockReq('POST', '/dsh-thinktank/api/import', JSON.stringify({
      question: '扩张还是收缩？', raw: fakeAiReply,
    })), imp)
    assert.equal(imp.status, 201, imp.body)
    const { reportId, dropped } = JSON.parse(imp.body)
    assert.deepEqual(dropped, ['not-in-library'])

    // /reports 列表包含新报告
    const lst = mockRes()
    await route.handler(mockReq('GET', '/dsh-thinktank/api/reports'), lst)
    const reports = JSON.parse(lst.body).reports
    assert.equal(reports.length, 1)
    assert.equal(reports[0].id, reportId)
    assert.equal(reports[0].modelCount, 2)
    assert.equal(reports[0].hasSynthesis, true)

    // /report 详情
    const det = mockRes()
    await route.handler(mockReq('GET', `/dsh-thinktank/api/report?id=${reportId}`), det)
    const report = JSON.parse(det.body)
    assert.equal(report.results.length, 2)
    assert.equal(report.synthesis.summary, '综合来看应谨慎扩张')

    // config 读写
    const c1 = mockRes()
    await route.handler(mockReq('PUT', '/dsh-thinktank/api/config', JSON.stringify({ entry: 'both', junk: 1 })), c1)
    assert.equal(JSON.parse(c1.body).entry, 'both')
    assert.equal(JSON.parse(c1.body).junk, undefined, '未知字段不落库')

    // 信任栅栏：403 时所有路由被拒
    ctx.connection.requestRejection = () => 403
    for (const [method, url] of [
      ['GET', '/dsh-thinktank/api/status'],
      ['GET', '/dsh-thinktank/api/reports'],
      ['POST', '/dsh-thinktank/api/analyze'],
      ['POST', '/dsh-thinktank/api/import'],
    ]) {
      const blocked = mockRes()
      await route.handler(mockReq(method, url, method === 'POST' ? '{}' : undefined), blocked)
      assert.equal(blocked.status, 403, `${method} ${url} 应被栅栏拦截`)
    }
    ctx.connection.requestRejection = () => undefined
  } finally {
    for (const cleanup of cleanups) cleanup()
  }

  // 「重启」：新 ctx 同一介质，报告与配置读回
  const second = mockCtx(medium)
  try {
    Host.apply(second.ctx)
    const route = second.routes[0]
    const lst = mockRes()
    await route.handler(mockReq('GET', '/dsh-thinktank/api/reports'), lst)
    assert.equal(JSON.parse(lst.body).reports.length, 1, '重启后报告仍在')
    const cfg = mockRes()
    await route.handler(mockReq('GET', '/dsh-thinktank/api/config'), cfg)
    assert.equal(JSON.parse(cfg.body).entry, 'both', '重启后配置仍在')
  } finally {
    for (const cleanup of second.cleanups) cleanup()
  }
})

test('DELETE /report 删除后列表为空', async () => {
  const medium = new Map()
  const { ctx, routes, cleanups } = mockCtx(medium)
  try {
    Host.apply(ctx)
    const route = routes[0]
    const imp = mockRes()
    await route.handler(mockReq('POST', '/dsh-thinktank/api/import', JSON.stringify({
      question: 'q',
      raw: JSON.stringify({ results: [{ id: 'swot', verdict: 'v' }] }),
    })), imp)
    const { reportId } = JSON.parse(imp.body)
    const del = mockRes()
    await route.handler(mockReq('DELETE', `/dsh-thinktank/api/report?id=${reportId}`), del)
    assert.equal(del.status, 200)
    const lst = mockRes()
    await route.handler(mockReq('GET', '/dsh-thinktank/api/reports'), lst)
    assert.equal(JSON.parse(lst.body).reports.length, 0)
  } finally {
    for (const cleanup of cleanups) cleanup()
  }
})

test('AI 推荐：无 agents 服务时 503 降级', async () => {
  const medium = new Map()
  const { ctx, routes, cleanups } = mockCtx(medium)
  try {
    Host.apply(ctx)
    const res = mockRes()
    await routes[0].handler(mockReq('POST', '/dsh-thinktank/api/ai-recommend', JSON.stringify({ question: 'q' })), res)
    assert.equal(res.status, 503)
    const bad = mockRes()
    await routes[0].handler(mockReq('GET', '/dsh-thinktank/api/ai-recommend?id=nope'), bad)
    assert.equal(bad.status, 404)
  } finally {
    for (const cleanup of cleanups) cleanup()
  }
})

test('jobVisible：仅进行中可见，落定（完成/失败/取消）即移出任务区', () => {
  const { jobVisible } = Host.__internals
  const now = 1_000_000_000
  assert.equal(jobVisible({ status: 'running', settledAt: 0 }), true)
  assert.equal(jobVisible({ status: 'done', settledAt: now - 1 }), false, '刚完成也不再停留')
  assert.equal(jobVisible({ status: 'error', settledAt: now - 1 }), false)
  assert.equal(jobVisible({ status: 'aborted', settledAt: 0 }), false)
  assert.equal(jobVisible(null), false)
})

test('AI 拷问：无 agents 服务时 503（可跳过继续）；未知 id 404', async () => {
  const medium = new Map()
  const { ctx, routes, cleanups } = mockCtx(medium)
  try {
    Host.apply(ctx)
    const res = mockRes()
    await routes[0].handler(mockReq('POST', '/dsh-thinktank/api/grill', JSON.stringify({ question: 'q' })), res)
    assert.equal(res.status, 503)
    const bad = mockRes()
    await routes[0].handler(mockReq('GET', '/dsh-thinktank/api/grill?id=nope'), bad)
    assert.equal(bad.status, 404)
  } finally {
    for (const cleanup of cleanups) cleanup()
  }
})

test('追问：无 agents 503；报告不存在 404；参数缺失 400', async () => {
  const medium = new Map()
  const { ctx, routes, cleanups } = mockCtx(medium)
  try {
    Host.apply(ctx)
    const route = routes[0]
    const r1 = mockRes()
    await route.handler(mockReq('POST', '/dsh-thinktank/api/followup', JSON.stringify({ reportId: 'r-x', question: 'q' })), r1)
    assert.equal(r1.status, 503)
    const r2 = mockRes()
    await route.handler(mockReq('POST', '/dsh-thinktank/api/followup', JSON.stringify({ question: 'q' })), r2)
    assert.equal(r2.status, 400)
  } finally {
    for (const cleanup of cleanups) cleanup()
  }
})

// ── DSH 0.3 宿主鉴权契约（issue #1）──────────────────────────────────────

const ownerPeer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })

async function setupApi(options = {}) {
  const medium = new Map()
  const env = mockCtx(medium, options)
  Host.apply(env.ctx)
  assert.equal(env.routes.length, 1)
  return { ...env, route: env.routes[0] }
}

async function callRoute(route, { method = 'GET', url = '/dsh-thinktank/api/status', body, mode = 'legacy', peer } = {}) {
  const res = mockRes()
  if (mode === 'new') await route.handler(mockReq(method, url, body), res, peer)
  else await route.handler(mockReq(method, url, body), res)
  let payload
  if (res.body) {
    try { payload = JSON.parse(res.body) } catch { /* 非 JSON 响应由原始体断言负责 */ }
  }
  return { status: res.status, headers: res.headers, body: res.body, payload }
}

function assertJsonError(res, status, pattern) {
  assert.equal(res.status, status)
  assert.match(res.headers['content-type'] || '', /^application\/json/)
  assert.match(res.headers['cache-control'] || '', /no-store/)
  assert.notEqual(res.body, '', '拒绝响应必须是非空 JSON')
  assert.ok(res.payload && typeof res.payload === 'object', '拒绝响应必须是 JSON 对象')
  assert.equal(typeof res.payload.error, 'string')
  assert.ok(res.payload.error.length > 0)
  if (pattern) assert.match(res.payload.error, pattern)
}

test('新宿主：路由声明 auth required，owner peer 放行且不调用旧 connection API', async () => {
  const env = await setupApi({ mode: 'new' })
  try {
    assert.equal(env.route.auth, 'required')
    assert.equal(env.route.path, '/dsh-thinktank/api')
    const res = await callRoute(env.route, { mode: 'new', peer: ownerPeer() })
    assert.equal(res.status, 200)
    assert.match(res.headers['content-type'] || '', /^application\/json/)
    assert.equal(res.payload.modelCount >= 100, true)
    assert.deepEqual(env.authCalls, { requestRejection: 0, admit: 0 })
  } finally {
    for (const cleanup of env.cleanups) cleanup()
  }
})

test('新宿主：无 peer / 非 owner / 已中止 peer 返回非空 JSON 403/401', async () => {
  const env = await setupApi({ mode: 'new' })
  try {
    const cases = [
      { peer: undefined, status: 403, pattern: /peer/i },
      { peer: null, status: 403, pattern: /peer/i },
      { peer: {}, status: 403, pattern: /owner/i },
      { peer: { principal: { kind: 'user' } }, status: 403, pattern: /owner/i },
      { peer: { principal: { kind: 'owner' }, signal: AbortSignal.abort() }, status: 401, pattern: /unauthorized/i },
    ]
    for (const item of cases) {
      const res = await callRoute(env.route, { mode: 'new', peer: item.peer })
      assertJsonError(res, item.status, item.pattern)
    }
    assert.deepEqual(env.authCalls, { requestRejection: 0, admit: 0 })
  } finally {
    for (const cleanup of env.cleanups) cleanup()
  }
})

test('新宿主：peer 属性 getter 抛错时 fail-closed 403 JSON', async () => {
  const env = await setupApi({ mode: 'new' })
  try {
    const cases = [
      { get principal() { throw new Error('principal getter exploded') } },
      { principal: { kind: 'owner' }, get signal() { throw new Error('signal getter exploded') } },
      { get principal() { return { get kind() { throw new Error('kind getter exploded') } } } },
    ]
    for (const peer of cases) {
      const res = await callRoute(env.route, { mode: 'new', peer })
      assertJsonError(res, 403, /peer|owner/i)
    }
  } finally {
    for (const cleanup of env.cleanups) cleanup()
  }
})

test('新宿主：connection getter 抛错也不影响 owner peer 放行', async () => {
  const env = await setupApi({ mode: 'new' })
  try {
    Object.defineProperty(env.ctx, 'connection', {
      configurable: true,
      get() { throw new Error('connection getter exploded') },
    })
    const res = await callRoute(env.route, { mode: 'new', peer: ownerPeer() })
    assert.equal(res.status, 200)
  } finally {
    for (const cleanup of env.cleanups) cleanup()
  }
})

test('旧宿主：requestRejection 状态码保留且拒绝返回非空 JSON', async () => {
  for (const status of [401, 403, 503]) {
    const env = await setupApi({ rejection: status })
    try {
      const res = await callRoute(env.route)
      assertJsonError(res, status, status === 401 ? /unauthorized/i : status === 503 ? /unavailable/i : /forbidden/i)
      assert.deepEqual(env.authCalls, { requestRejection: 1, admit: 0 })
    } finally {
      for (const cleanup of env.cleanups) cleanup()
    }
  }
  const allowed = await setupApi({ rejection: undefined })
  try {
    const ok = await callRoute(allowed.route)
    assert.equal(ok.status, 200)
    assert.deepEqual(allowed.authCalls, { requestRejection: 1, admit: 0 })
  } finally {
    for (const cleanup of allowed.cleanups) cleanup()
  }
})

test('旧宿主：null/非法的 requestRejection 返回值回落 403 而非放行', async () => {
  for (const rejection of [null, true, 302, 600, 'denied', 0, NaN]) {
    const env = await setupApi({ rejection })
    try {
      const res = await callRoute(env.route)
      assertJsonError(res, 403, /forbidden/i)
    } finally {
      for (const cleanup of env.cleanups) cleanup()
    }
  }
})

test('旧宿主：仅有 admit() 无 requestRejection 时 fail-closed 403', async () => {
  const env = await setupApi({ connection: { admit: () => ({}) } })
  try {
    const res = await callRoute(env.route)
    assertJsonError(res, 403, /peer/i)
  } finally {
    for (const cleanup of env.cleanups) cleanup()
  }
})

test('旧宿主：connection 缺失或无鉴权 API 时放行', async () => {
  for (const connection of [undefined, null, {}, { requestRejection: 'not-a-function' }]) {
    const env = await setupApi({ connection })
    try {
      const res = await callRoute(env.route)
      assert.equal(res.status, 200)
    } finally {
      for (const cleanup of env.cleanups) cleanup()
    }
  }
})

test('旧宿主：connection 访问抛错或 requestRejection 抛错时 fail-closed 403 JSON', async () => {
  const throwingCall = await setupApi({
    connection: { requestRejection: () => { throw new Error('trust service exploded') } },
  })
  try {
    assertJsonError(await callRoute(throwingCall.route), 403, /trust check failed/i)
  } finally {
    for (const cleanup of throwingCall.cleanups) cleanup()
  }

  const throwingGetter = await setupApi({})
  try {
    Object.defineProperty(throwingGetter.ctx, 'connection', {
      configurable: true,
      get() { throw new Error('connection getter exploded') },
    })
    assertJsonError(await callRoute(throwingGetter.route), 403, /trust check failed/i)
  } finally {
    for (const cleanup of throwingGetter.cleanups) cleanup()
  }
})

test('旧宿主：requestRejection / admit getter 抛错时 fail-closed 403 JSON', async () => {
  const throwingRequestRejection = await setupApi({
    connection: {
      get requestRejection() { throw new Error('requestRejection getter exploded') },
    },
  })
  try {
    assertJsonError(await callRoute(throwingRequestRejection.route), 403, /trust check failed/i)
  } finally {
    for (const cleanup of throwingRequestRejection.cleanups) cleanup()
  }

  const throwingAdmit = await setupApi({
    connection: {
      requestRejection: undefined,
      get admit() { throw new Error('admit getter exploded') },
    },
  })
  try {
    assertJsonError(await callRoute(throwingAdmit.route), 403, /trust check failed/i)
  } finally {
    for (const cleanup of throwingAdmit.cleanups) cleanup()
  }
})

test('旧宿主：requestRejection 可用时不读取 admit getter', async () => {
  const env = await setupApi({
    connection: {
      requestRejection: () => undefined,
      get admit() { throw new Error('admit getter exploded') },
    },
  })
  try {
    const res = await callRoute(env.route)
    assert.equal(res.status, 200)
  } finally {
    for (const cleanup of env.cleanups) cleanup()
  }
})
