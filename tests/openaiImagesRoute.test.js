const express = require('express')
const request = require('supertest')
const { PassThrough } = require('stream')

jest.mock('axios', () => ({
  post: jest.fn()
}))

jest.mock('../src/middleware/auth', () => ({
  authenticateApiKey: jest.fn((req, res, next) => next())
}))

jest.mock('../src/services/scheduler/unifiedOpenAIScheduler', () => ({
  selectAccountForApiKey: jest.fn(),
  isAccountRateLimited: jest.fn().mockResolvedValue(false),
  removeAccountRateLimit: jest.fn().mockResolvedValue(),
  markAccountRateLimited: jest.fn().mockResolvedValue(),
  markAccountUnauthorized: jest.fn().mockResolvedValue()
}))

jest.mock('../src/services/account/openaiAccountService', () => ({
  getAccount: jest.fn(),
  decrypt: jest.fn(),
  isTokenExpired: jest.fn().mockReturnValue(false),
  refreshAccountToken: jest.fn(),
  updateCodexUsageSnapshot: jest.fn().mockResolvedValue()
}))

jest.mock('../src/services/account/openaiResponsesAccountService', () => ({
  getAccount: jest.fn(),
  decrypt: jest.fn()
}))

jest.mock('../src/services/relay/openaiResponsesRelayService', () => ({
  handleRequest: jest.fn()
}))

jest.mock('../src/services/apiKeyService', () => ({
  hasPermission: jest.fn((permissions, perm) => {
    if (!permissions || permissions === 'all') {
      return permissions === 'all'
    }
    if (Array.isArray(permissions)) {
      return permissions.includes('all') || permissions.includes(perm)
    }
    return permissions === perm
  }),
  recordUsage: jest.fn().mockResolvedValue({
    realCost: 0.032,
    ratedCost: 0.032
  })
}))

jest.mock('../src/utils/rateLimitHelper', () => ({
  updateRateLimitCounters: jest.fn().mockResolvedValue({
    totalTokens: 1500,
    totalCost: 0.032
  })
}))

jest.mock('../src/services/requestBodyRuleService', () => ({
  evaluateRequestBodyRules: jest.fn(() => ({ applied: false, body: null }))
}))

jest.mock('../src/services/claudeRelayConfigService', () => ({
  getConfig: jest.fn().mockResolvedValue({})
}))

jest.mock('../src/models/redis', () => ({
  getApiKeyStats: jest.fn().mockResolvedValue({})
}))

jest.mock('../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  security: jest.fn(),
  api: jest.fn()
}))

const axios = require('axios')
const { authenticateApiKey } = require('../src/middleware/auth')
const unifiedOpenAIScheduler = require('../src/services/scheduler/unifiedOpenAIScheduler')
const openaiAccountService = require('../src/services/account/openaiAccountService')
const openaiResponsesAccountService = require('../src/services/account/openaiResponsesAccountService')
const apiKeyService = require('../src/services/apiKeyService')
const { updateRateLimitCounters } = require('../src/utils/rateLimitHelper')
const openaiRoutes = require('../src/routes/openaiRoutes')
const codexImageService = require('../src/services/codexImageService')

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
])

function createStreamResponse(status, body, headers = {}) {
  const stream = new PassThrough()
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  process.nextTick(() => {
    stream.end(Buffer.from(payload, 'utf8'))
  })
  return {
    status,
    headers,
    data: stream
  }
}

function createSSEStreamResponse(status, events, headers = {}) {
  const stream = new PassThrough()
  process.nextTick(() => {
    for (const chunk of events) {
      stream.write(chunk)
    }
    stream.end()
  })
  return {
    status,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', ...headers },
    data: stream
  }
}

function createApp(apiKeyOverride = null) {
  const app = express()
  app.use(express.json({ limit: '10mb' }))
  app.use((req, res, next) => {
    req.apiKey = apiKeyOverride || {
      id: 'key-1',
      name: 'test-image-key',
      permissions: ['openai']
    }
    req.rateLimitInfo = { windowMinutes: 60 }
    next()
  })
  app.use('/openai', openaiRoutes)
  return app
}

function setupDefaultCodexAccount(accountOverrides = {}) {
  const futureExpiry = new Date(Date.now() + 3600 * 1000).toISOString()
  unifiedOpenAIScheduler.selectAccountForApiKey.mockResolvedValue({
    accountId: 'acc-codex-1',
    accountType: 'openai'
  })
  openaiAccountService.getAccount.mockResolvedValue({
    id: 'acc-codex-1',
    name: 'codex-pool-1',
    accountId: 'chatgpt-acct-123',
    accessToken: 'enc-token',
    expiresAt: futureExpiry,
    proxy: null,
    ...accountOverrides
  })
  openaiAccountService.decrypt.mockReturnValue('oauth-secret-access-token')
}

