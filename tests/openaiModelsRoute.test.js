const express = require('express')
const request = require('supertest')

jest.mock('../config/config', () => ({}), { virtual: true })
jest.mock('../src/middleware/auth', () => ({
  authenticateApiKey: (req, res, next) => (req.apiKey ? next() : res.sendStatus(401))
}))
jest.mock('../src/services/apiKeyService', () => ({
  hasPermission: (permissions, permission) => permissions.includes(permission)
}))
jest.mock('../src/services/scheduler/unifiedOpenAIScheduler', () => ({}))
jest.mock('../src/services/account/openaiAccountService', () => ({}))
jest.mock('../src/services/account/openaiResponsesAccountService', () => ({}))
jest.mock('../src/services/relay/openaiResponsesRelayService', () => ({}))
jest.mock('../src/services/requestBodyRuleService', () => ({}))
jest.mock('../src/services/claudeRelayConfigService', () => ({}))
jest.mock('../src/models/redis', () => ({}))
jest.mock('../src/utils/rateLimitHelper', () => ({}))
jest.mock('../src/utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), security: jest.fn() }))

const openaiRoutes = require('../src/routes/openaiRoutes')
const modelService = require('../src/services/modelService')
const logger = require('../src/utils/logger')

function getModels(apiKey) {
  const app = express()
  app.use('/openai', (req, res, next) => {
    req.apiKey = apiKey
    next()
  })
  app.use('/openai', openaiRoutes)
  return request(app).get('/openai/v1/models')
}

describe('GET /openai/v1/models', () => {
  it('requires authentication', () => getModels().expect(401))

  it('rejects and logs keys without OpenAI permission', async () => {
    const { body } = await getModels({ id: 'key-123', permissions: ['claude'] }).expect(403)
    expect(body).toEqual({
      error: {
        message: 'This API key does not have permission to access OpenAI',
        type: 'permission_denied',
        code: 'permission_denied'
      }
    })
    expect(logger.security).toHaveBeenCalledWith(
      expect.stringMatching(/key-123.*\/openai\/v1\/models/)
    )
  })

  it('lists only OpenAI models including GPT Astra 6.3', async () => {
    const { body } = await getModels({ permissions: ['openai'] }).expect(200)
    expect(body.object).toBe('list')
    expect(body.data).toContainEqual(
      expect.objectContaining({ id: 'gpt-6.3-astra', object: 'model', created: expect.any(Number) })
    )
    expect(body.data.every((model) => model.owned_by === 'openai')).toBe(true)
  })

  it('hides only models restricted by the key', async () => {
    const { body } = await getModels({
      permissions: ['openai'],
      enableModelRestriction: true,
      restrictedModels: ['gpt-6.3-astra']
    }).expect(200)
    const ids = body.data.map((model) => model.id)
    expect(ids).not.toContain('gpt-6.3-astra')
    expect(ids).toContain('gpt-5.6-luna')
  })

  it('ignores the blacklist when restrictions are disabled', async () => {
    const { body } = await getModels({
      permissions: ['openai'],
      enableModelRestriction: false,
      restrictedModels: ['gpt-6.3-astra']
    }).expect(200)
    expect(body.data.map((model) => model.id)).toContain('gpt-6.3-astra')
  })

  it('returns an empty list when all OpenAI models are restricted', async () => {
    await getModels({
      permissions: ['openai'],
      enableModelRestriction: true,
      restrictedModels: modelService.getModelsByProvider('openai').map((model) => model.id)
    }).expect(200, { object: 'list', data: [] })
  })
})
