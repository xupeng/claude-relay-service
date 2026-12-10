jest.mock('../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  security: jest.fn(),
  api: jest.fn(),
  database: jest.fn()
}))

jest.mock('../src/utils/upstreamErrorHelper', () => ({
  isTempUnavailable: jest.fn().mockResolvedValue(false)
}))

jest.mock('../src/services/requestDetailService', () => ({
  captureRequestDetail: jest.fn().mockResolvedValue()
}))

jest.mock('../src/services/account/openaiAccountService', () => ({
  getAllAccounts: jest.fn(),
  getAccount: jest.fn(),
  isTokenExpired: jest.fn().mockReturnValue(false)
}))

jest.mock('../src/services/account/openaiResponsesAccountService', () => ({
  getAllAccounts: jest.fn(),
  getAccount: jest.fn()
}))

jest.mock('../src/services/accountGroupService', () => ({
  getGroup: jest.fn(),
  getGroupMembers: jest.fn()
}))

jest.mock('../src/models/redis', () => ({
  getAllOpenAIAccounts: jest.fn(),
  getOpenAIAccount: jest.fn(),
  getAllOpenAIResponsesAccounts: jest.fn(),
  getOpenAIResponsesAccount: jest.fn(),
  getSessionAccountMapping: jest.fn(),
  setSessionAccountMapping: jest.fn().mockResolvedValue(),
  deleteSessionAccountMapping: jest.fn().mockResolvedValue(),
  getAccountGroup: jest.fn(),
  getAccountGroupMembers: jest.fn(),
  incrementTokenUsage: jest.fn().mockResolvedValue(),
  incrementDailyCost: jest.fn().mockResolvedValue(),
  getApiKey: jest.fn().mockResolvedValue(null),
  setApiKey: jest.fn().mockResolvedValue(),
  incrementAccountUsage: jest.fn().mockResolvedValue(),
  addUsageRecord: jest.fn().mockResolvedValue(),
  getClientSafe: jest.fn().mockReturnValue(null)
}))

const redis = require('../src/models/redis')
const openaiAccountService = require('../src/services/account/openaiAccountService')
const openaiResponsesAccountService = require('../src/services/account/openaiResponsesAccountService')
const accountGroupService = require('../src/services/accountGroupService')
const unifiedOpenAIScheduler = require('../src/services/scheduler/unifiedOpenAIScheduler')
const pricingService = require('../src/services/pricingService')
const CostCalculator = require('../src/utils/costCalculator')
const apiKeyService = require('../src/services/apiKeyService')
const { CLIENT_DEFINITIONS } = require('../src/validators/clientDefinitions')
const CodexCliValidator = require('../src/validators/clients/codexCliValidator')
const ClientValidator = require('../src/validators/clientValidator')
const modelPricingData = require('../resources/model-pricing/model_prices_and_context_window.json')