describe('openaiRoutes Codex Images (/images/generations & /images/edits)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    setupDefaultCodexAccount()
    unifiedOpenAIScheduler.isAccountRateLimited.mockResolvedValue(false)
    authenticateApiKey.mockImplementation((req, res, next) => next())
  })

  test('routes gpt-image-2.6-sunburst generations directly to /backend-api/codex/images/generations', async () => {
    axios.post.mockResolvedValueOnce(
      createStreamResponse(
        200,
        {
          created: 1700000100,
          model: 'gpt-image-2.6-sunburst',
          data: [{ b64_json: TINY_PNG.toString('base64') }],
          usage: {
            input_tokens: 150,
            output_tokens: 1000,
            input_tokens_details: { cached_tokens: 30 }
          }
        },
        {
          'content-type': 'application/json',
          'x-codex-primary-used-percent': '12'
        }
      )
    )

    const app = createApp()
    const res = await request(app).post('/openai/v1/images/generations').send({
      model: 'gpt-image-2.6-sunburst',
      prompt: 'A brass astrolabe on oak table',
      size: '1024x1024',
      complexity: 'high',
      n: 1
    })

    expect(res.status).toBe(200)
    expect(res.body.model).toBe('gpt-image-2.6-sunburst')
    expect(res.body.data).toEqual([
      {
        b64_json: TINY_PNG.toString('base64'),
        model: 'gpt-image-2.6-sunburst'
      }
    ])

    expect(unifiedOpenAIScheduler.selectAccountForApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'key-1' }),
      null,
      'gpt-image-2.6-sunburst',
      { allowedAccountTypes: ['openai'] }
    )

    expect(axios.post).toHaveBeenCalledTimes(1)
    const [upstreamUrl, upstreamBody, axiosConfig] = axios.post.mock.calls[0]
    expect(upstreamUrl).toBe(codexImageService.CODEX_IMAGES_GENERATIONS_URL)
    expect(upstreamUrl).not.toBe(codexImageService.CODEX_RESPONSES_URL)
    expect(upstreamBody).toEqual({
      model: 'gpt-image-2.6-sunburst',
      prompt: 'A brass astrolabe on oak table',
      size: '1024x1024',
      complexity: 'high'
    })
    expect(axiosConfig.headers['OpenAI-Beta']).toBeUndefined()
    expect(axiosConfig.headers.authorization).toBe('Bearer oauth-secret-access-token')
    expect(axiosConfig.headers['chatgpt-account-id']).toBe('chatgpt-acct-123')

    expect(openaiAccountService.updateCodexUsageSnapshot).toHaveBeenCalledWith(
      'acc-codex-1',
      expect.objectContaining({
        primaryUsedPercent: 12
      })
    )

    expect(apiKeyService.recordUsage).toHaveBeenCalledWith(
      'key-1',
      120,
      1000,
      0,
      30,
      'gpt-image-2.6-sunburst',
      'acc-codex-1',
      'openai',
      null,
      expect.objectContaining({
        imageUsage: expect.objectContaining({
          textInputTokens: 120,
          textCacheReadTokens: 30,
          imageOutputTokens: 1000
        }),
        requestBody: expect.objectContaining({
          model: 'gpt-image-2.6-sunburst',
          imageCount: 0
        })
      })
    )

    expect(updateRateLimitCounters).toHaveBeenCalledWith(
      { windowMinutes: 60 },
      {
        inputTokens: 120,
        outputTokens: 1000,
        cacheCreateTokens: 0,
        cacheReadTokens: 30
      },
      'gpt-image-2.6-sunburst',
      'key-1',
      'openai',
      { realCost: 0.032, ratedCost: 0.032 }
    )
  })

  test('routes multipart /images/edits directly without base64 leakage in request metadata', async () => {
    axios.post.mockResolvedValueOnce(
      createStreamResponse(
        200,
        {
          created: 1700000200,
          model: 'gpt-image-2.6-sunburst',
          data: [{ b64_json: TINY_PNG.toString('base64') }],
          usage: {
            input_tokens: 500,
            output_tokens: 800,
            input_tokens_details: {
              text_tokens: 100,
              image_tokens: 400,
              cached_tokens: 100,
              cached_tokens_details: { image_tokens: 100 }
            }
          }
        },
        { 'content-type': 'application/json' }
      )
    )

    const app = createApp()
    const res = await request(app)
      .post('/openai/v1/images/edits')
      .field('model', 'gpt-image-2.6-sunburst')
      .field('prompt', 'Change frame color to matte black')
      .field('response_format', 'url')
      .attach('image', TINY_PNG, { filename: 'input.png', contentType: 'image/png' })
      .attach('mask', TINY_PNG, { filename: 'mask.png', contentType: 'image/png' })

    expect(res.status).toBe(200)
    expect(res.body.data[0].url).toMatch(/^data:image\/png;base64,/)
    expect(axios.post).toHaveBeenCalledTimes(1)

    const [upstreamUrl, upstreamBody] = axios.post.mock.calls[0]
    expect(upstreamUrl).toBe(codexImageService.CODEX_IMAGES_EDITS_URL)
    expect(upstreamBody).toEqual({
      model: 'gpt-image-2.6-sunburst',
      prompt: 'Change frame color to matte black',
      images: [{ image_url: `data:image/png;base64,${TINY_PNG.toString('base64')}` }],
      mask: { image_url: `data:image/png;base64,${TINY_PNG.toString('base64')}` }
    })

    const recordedMeta = apiKeyService.recordUsage.mock.calls[0][9]
    expect(recordedMeta.requestBody).toEqual(
      expect.objectContaining({
        isEdits: true,
        multipart: true,
        imageCount: 1,
        hasMask: true,
        hasMarkup: false
      })
    )
    expect(JSON.stringify(recordedMeta.requestBody)).not.toContain(TINY_PNG.toString('base64'))
  })

  test('falls forward from /images/edits to /images/generations on 405 without downgrading model', async () => {
    axios.post
      .mockResolvedValueOnce(
        createStreamResponse(405, { error: { message: 'Method Not Allowed' } })
      )
      .mockResolvedValueOnce(
        createStreamResponse(
          200,
          {
            created: 1700000300,
            model: 'gpt-image-2.6-sunburst',
            data: [{ b64_json: TINY_PNG.toString('base64') }],
            usage: { input_tokens: 200, output_tokens: 400 }
          },
          { 'content-type': 'application/json' }
        )
      )

    const app = createApp()
    const res = await request(app)
      .post('/openai/images/edits')
      .send({
        model: 'gpt-image-2.6-sunburst',
        prompt: 'Add soft vignette',
        images: [{ image_url: `data:image/png;base64,${TINY_PNG.toString('base64')}` }],
        markup: { image_url: 'https://example.com/markup.png' }
      })

    expect(res.status).toBe(200)
    expect(axios.post).toHaveBeenCalledTimes(2)
    expect(axios.post.mock.calls[0][0]).toBe(codexImageService.CODEX_IMAGES_EDITS_URL)
    expect(axios.post.mock.calls[1][0]).toBe(codexImageService.CODEX_IMAGES_GENERATIONS_URL)
    expect(axios.post.mock.calls[1][1]).toMatchObject({
      model: 'gpt-image-2.6-sunburst',
      images: [{ image_url: `data:image/png;base64,${TINY_PNG.toString('base64')}` }],
      markup: { image_url: 'https://example.com/markup.png' }
    })
  })

  test('NEVER falls back to /backend-api/codex/responses for gpt-image-2.6-sunburst or model_not_found', async () => {
    axios.post.mockResolvedValueOnce(
      createStreamResponse(404, {
        error: {
          code: 'model_not_found',
          type: 'invalid_request_error',
          message: 'The model `gpt-image-2.6-sunburst` does not exist or you do not have access'
        }
      })
    )

    const app = createApp()
    const res1 = await request(app)
      .post('/openai/v1/images/edits')
      .send({
        model: 'gpt-image-2.6-sunburst',
        prompt: 'Edit',
        images: ['https://example.com/in.png']
      })

    expect(res1.status).toBe(404)
    expect(res1.body.error.code).toBe('model_not_found')
    // Must not fall forward to /generations or fall back to /responses on model_not_found
    expect(axios.post).toHaveBeenCalledTimes(1)

    jest.clearAllMocks()
    setupDefaultCodexAccount()
    axios.post.mockResolvedValueOnce(
      createStreamResponse(404, { error: { message: 'Endpoint not enabled' } })
    )

    const res2 = await request(app).post('/openai/v1/images/generations').send({
      model: 'gpt-image-2.6-flare',
      prompt: 'Should fail explicitly instead of falling back'
    })

    expect(res2.status).toBe(404)
    expect(axios.post).toHaveBeenCalledTimes(1)
    expect(axios.post.mock.calls[0][0]).toBe(codexImageService.CODEX_IMAGES_GENERATIONS_URL)
  })

  test('falls back to /responses bridge ONLY for non-2.6 models when direct endpoint is 404/405', async () => {
    axios.post
      .mockResolvedValueOnce(
        createStreamResponse(404, { error: { message: 'Direct images disabled on tier' } })
      )
      .mockResolvedValueOnce(
        createSSEStreamResponse(200, [
          'data: {"type":"response.output_item.done","output_index":0,"item":{"type":"image_generation_call","result":"AQID","model":"gpt-image-2-codex"}}\n\n',
          'data: {"type":"response.completed","response":{"model":"gpt-5.6-luna","tools":[{"type":"image_generation","model":"gpt-image-2-codex","size":"1024x1024"}],"usage":{"input_tokens":80,"output_tokens":500}}}\n\n'
        ])
      )

    const app = createApp()
    const res = await request(app).post('/openai/v1/images/generations').send({
      model: 'gpt-image-2',
      prompt: 'Fallback allowed for legacy gpt-image-2'
    })

    expect(res.status).toBe(200)
    expect(axios.post).toHaveBeenCalledTimes(2)
    expect(axios.post.mock.calls[0][0]).toBe(codexImageService.CODEX_IMAGES_GENERATIONS_URL)
    expect(axios.post.mock.calls[1][0]).toBe(codexImageService.CODEX_RESPONSES_URL)
    expect(axios.post.mock.calls[1][1].model).toBe('gpt-5.6-luna')
    // Must record billed image model, never the carrier LLM gpt-5.6-luna
    expect(apiKeyService.recordUsage.mock.calls[0][5]).toBe('gpt-image-2-codex')
  })

  test('streams SSE for /images/edits and rewrites event names + tracks usage', async () => {
    axios.post.mockResolvedValueOnce(
      createSSEStreamResponse(200, [
        'event: image_generation.partial_image\ndata: {"type":"image_generation.partial_image","partial_image_index":0,"b64_json":"cGFydA=="}\n\n',
        'event: image_generation.completed\ndata: {"type":"image_generation.completed","b64_json":"ZmluYWw=","output_format":"png","usage":{"input_tokens":50,"output_tokens":200}}\n\n'
      ])
    )

    const app = createApp()
    const res = await request(app)
      .post('/openai/v1/images/edits')
      .send({
        model: 'gpt-image-2.6-sunburst',
        prompt: 'Stream edit',
        images: ['https://example.com/a.png'],
        stream: true
      })

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toContain('text/event-stream')
    expect(res.text).toContain('event: image_edit.partial_image')
    expect(res.text).toContain('event: image_edit.completed')
    expect(res.text).toContain('"model":"gpt-image-2.6-sunburst"')
    expect(apiKeyService.recordUsage).toHaveBeenCalledWith(
      'key-1',
      50,
      200,
      0,
      0,
      'gpt-image-2.6-sunburst',
      'acc-codex-1',
      'openai',
      null,
      expect.objectContaining({ stream: true })
    )
  })

  test('converts direct JSON upstream into SSE events when client requests stream: true', async () => {
    axios.post.mockResolvedValueOnce(
      createStreamResponse(
        200,
        {
          created: 1700000400,
          model: 'gpt-image-2.6-sunburst',
          data: [{ b64_json: TINY_PNG.toString('base64') }],
          usage: { input_tokens: 40, output_tokens: 150 }
        },
        { 'content-type': 'application/json' }
      )
    )

    const app = createApp()
    const res = await request(app).post('/openai/v1/images/generations').send({
      model: 'gpt-image-2.6-sunburst',
      prompt: 'JSON to SSE',
      stream: true
    })

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toContain('text/event-stream')
    expect(res.text).toContain('event: image_generation.completed')
    expect(res.text).toContain(TINY_PNG.toString('base64'))
  })

  test('enforces permissions, model restriction, Codex account requirement, 429 rate-limit, and 401/402 unauthorized', async () => {
    // 1. Missing OpenAI permission -> 403
    const noPermApp = createApp({ id: 'k-noperm', permissions: ['claude'] })
    const permRes = await request(noPermApp)
      .post('/openai/v1/images/generations')
      .send({ model: 'gpt-image-2.6-sunburst', prompt: 'hi' })
    expect(permRes.status).toBe(403)
    expect(axios.post).not.toHaveBeenCalled()

    // 2. Restricted model -> 403
    const restrictedApp = createApp({
      id: 'k-restrict',
      permissions: ['openai'],
      enableModelRestriction: true,
      restrictedModels: ['gpt-image-2.6-sunburst']
    })
    const restrictRes = await request(restrictedApp)
      .post('/openai/v1/images/generations')
      .send({ model: 'gpt-image-2.6-sunburst', prompt: 'hi' })
    expect(restrictRes.status).toBe(403)
    expect(restrictRes.body.error.code).toBe('model_restricted')
    expect(axios.post).not.toHaveBeenCalled()

    // 3. Bound to openai-responses -> 400
    unifiedOpenAIScheduler.selectAccountForApiKey.mockResolvedValueOnce({
      accountId: 'acc-resp-1',
      accountType: 'openai-responses'
    })
    openaiResponsesAccountService.getAccount.mockResolvedValueOnce({
      id: 'acc-resp-1',
      name: 'resp-1',
      apiKey: 'sk-resp-secret'
    })
    const app = createApp()
    const acctRes = await request(app)
      .post('/openai/v1/images/generations')
      .send({ model: 'gpt-image-2.6-sunburst', prompt: 'hi' })
    expect(acctRes.status).toBe(400)
    expect(axios.post).not.toHaveBeenCalled()

    // 4. Upstream 429 marks rate-limited
    setupDefaultCodexAccount()
    axios.post.mockResolvedValueOnce(
      createStreamResponse(429, {
        error: { type: 'usage_limit_reached', message: 'limit', resets_in_seconds: 1800 }
      })
    )
    const rateRes = await request(app)
      .post('/openai/v1/images/generations')
      .send({ model: 'gpt-image-2.6-sunburst', prompt: 'hi' })
    expect(rateRes.status).toBe(429)
    expect(unifiedOpenAIScheduler.markAccountRateLimited).toHaveBeenCalledWith(
      'acc-codex-1',
      'openai',
      null,
      1800
    )

    // 5. Upstream 401 marks unauthorized without leaking secret access token
    axios.post.mockResolvedValueOnce(
      createStreamResponse(401, { error: { message: 'token expired', code: 'unauthorized' } })
    )
    const authRes = await request(app)
      .post('/openai/v1/images/generations')
      .send({ model: 'gpt-image-2.6-sunburst', prompt: 'hi' })
    expect(authRes.status).toBe(401)
    expect(unifiedOpenAIScheduler.markAccountUnauthorized).toHaveBeenCalledWith(
      'acc-codex-1',
      'openai',
      null,
      expect.stringContaining('401错误')
    )

    // 5b. Upstream 402 marks unauthorized without leaking oauth secret access token
    axios.post.mockResolvedValueOnce(
      createStreamResponse(402, {
        error: { message: 'payment required', code: 'insufficient_quota' }
      })
    )
    const payRes = await request(app)
      .post('/openai/v1/images/generations')
      .send({ model: 'gpt-image-2.6-flare', prompt: 'flare test' })
    expect(payRes.status).toBe(402)
    expect(JSON.stringify(payRes.body)).not.toContain('oauth-secret-access-token')
    expect(unifiedOpenAIScheduler.markAccountUnauthorized).toHaveBeenCalledWith(
      'acc-codex-1',
      'openai',
      null,
      expect.stringContaining('402错误')
    )

    // 6. Clearing rate limit after a subsequent 200 (also verifying gpt-image-2.6-flare)
    unifiedOpenAIScheduler.isAccountRateLimited.mockResolvedValueOnce(true)
    axios.post.mockResolvedValueOnce(
      createStreamResponse(
        200,
        {
          created: 1700000500,
          model: 'gpt-image-2.6-flare',
          data: [{ b64_json: TINY_PNG.toString('base64') }],
          usage: { input_tokens: 10, output_tokens: 20 }
        },
        { 'content-type': 'application/json' }
      )
    )
    const okAfterRl = await request(app)
      .post('/openai/v1/images/generations')
      .send({ model: 'gpt-image-2.6-flare', prompt: 'ok' })
    expect(okAfterRl.status).toBe(200)
    expect(okAfterRl.body.model).toBe('gpt-image-2.6-flare')
    expect(unifiedOpenAIScheduler.removeAccountRateLimit).toHaveBeenCalledWith(
      'acc-codex-1',
      'openai'
    )
    expect(apiKeyService.recordUsage).toHaveBeenCalledWith(
      'key-1',
      10,
      20,
      0,
      0,
      'gpt-image-2.6-flare',
      'acc-codex-1',
      'openai',
      null,
      expect.any(Object)
    )
  })
})