describe('Codex image integration support (scheduler, pricing, client validation)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    pricingService.pricingData = modelPricingData
  })

  afterAll(() => {
    pricingService.cleanup?.()
  })

  describe('unifiedOpenAIScheduler allowedAccountTypes filtering', () => {
    test('skips openai-responses accounts in shared pool when allowedAccountTypes is ["openai"]', async () => {
      jest.spyOn(unifiedOpenAIScheduler, '_isAccountAvailable').mockResolvedValue(true)
      jest.spyOn(unifiedOpenAIScheduler, 'isAccountRateLimited').mockResolvedValue(false)
      jest.spyOn(unifiedOpenAIScheduler, 'updateAccountLastUsed').mockResolvedValue()

      const openaiAcc = {
        id: 'codex-1',
        name: 'Codex Account',
        isActive: 'true',
        status: 'active',
        schedulable: 'true',
        priority: '50'
      }
      const respAcc = {
        id: 'resp-1',
        name: 'Responses Account',
        isActive: 'true',
        status: 'active',
        schedulable: 'true',
        priority: '1'
      }

      openaiAccountService.getAllAccounts.mockResolvedValue([openaiAcc])
      openaiResponsesAccountService.getAllAccounts.mockResolvedValue([respAcc])

      const selected = await unifiedOpenAIScheduler.selectAccountForApiKey(
        { id: 'k1', name: 'k1' },
        null,
        'gpt-image-2.6-sunburst',
        { allowedAccountTypes: ['openai'] }
      )

      expect(selected).toEqual({ accountId: 'codex-1', accountType: 'openai' })
      expect(openaiResponsesAccountService.getAllAccounts).not.toHaveBeenCalled()

      jest.restoreAllMocks()
    })

    test('skips disallowed sticky session mappings without deleting them', async () => {
      jest.spyOn(unifiedOpenAIScheduler, '_getSessionMapping').mockResolvedValue({
        accountId: 'resp-1',
        accountType: 'openai-responses'
      })
      const deleteSpy = jest
        .spyOn(unifiedOpenAIScheduler, '_deleteSessionMapping')
        .mockResolvedValue()
      jest.spyOn(unifiedOpenAIScheduler, '_isAccountAvailable').mockResolvedValue(true)
      jest.spyOn(unifiedOpenAIScheduler, 'isAccountRateLimited').mockResolvedValue(false)
      jest.spyOn(unifiedOpenAIScheduler, 'updateAccountLastUsed').mockResolvedValue()
      jest.spyOn(unifiedOpenAIScheduler, '_setSessionMapping').mockResolvedValue()

      openaiAccountService.getAllAccounts.mockResolvedValue([
        {
          id: 'codex-2',
          name: 'Codex 2',
          isActive: 'true',
          status: 'active',
          schedulable: 'true',
          priority: '50'
        }
      ])

      const selected = await unifiedOpenAIScheduler.selectAccountForApiKey(
        { id: 'k1', name: 'k1' },
        'session-hash-abc',
        'gpt-image-2.6-sunburst',
        { allowedAccountTypes: ['openai'] }
      )

      expect(selected).toEqual({ accountId: 'codex-2', accountType: 'openai' })
      expect(deleteSpy).not.toHaveBeenCalled()

      jest.restoreAllMocks()
    })

    test('skips openai-responses members inside account groups when allowedAccountTypes is ["openai"]', async () => {
      accountGroupService.getGroup.mockResolvedValue({
        id: 'grp-1',
        name: 'Mixed Group',
        platform: 'openai'
      })
      accountGroupService.getGroupMembers.mockResolvedValue(['resp-member-1', 'codex-member-2'])
      jest.spyOn(unifiedOpenAIScheduler, '_isAccountAvailable').mockResolvedValue(true)
      jest.spyOn(unifiedOpenAIScheduler, 'isAccountRateLimited').mockResolvedValue(false)
      jest.spyOn(unifiedOpenAIScheduler, 'updateAccountLastUsed').mockResolvedValue()

      openaiAccountService.getAccount.mockImplementation(async (id) => {
        if (id === 'codex-member-2') {
          return {
            id: 'codex-member-2',
            name: 'Codex Member',
            isActive: 'true',
            status: 'active',
            schedulable: 'true',
            priority: '50'
          }
        }
        return null
      })
      openaiResponsesAccountService.getAccount.mockResolvedValue({
        id: 'resp-member-1',
        name: 'Resp Member',
        isActive: 'true',
        status: 'active',
        schedulable: 'true',
        priority: '1'
      })

      const selected = await unifiedOpenAIScheduler.selectAccountForApiKey(
        { id: 'k-grp', name: 'k-grp', openaiAccountId: 'group:grp-1' },
        null,
        'gpt-image-2.6-sunburst',
        { allowedAccountTypes: ['openai'] }
      )

      expect(selected).toEqual({ accountId: 'codex-member-2', accountType: 'openai' })
      expect(openaiResponsesAccountService.getAccount).not.toHaveBeenCalled()

      jest.restoreAllMocks()
    })
  })

  describe('gpt-image-2* / 2.5* / 2.6* pricing and cost calculation', () => {
    test('includes gpt-image-2.6-sunburst and gpt-image-2.6-flare in pricing JSON', () => {
      expect(pricingService.getModelPricing('gpt-image-2.6-sunburst')).toMatchObject({
        litellm_provider: 'openai',
        mode: 'image_generation',
        input_cost_per_token: 5e-6,
        input_cost_per_image_token: 8e-6,
        cache_read_input_token_cost: 1.25e-6,
        cache_read_input_image_token_cost: 2e-6,
        output_cost_per_image_token: 3e-5
      })
      expect(pricingService.getModelPricing('gpt-image-2.6-flare')).toBeTruthy()
      expect(pricingService.getModelPricing('gpt-image-2.6-sunburst-2026-10-01')).toMatchObject({
        output_cost_per_image_token: 3e-5
      })
      expect(pricingService.getModelPricing('gpt-image-2-codex')).toMatchObject({
        output_cost_per_image_token: 3e-5
      })
    })

    test('CostCalculator charges output_cost_per_image_token and imageUsage breakdown without calling pricingService.calculateCost', () => {
      const calcSpy = jest.spyOn(pricingService, 'calculateCost')

      const simpleCost = CostCalculator.calculateCost(
        {
          input_tokens: 100000,
          output_tokens: 1000000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0
        },
        'gpt-image-2.6-sunburst'
      )
      expect(calcSpy).not.toHaveBeenCalled()
      expect(simpleCost.costs.input).toBeCloseTo(0.5, 6)
      expect(simpleCost.costs.output).toBeCloseTo(30.0, 6)
      expect(simpleCost.costs.total).toBeCloseTo(30.5, 6)

      const mixedCost = CostCalculator.calculateCost(
        {
          input_tokens: 750000,
          output_tokens: 1000000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 450000,
          imageUsage: {
            textInputTokens: 150000,
            imageInputTokens: 600000,
            textCacheReadTokens: 50000,
            imageCacheReadTokens: 400000,
            textOutputTokens: 0,
            imageOutputTokens: 1000000
          }
        },
        'gpt-image-2.6-sunburst'
      )
      expect(mixedCost.costs.input).toBeCloseTo(5.55, 6)
      expect(mixedCost.costs.cacheRead).toBeCloseTo(0.8625, 6)
      expect(mixedCost.costs.output).toBeCloseTo(30.0, 6)
      expect(mixedCost.costs.total).toBeCloseTo(36.4125, 6)

      calcSpy.mockRestore()
    })

    test('apiKeyService.recordUsage strips imageUsage before persisting request detail meta', async () => {
      const captureSpy = jest
        .spyOn(apiKeyService, '_captureRequestDetail')
        .mockResolvedValue(undefined)
      jest.spyOn(apiKeyService, 'calculateRatedCost').mockResolvedValue(36.4125)

      await apiKeyService.recordUsage(
        'key-1',
        750000,
        1000000,
        0,
        450000,
        'gpt-image-2.6-sunburst',
        'codex-1',
        'openai',
        null,
        {
          endpoint: '/openai/v1/images/edits',
          method: 'POST',
          statusCode: 200,
          stream: false,
          imageUsage: {
            textInputTokens: 150000,
            imageInputTokens: 600000,
            textCacheReadTokens: 50000,
            imageCacheReadTokens: 400000,
            textOutputTokens: 0,
            imageOutputTokens: 1000000
          }
        }
      )

      expect(captureSpy).toHaveBeenCalledTimes(1)
      const persistedMeta = captureSpy.mock.calls[0][2]
      expect(persistedMeta.imageUsage).toBeUndefined()
      expect(redis.incrementTokenUsage).toHaveBeenCalled()

      captureSpy.mockRestore()
    })
  })

  describe('CODEX_CLI allowedPathPrefixes and CodexCliValidator', () => {
    test('allows Codex CLI requests to /openai/(v1/)?images/(generations|edits) without session_id', () => {
      expect(CLIENT_DEFINITIONS.CODEX_CLI.allowedPathPrefixes).toEqual(
        expect.arrayContaining([
          '/openai/images/generations',
          '/openai/v1/images/generations',
          '/openai/images/edits',
          '/openai/v1/images/edits'
        ])
      )

      for (const path of [
        '/openai/images/generations',
        '/openai/v1/images/generations',
        '/openai/images/edits',
        '/openai/v1/images/edits'
      ]) {
        expect(
          CodexCliValidator.validate({
            path,
            headers: {
              'user-agent': 'codex_cli_rs/0.144.5',
              originator: 'codex_cli_rs'
            }
          })
        ).toBe(true)
      }

      const routeValidation = ClientValidator.validateRequest(['codex_cli'], {
        path: '/v1/images/edits',
        baseUrl: '/openai',
        originalUrl: '/openai/v1/images/edits',
        ip: '127.0.0.1',
        headers: {
          'user-agent': 'codex_cli_rs/0.144.5',
          originator: 'codex_cli_rs'
        }
      })
      expect(routeValidation.allowed).toBe(true)
      expect(routeValidation.matchedClient).toBe('codex_cli')

      expect(
        CodexCliValidator.validate({
          path: '/openai/v1/images/generations',
          headers: {
            'user-agent': 'codex_cli_rs/0.144.5',
            originator: 'wrong_originator'
          }
        })
      ).toBe(false)

      expect(
        CodexCliValidator.validate({
          path: '/openai/v1/responses',
          headers: {
            'user-agent': 'codex_cli_rs/0.144.5',
            originator: 'codex_cli_rs'
          },
          body: {
            instructions:
              'You are Codex, based on GPT-5. You are running as a coding agent in the Codex CLI'
          }
        })
      ).toBe(false)
    })
  })
})
