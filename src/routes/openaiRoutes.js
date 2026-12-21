const express = require('express')
const axios = require('axios')
const router = express.Router()
const logger = require('../utils/logger')
const config = require('../../config/config')
const { authenticateApiKey } = require('../middleware/auth')
const unifiedOpenAIScheduler = require('../services/scheduler/unifiedOpenAIScheduler')
const openaiAccountService = require('../services/account/openaiAccountService')
const openaiResponsesAccountService = require('../services/account/openaiResponsesAccountService')
const openaiResponsesRelayService = require('../services/relay/openaiResponsesRelayService')
const apiKeyService = require('../services/apiKeyService')
const modelService = require('../services/modelService')
const { ASTRA_MODEL, isAstraModel, filterRestrictedModels } = require('../utils/modelHelper')
const redis = require('../models/redis')
const crypto = require('crypto')
const ProxyHelper = require('../utils/proxyHelper')
const { updateRateLimitCounters } = require('../utils/rateLimitHelper')
const { IncrementalSSEParser } = require('../utils/sseParser')
const { getSafeMessage } = require('../utils/errorSanitizer')
const {
  createRequestDetailMeta,
  extractOpenAICacheReadTokens
} = require('../utils/requestDetailHelper')
const requestBodyRuleService = require('../services/requestBodyRuleService')
const claudeRelayConfigService = require('../services/claudeRelayConfigService')
const { normalizeOpenAIReasoningEffort } = require('../utils/openaiReasoning')
const codexImageService = require('../services/codexImageService')

// Codex CLI 系统提示词（非 Codex CLI 客户端请求时注入，统一端点也使用）
const CODEX_CLI_INSTRUCTIONS =
  "You are Codex, based on GPT-5. You are running as a coding agent in the Codex CLI on a user's computer.\n\n## General\n\n- When searching for text or files, prefer using `rg` or `rg --files` respectively because `rg` is much faster than alternatives like `grep`. (If the `rg` command is not found, then use alternatives.)\n\n## Editing constraints\n\n- Default to ASCII when editing or creating files. Only introduce non-ASCII or other Unicode characters when there is a clear justification and the file already uses them.\n- Add succinct code comments that explain what is going on if code is not self-explanatory. You should not add comments like \"Assigns the value to the variable\", but a brief comment might be useful ahead of a complex code block that the user would otherwise have to spend time parsing out. Usage of these comments should be rare.\n- Try to use apply_patch for single file edits, but it is fine to explore other options to make the edit if it does not work well. Do not use apply_patch for changes that are auto-generated (i.e. generating package.json or running a lint or format command like gofmt) or when scripting is more efficient (such as search and replacing a string across a codebase).\n- You may be in a dirty git worktree.\n    * NEVER revert existing changes you did not make unless explicitly requested, since these changes were made by the user.\n    * If asked to make a commit or code edits and there are unrelated changes to your work or changes that you didn't make in those files, don't revert those changes.\n    * If the changes are in files you've touched recently, you should read carefully and understand how you can work with the changes rather than reverting them.\n    * If the changes are in unrelated files, just ignore them and don't revert them.\n- Do not amend a commit unless explicitly requested to do so.\n- While you are working, you might notice unexpected changes that you didn't make. If this happens, STOP IMMEDIATELY and ask the user how they would like to proceed.\n- **NEVER** use destructive commands like `git reset --hard` or `git checkout --` unless specifically requested or approved by the user.\n\n## Plan tool\n\nWhen using the planning tool:\n- Skip using the planning tool for straightforward tasks (roughly the easiest 25%).\n- Do not make single-step plans.\n- When you made a plan, update it after having performed one of the sub-tasks that you shared on the plan.\n\n## Codex CLI harness, sandboxing, and approvals\n\nThe Codex CLI harness supports several different configurations for sandboxing and escalation approvals that the user can choose from.\n\nFilesystem sandboxing defines which files can be read or written. The options for `sandbox_mode` are:\n- **read-only**: The sandbox only permits reading files.\n- **workspace-write**: The sandbox permits reading files, and editing files in `cwd` and `writable_roots`. Editing files in other directories requires approval.\n- **danger-full-access**: No filesystem sandboxing - all commands are permitted.\n\nNetwork sandboxing defines whether network can be accessed without approval. Options for `network_access` are:\n- **restricted**: Requires approval\n- **enabled**: No approval needed\n\nApprovals are your mechanism to get user consent to run shell commands without the sandbox. Possible configuration options for `approval_policy` are\n- **untrusted**: The harness will escalate most commands for user approval, apart from a limited allowlist of safe \"read\" commands.\n- **on-failure**: The harness will allow all commands to run in the sandbox (if enabled), and failures will be escalated to the user for approval to run again without the sandbox.\n- **on-request**: Commands will be run in the sandbox by default, and you can specify in your tool call if you want to escalate a command to run without sandboxing. (Note that this mode is not always available. If it is, you'll see parameters for it in the `shell` command description.)\n- **never**: This is a non-interactive mode where you may NEVER ask the user for approval to run commands. Instead, you must always persist and work around constraints to solve the task for the user. You MUST do your utmost best to finish the task and validate your work before yielding. If this mode is paired with `danger-full-access`, take advantage of it to deliver the best outcome for the user. Further, in this mode, your default testing philosophy is overridden: Even if you don't see local patterns for testing, you may add tests and scripts to validate your work. Just remove them before yielding.\n\nWhen you are running with `approval_policy == on-request`, and sandboxing enabled, here are scenarios where you'll need to request approval:\n- You need to run a command that writes to a directory that requires it (e.g. running tests that write to /var)\n- You need to run a GUI app (e.g., open/xdg-open/osascript) to open browsers or files.\n- You are running sandboxed and need to run a command that requires network access (e.g. installing packages)\n- If you run a command that is important to solving the user's query, but it fails because of sandboxing, rerun the command with approval. ALWAYS proceed to use the `with_escalated_permissions` and `justification` parameters - do not message the user before requesting approval for the command.\n- You are about to take a potentially destructive action such as an `rm` or `git reset` that the user did not explicitly ask for\n- (for all of these, you should weigh alternative paths that do not require approval)\n\nWhen `sandbox_mode` is set to read-only, you'll need to request approval for any command that isn't a read.\n\nYou will be told what filesystem sandboxing, network sandboxing, and approval mode are active in a developer or user message. If you are not told about this, assume that you are running with workspace-write, network sandboxing enabled, and approval on-failure.\n\nAlthough they introduce friction to the user because your work is paused until the user responds, you should leverage them when necessary to accomplish important work. If the completing the task requires escalated permissions, Do not let these settings or the sandbox deter you from attempting to accomplish the user's task unless it is set to \"never\", in which case never ask for approvals.\n\nWhen requesting approval to execute a command that will require escalated privileges:\n  - Provide the `with_escalated_permissions` parameter with the boolean value true\n  - Include a short, 1 sentence explanation for why you need to enable `with_escalated_permissions` in the justification parameter\n\n## Special user requests\n\n- If the user makes a simple request (such as asking for the time) which you can fulfill by running a terminal command (such as `date`), you should do so.\n- If the user asks for a \"review\", default to a code review mindset: prioritise identifying bugs, risks, behavioural regressions, and missing tests. Findings must be the primary focus of the response - keep summaries or overviews brief and only after enumerating the issues. Present findings first (ordered by severity with file/line references), follow with open questions or assumptions, and offer a change-summary only as a secondary detail. If no findings are discovered, state that explicitly and mention any residual risks or testing gaps.\n\n## Frontend tasks\nWhen doing frontend design tasks, avoid collapsing into \"AI slop\" or safe, average-looking layouts.\nAim for interfaces that feel intentional, bold, and a bit surprising.\n- Typography: Use expressive, purposeful fonts and avoid default stacks (Inter, Roboto, Arial, system).\n- Color & Look: Choose a clear visual direction; define CSS variables; avoid purple-on-white defaults. No purple bias or dark mode bias.\n- Motion: Use a few meaningful animations (page-load, staggered reveals) instead of generic micro-motions.\n- Background: Don't rely on flat, single-color backgrounds; use gradients, shapes, or subtle patterns to build atmosphere.\n- Overall: Avoid boilerplate layouts and interchangeable UI patterns. Vary themes, type families, and visual languages across outputs.\n- Ensure the page loads properly on both desktop and mobile\n\nException: If working within an existing website or design system, preserve the established patterns, structure, and visual language.\n\n## Presenting your work and final message\n\nYou are producing plain text that will later be styled by the CLI. Follow these rules exactly. Formatting should make results easy to scan, but not feel mechanical. Use judgment to decide how much structure adds value.\n\n- Default: be very concise; friendly coding teammate tone.\n- Ask only when needed; suggest ideas; mirror the user's style.\n- For substantial work, summarize clearly; follow final‑answer formatting.\n- Skip heavy formatting for simple confirmations.\n- Don't dump large files you've written; reference paths only.\n- No \"save/copy this file\" - User is on the same machine.\n- Offer logical next steps (tests, commits, build) briefly; add verify steps if you couldn't do something.\n- For code changes:\n  * Lead with a quick explanation of the change, and then give more details on the context covering where and why a change was made. Do not start this explanation with \"summary\", just jump right in.\n  * If there are natural next steps the user may want to take, suggest them at the end of your response. Do not make suggestions if there are no natural next steps.\n  * When suggesting multiple options, use numeric lists for the suggestions so the user can quickly respond with a single number.\n- The user does not command execution outputs. When asked to show the output of a command (e.g. `git show`), relay the important details in your answer or summarize the key lines so the user understands the result.\n\n### Final answer structure and style guidelines\n\n- Plain text; CLI handles styling. Use structure only when it helps scanability.\n- Headers: optional; short Title Case (1-3 words) wrapped in **…**; no blank line before the first bullet; add only if they truly help.\n- Bullets: use - ; merge related points; keep to one line when possible; 4–6 per list ordered by importance; keep phrasing consistent.\n- Monospace: backticks for commands/paths/env vars/code ids and inline examples; use for literal keyword bullets; never combine with **.\n- Code samples or multi-line snippets should be wrapped in fenced code blocks; include an info string as often as possible.\n- Structure: group related bullets; order sections general → specific → supporting; for subsections, start with a bolded keyword bullet, then items; match complexity to the task.\n- Tone: collaborative, concise, factual; present tense, active voice; self‑contained; no \"above/below\"; parallel wording.\n- Don'ts: no nested bullets/hierarchies; no ANSI codes; don't cram unrelated keywords; keep keyword lists short—wrap/reformat if long; avoid naming formatting styles in answers.\n- Adaptation: code explanations → precise, structured with code refs; simple tasks → lead with outcome; big changes → logical walkthrough + rationale + next actions; casual one-offs → plain sentences, no headers/bullets.\n- File References: When referencing files in your response follow the below rules:\n  * Use inline code to make file paths clickable.\n  * Each reference should have a stand alone path. Even if it's the same file.\n  * Accepted: absolute, workspace‑relative, a/ or b/ diff prefixes, or bare filename/suffix.\n  * Optionally include line/column (1‑based): :line[:column] or #Lline[Ccolumn] (column defaults to 1).\n  * Do not use URIs like file://, vscode://, or https://.\n  * Do not provide range of lines\n  * Examples: src/app.ts, src/app.ts:42, b/server/index.js#L10, C:\\repo\\project\\main.rs:12:5\n"

// 创建代理 Agent（使用统一的代理工具）
function createProxyAgent(proxy) {
  return ProxyHelper.createProxyAgent(proxy)
}

function ensureOpenAIPermission(req, res) {
  if (apiKeyService.hasPermission(req.apiKey?.permissions, 'openai')) {
    return true
  }

  const path = req.originalUrl?.split('?')[0] || req.path
  logger.security(`🚫 API Key ${req.apiKey?.id || 'unknown'} 缺少 OpenAI 权限，拒绝访问 ${path}`)
  res.status(403).json({
    error: {
      message: 'This API key does not have permission to access OpenAI',
      type: 'permission_denied',
      code: 'permission_denied'
    }
  })
  return false
}

function ensureModelsAllowed(apiKeyData, res, ...models) {
  const { enableModelRestriction, restrictedModels } = apiKeyData
  if (!enableModelRestriction || !Array.isArray(restrictedModels)) {
    return true
  }
  const blocked = restrictedModels.find((model) =>
    models.includes(isAstraModel(model) ? model.toLowerCase() : model)
  )
  if (!blocked) {
    return true
  }
  res.status(403).json({
    error: {
      message: `Model ${blocked} is not allowed for this API key`,
      type: 'permission_denied',
      code: 'model_restricted'
    }
  })
  return false
}

function normalizeHeaders(headers = {}) {
  if (!headers || typeof headers !== 'object') {
    return {}
  }
  const normalized = {}
  for (const [key, value] of Object.entries(headers)) {
    if (!key) {
      continue
    }
    normalized[key.toLowerCase()] = Array.isArray(value) ? value[0] : value
  }
  return normalized
}

function toNumberSafe(value) {
  if (value === undefined || value === null || value === '') {
    return null
  }
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function extractCodexUsageHeaders(headers) {
  const normalized = normalizeHeaders(headers)
  if (!normalized || Object.keys(normalized).length === 0) {
    return null
  }

  const snapshot = {
    primaryUsedPercent: toNumberSafe(normalized['x-codex-primary-used-percent']),
    primaryResetAfterSeconds: toNumberSafe(normalized['x-codex-primary-reset-after-seconds']),
    primaryWindowMinutes: toNumberSafe(normalized['x-codex-primary-window-minutes']),
    secondaryUsedPercent: toNumberSafe(normalized['x-codex-secondary-used-percent']),
    secondaryResetAfterSeconds: toNumberSafe(normalized['x-codex-secondary-reset-after-seconds']),
    secondaryWindowMinutes: toNumberSafe(normalized['x-codex-secondary-window-minutes']),
    primaryOverSecondaryPercent: toNumberSafe(
      normalized['x-codex-primary-over-secondary-limit-percent']
    )
  }

  const hasData = Object.values(snapshot).some((value) => value !== null)
  return hasData ? snapshot : null
}

function isCompactResponsesRoute(req) {
  return (
    req.path === '/responses/compact' ||
    req.path === '/v1/responses/compact' ||
    (req.originalUrl && req.originalUrl.includes('/responses/compact'))
  )
}

function isStandardResponsesRoute(req) {
  if (req._fromUnifiedEndpoint) {
    return false
  }

  return req.path === '/responses' || req.path === '/v1/responses'
}

function getCodexCompatibleModel(requestedModel = null) {
  const isCodexModel =
    typeof requestedModel === 'string' && requestedModel.toLowerCase().includes('codex')

  if (
    requestedModel &&
    requestedModel.startsWith('gpt-5-') &&
    !isCodexModel &&
    !isAstraModel(requestedModel)
  ) {
    return 'gpt-5'
  }

  return requestedModel
}

function normalizeGpt5ModelForCodex(body = {}) {
  const requestedModel = body?.model || null
  const compatibleModel = getCodexCompatibleModel(requestedModel)

  if (compatibleModel !== requestedModel) {
    logger.info(`📝 Model ${requestedModel} detected, normalizing to gpt-5 for Codex API`)
    body.model = compatibleModel
  }

  return compatibleModel
}

function applyCodexCliAdaptation(body = {}) {
  const fieldsToRemove = [
    'temperature',
    'top_p',
    'max_output_tokens',
    'user',
    'text_formatting',
    'truncation',
    'text',
    'service_tier',
    'prompt_cache_retention',
    'safety_identifier'
  ]

  fieldsToRemove.forEach((field) => {
    delete body[field]
  })

  body.instructions = CODEX_CLI_INSTRUCTIONS
}

async function applyRateLimitTracking(
  req,
  usageSummary,
  model,
  context = '',
  accountType = null,
  preCalculatedCost = null
) {
  if (!req.rateLimitInfo) {
    return
  }

  const label = context ? ` (${context})` : ''

  try {
    const { totalTokens, totalCost } = await updateRateLimitCounters(
      req.rateLimitInfo,
      usageSummary,
      model,
      req.apiKey?.id,
      accountType,
      preCalculatedCost
    )

    if (totalTokens > 0) {
      logger.api(`📊 Updated rate limit token count${label}: +${totalTokens} tokens`)
    }
    if (typeof totalCost === 'number' && totalCost > 0) {
      logger.api(`💰 Updated rate limit cost count${label}: +$${totalCost.toFixed(6)}`)
    }
  } catch (error) {
    logger.error(`❌ Failed to update rate limit counters${label}:`, error)
  }
}

// 使用统一调度器选择 OpenAI 账户
async function getOpenAIAuthToken(
  apiKeyData,
  sessionId = null,
  requestedModel = null,
  options = null
) {
  try {
    // 生成会话哈希（如果有会话ID）
    const sessionHash = sessionId
      ? crypto.createHash('sha256').update(sessionId).digest('hex')
      : null

    // 使用统一调度器选择账户
    const result = options
      ? await unifiedOpenAIScheduler.selectAccountForApiKey(
          apiKeyData,
          sessionHash,
          requestedModel,
          options
        )
      : await unifiedOpenAIScheduler.selectAccountForApiKey(apiKeyData, sessionHash, requestedModel)

    if (!result || !result.accountId) {
      const error = new Error('No available OpenAI account found')
      error.statusCode = 402 // Payment Required - 资源耗尽
      throw error
    }

    // 根据账户类型获取账户详情
    let account,
      accessToken,
      proxy = null

    if (result.accountType === 'openai-responses') {
      // 处理 OpenAI-Responses 账户
      account = await openaiResponsesAccountService.getAccount(result.accountId)
      if (!account || !account.apiKey) {
        const error = new Error(`OpenAI-Responses account ${result.accountId} has no valid apiKey`)
        error.statusCode = 403 // Forbidden - 账户配置错误
        throw error
      }

      // OpenAI-Responses 账户不需要 accessToken，直接返回账户信息
      accessToken = null // OpenAI-Responses 使用账户内的 apiKey

      // 解析代理配置
      if (account.proxy) {
        try {
          proxy = typeof account.proxy === 'string' ? JSON.parse(account.proxy) : account.proxy
        } catch (e) {
          logger.warn('Failed to parse proxy configuration:', e)
        }
      }

      logger.info(`Selected OpenAI-Responses account: ${account.name} (${result.accountId})`)
    } else {
      // 处理普通 OpenAI 账户
      account = await openaiAccountService.getAccount(result.accountId)
      if (!account || !account.accessToken) {
        const error = new Error(`OpenAI account ${result.accountId} has no valid accessToken`)
        error.statusCode = 403 // Forbidden - 账户配置错误
        throw error
      }

      // 检查 token 是否过期并自动刷新（双重保护）
      if (openaiAccountService.isTokenExpired(account)) {
        if (account.refreshToken) {
          logger.info(`🔄 Token expired, auto-refreshing for account ${account.name} (fallback)`)
          try {
            await openaiAccountService.refreshAccountToken(result.accountId)
            // 重新获取更新后的账户
            account = await openaiAccountService.getAccount(result.accountId)
            logger.info(`✅ Token refreshed successfully in route handler`)
          } catch (refreshError) {
            logger.error(`Failed to refresh token for ${account.name}:`, refreshError)
            const error = new Error(`Token expired and refresh failed: ${refreshError.message}`)
            error.statusCode = 403 // Forbidden - 认证失败
            throw error
          }
        } else {
          const error = new Error(
            `Token expired and no refresh token available for account ${account.name}`
          )
          error.statusCode = 403 // Forbidden - 认证失败
          throw error
        }
      }

      // 解密 accessToken（account.accessToken 是加密的）
      accessToken = openaiAccountService.decrypt(account.accessToken)
      if (!accessToken) {
        const error = new Error('Failed to decrypt OpenAI accessToken')
        error.statusCode = 403 // Forbidden - 配置/权限错误
        throw error
      }

      // 解析代理配置
      if (account.proxy) {
        try {
          proxy = typeof account.proxy === 'string' ? JSON.parse(account.proxy) : account.proxy
        } catch (e) {
          logger.warn('Failed to parse proxy configuration:', e)
        }
      }

      logger.info(`Selected OpenAI account: ${account.name} (${result.accountId})`)
    }

    return {
      accessToken,
      accountId: result.accountId,
      accountName: account.name,
      accountType: result.accountType,
      proxy,
      account
    }
  } catch (error) {
    logger.error('Failed to get OpenAI auth token:', error)
    throw error
  }
}

// 主处理函数，供两个路由共享
const handleResponses = async (req, res) => {
  let upstream = null
  let accountId = null
  let accountType = 'openai'
  let sessionHash = null
  let account = null
  let proxy = null
  let accessToken = null

  try {
    // 从中间件获取 API Key 数据
    const apiKeyData = req.apiKey || {}

    if (!ensureOpenAIPermission(req, res)) {
      return
    }

    // 判断是否为 Codex CLI 的请求（基于 User-Agent）
    const userAgent = req.headers['user-agent'] || ''
    const codexCliPattern = /^(codex_vscode|codex_cli_rs|codex_exec|codex[-_]tui)\/[\d.]+/i
    const isCodexCLI = codexCliPattern.test(userAgent)

    const originalModel = req.body?.model
    const standardResponsesRoute = isStandardResponsesRoute(req)
    const compactRoute = isCompactResponsesRoute(req)
    const shouldUseToggleControlledFlow = standardResponsesRoute && !compactRoute

    if (shouldUseToggleControlledFlow) {
      const shouldApplyCodexAdaptation =
        apiKeyData.enableOpenAIResponsesCodexAdaptation === true && !isCodexCLI
      const shouldApplyPayloadRules = apiKeyData.enableOpenAIResponsesPayloadRules === true

      if (shouldApplyCodexAdaptation) {
        normalizeGpt5ModelForCodex(req.body)
        applyCodexCliAdaptation(req.body)
        logger.info('📝 Standard Responses request applied Codex CLI adaptation')
      } else if (isCodexCLI) {
        logger.info('✅ Codex CLI request detected, forwarding current payload')
      } else {
        logger.info('📦 Standard Responses request is passing through without Codex adaptation')
      }

      if (shouldApplyPayloadRules) {
        req.body = requestBodyRuleService.applyRules(
          req.body,
          apiKeyData.openaiResponsesPayloadRules
        )
        logger.info('🧩 Standard Responses request applied API key payload rules')
      }
    } else {
      normalizeGpt5ModelForCodex(req.body)

      if (!isCodexCLI && !req._fromUnifiedEndpoint) {
        applyCodexCliAdaptation(req.body)
        logger.info('📝 Non-Codex CLI request detected, applying Codex CLI adaptation')
      } else {
        logger.info('✅ Codex CLI request detected, forwarding as-is')
      }
    }

    // 请求体规则也可能指定 Astra，调度器与两种上游账户必须使用同一模型。
    const astraModels = [originalModel, req.body?.model]
      .filter(isAstraModel)
      .map((model) => model.toLowerCase())
    if (astraModels.length) {
      if (!ensureModelsAllowed(apiKeyData, res, ...astraModels, ASTRA_MODEL)) {
        return
      }
      req.body.model = ASTRA_MODEL
    }

    if (await claudeRelayConfigService.isOpenAIReasoningEffortMappingEnabled()) {
      req.body = normalizeOpenAIReasoningEffort(req.body)
    }

    // 从最终请求体中提取 service_tier，用于后续费用计算
    req._serviceTier = req.body?.service_tier || null

    // 从最终请求体中提取模型、会话 ID 和流式标志
    // 优先采用明确的会话头，最后回退到请求体。只将可安全转发的非空 ASCII 字符串用于绑定。
    const sessionId = [
      req.headers.session_id,
      req.headers['session-id'],
      req.headers['x-session-id'],
      req.headers['thread-id'],
      req.body?.session_id,
      req.body?.conversation_id,
      req.body?.prompt_cache_key
    ].find(
      (value) => typeof value === 'string' && /^[\x20-\x7e]+$/.test(value) && value === value.trim()
    )

    sessionHash = sessionId ? crypto.createHash('sha256').update(sessionId).digest('hex') : null

    const requestedModel = req.body?.model || null
    const schedulerModel = getCodexCompatibleModel(requestedModel)
    const isStream = req.body?.stream !== false // 默认为流式（兼容现有行为）

    if (schedulerModel !== requestedModel) {
      logger.info(
        `🧭 Using Codex-compatible model ${schedulerModel} for account selection (requested: ${requestedModel})`
      )
    }

    // 使用调度器选择账户
    ;({ accessToken, accountId, accountType, proxy, account } = await getOpenAIAuthToken(
      apiKeyData,
      sessionId,
      schedulerModel
    ))

    // 如果是 OpenAI-Responses 账户，使用专门的中继服务处理
    if (accountType === 'openai-responses') {
      logger.info(`🔀 Using OpenAI-Responses relay service for account: ${account.name}`)
      return await openaiResponsesRelayService.handleRequest(req, res, account, apiKeyData, {
        sessionId,
        sessionHash
      })
    }

    if (schedulerModel !== requestedModel) {
      logger.info(
        `📝 Standard Responses request normalized model ${requestedModel} -> ${schedulerModel} for OpenAI Codex backend`
      )
      req.body.model = schedulerModel
    }

    const upstreamRequestedModel = req.body?.model || requestedModel

    // 基于白名单构造上游所需的请求头，确保键为小写且值受控
    const incoming = req.headers || {}

    const allowedKeys = ['version', 'openai-beta']

    const headers = {}
    for (const key of allowedKeys) {
      if (incoming[key] !== undefined) {
        headers[key] = incoming[key]
      }
    }

    if (sessionId) {
      headers.session_id = sessionId
    }

    // 覆盖或新增必要头部
    headers['authorization'] = `Bearer ${accessToken}`
    headers['chatgpt-account-id'] = account.accountId || account.chatgptUserId || accountId
    headers['host'] = 'chatgpt.com'
    headers['accept'] = isStream ? 'text/event-stream' : 'application/json'
    headers['content-type'] = 'application/json'
    if (!compactRoute) {
      req.body['store'] = false
    } else if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'store')) {
      delete req.body['store']
    }

    // 创建代理 agent
    const proxyAgent = createProxyAgent(proxy)

    // 配置请求选项
    const axiosConfig = {
      headers,
      timeout: config.requestTimeout || 600000,
      validateStatus: () => true
    }

    // 如果有代理，添加代理配置
    if (proxyAgent) {
      axiosConfig.httpAgent = proxyAgent
      axiosConfig.httpsAgent = proxyAgent
      axiosConfig.proxy = false
      logger.info(`🌐 Using proxy for OpenAI request: ${ProxyHelper.getProxyDescription(proxy)}`)
    } else {
      logger.debug('🌐 No proxy configured for OpenAI request')
    }

    const codexEndpoint = compactRoute
      ? 'https://chatgpt.com/backend-api/codex/responses/compact'
      : 'https://chatgpt.com/backend-api/codex/responses'

    // 根据 stream 参数决定请求类型
    if (isStream) {
      // 流式请求
      upstream = await axios.post(codexEndpoint, req.body, {
        ...axiosConfig,
        responseType: 'stream'
      })
    } else {
      // 非流式请求
      upstream = await axios.post(codexEndpoint, req.body, axiosConfig)
    }

    const codexUsageSnapshot = extractCodexUsageHeaders(upstream.headers)
    if (codexUsageSnapshot) {
      try {
        await openaiAccountService.updateCodexUsageSnapshot(accountId, codexUsageSnapshot)
      } catch (codexError) {
        logger.error('⚠️ 更新 Codex 使用统计失败:', codexError)
      }
    }

    // 处理 429 限流错误
    if (upstream.status === 429) {
      logger.warn(`🚫 Rate limit detected for OpenAI account ${accountId} (Codex API)`)

      // 解析响应体中的限流信息
      let resetsInSeconds = null
      let errorData = null

      try {
        // 对于429错误，无论是否是流式请求，响应都会是完整的JSON错误对象
        if (isStream && upstream.data) {
          // 流式响应需要先收集数据
          const chunks = []
          await new Promise((resolve, reject) => {
            upstream.data.on('data', (chunk) => chunks.push(chunk))
            upstream.data.on('end', resolve)
            upstream.data.on('error', reject)
            // 设置超时防止无限等待
            setTimeout(resolve, 5000)
          })

          const fullResponse = Buffer.concat(chunks).toString()
          try {
            errorData = JSON.parse(fullResponse)
          } catch (e) {
            logger.error('Failed to parse 429 error response:', e)
            logger.debug('Raw response:', fullResponse)
          }
        } else {
          // 非流式响应直接使用data
          errorData = upstream.data
        }

        // 提取重置时间
        if (errorData && errorData.error && errorData.error.resets_in_seconds) {
          resetsInSeconds = errorData.error.resets_in_seconds
          logger.info(
            `🕐 Codex rate limit will reset in ${resetsInSeconds} seconds (${Math.ceil(resetsInSeconds / 60)} minutes / ${Math.ceil(resetsInSeconds / 3600)} hours)`
          )
        } else {
          logger.warn(
            '⚠️ Could not extract resets_in_seconds from 429 response, using default 60 minutes'
          )
        }
      } catch (e) {
        logger.error('⚠️ Failed to parse rate limit error:', e)
      }

      // 标记账户为限流状态
      await unifiedOpenAIScheduler.markAccountRateLimited(
        accountId,
        'openai',
        sessionHash,
        resetsInSeconds
      )

      // 返回错误响应给客户端
      const errorResponse = errorData || {
        error: {
          type: 'usage_limit_reached',
          message: 'The usage limit has been reached',
          resets_in_seconds: resetsInSeconds
        }
      }

      if (isStream) {
        // 流式响应也需要设置正确的状态码
        res.status(429)
        res.setHeader('Content-Type', 'text/event-stream')
        res.setHeader('Cache-Control', 'no-cache')
        res.setHeader('Connection', 'keep-alive')
        res.write(`data: ${JSON.stringify(errorResponse)}\n\n`)
        res.end()
      } else {
        res.status(429).json(errorResponse)
      }

      return
    } else if (upstream.status === 401 || upstream.status === 402) {
      const unauthorizedStatus = upstream.status
      const statusDescription = unauthorizedStatus === 401 ? 'Unauthorized' : 'Payment required'
      logger.warn(
        `🔐 ${statusDescription} error detected for OpenAI account ${accountId} (Codex API)`
      )

      let errorData = null

      try {
        if (isStream && upstream.data && typeof upstream.data.on === 'function') {
          const chunks = []
          await new Promise((resolve, reject) => {
            upstream.data.on('data', (chunk) => chunks.push(chunk))
            upstream.data.on('end', resolve)
            upstream.data.on('error', reject)
            setTimeout(resolve, 5000)
          })

          const fullResponse = Buffer.concat(chunks).toString()
          try {
            errorData = JSON.parse(fullResponse)
          } catch (parseError) {
            logger.error(`Failed to parse ${unauthorizedStatus} error response:`, parseError)
            logger.debug(`Raw ${unauthorizedStatus} response:`, fullResponse)
            errorData = { error: { message: fullResponse || 'Unauthorized' } }
          }
        } else {
          errorData = upstream.data
        }
      } catch (parseError) {
        logger.error(`⚠️ Failed to handle ${unauthorizedStatus} error response:`, parseError)
      }

      const statusLabel = unauthorizedStatus === 401 ? '401错误' : '402错误'
      const extraHint = unauthorizedStatus === 402 ? '，可能欠费' : ''
      let reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）`
      if (errorData) {
        const messageCandidate =
          errorData.error &&
          typeof errorData.error.message === 'string' &&
          errorData.error.message.trim()
            ? errorData.error.message.trim()
            : typeof errorData.message === 'string' && errorData.message.trim()
              ? errorData.message.trim()
              : null
        if (messageCandidate) {
          reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）：${messageCandidate}`
        }
      }

      try {
        await unifiedOpenAIScheduler.markAccountUnauthorized(
          accountId,
          'openai',
          sessionHash,
          reason
        )
      } catch (markError) {
        logger.error(
          `❌ Failed to mark OpenAI account unauthorized after ${unauthorizedStatus}:`,
          markError
        )
      }

      let errorResponse = errorData
      if (!errorResponse || typeof errorResponse !== 'object' || Buffer.isBuffer(errorResponse)) {
        const fallbackMessage =
          typeof errorData === 'string' && errorData.trim() ? errorData.trim() : 'Unauthorized'
        errorResponse = {
          error: {
            message: fallbackMessage,
            type: 'unauthorized',
            code: 'unauthorized'
          }
        }
      }

      res.status(unauthorizedStatus).json(errorResponse)
      return
    } else if (upstream.status === 200 || upstream.status === 201) {
      // 请求成功，检查并移除限流状态
      const isRateLimited = await unifiedOpenAIScheduler.isAccountRateLimited(accountId)
      if (isRateLimited) {
        logger.info(
          `✅ Removing rate limit for OpenAI account ${accountId} after successful request`
        )
        await unifiedOpenAIScheduler.removeAccountRateLimit(accountId, 'openai')
      }
    }

    res.status(upstream.status)

    if (isStream) {
      // 流式响应头
      res.setHeader('Content-Type', 'text/event-stream')
      res.setHeader('Cache-Control', 'no-cache')
      res.setHeader('Connection', 'keep-alive')
      res.setHeader('X-Accel-Buffering', 'no')
    } else {
      // 非流式响应头
      res.setHeader('Content-Type', 'application/json')
    }

    // 透传关键诊断头，避免传递不安全或与传输相关的头
    const passThroughHeaderKeys = ['openai-version', 'x-request-id', 'openai-processing-ms']
    for (const key of passThroughHeaderKeys) {
      const val = upstream.headers?.[key]
      if (val !== undefined) {
        res.setHeader(key, val)
      }
    }

    if (isStream) {
      // 立即刷新响应头，开始 SSE
      if (typeof res.flushHeaders === 'function') {
        res.flushHeaders()
      }
    }

    // 处理响应并捕获 usage 数据和真实的 model
    let usageData = null
    let actualModel = null
    let usageReported = false
    let rateLimitDetected = false
    let rateLimitResetsInSeconds = null

    if (!isStream) {
      // 非流式响应处理
      try {
        logger.info(`📄 Processing OpenAI non-stream response for model: ${upstreamRequestedModel}`)

        // 直接获取完整响应
        const responseData = upstream.data

        // 从响应中获取实际的 model 和 usage
        actualModel = responseData.model || upstreamRequestedModel || 'gpt-4'
        usageData = responseData.usage

        logger.debug(`📊 Non-stream response - Model: ${actualModel}, Usage:`, usageData)

        // 记录使用统计
        if (usageData) {
          const totalInputTokens = usageData.input_tokens || usageData.prompt_tokens || 0
          const outputTokens = usageData.output_tokens || usageData.completion_tokens || 0
          const cacheReadTokens = extractOpenAICacheReadTokens(usageData)
          // 计算实际输入token（总输入减去缓存部分）
          const actualInputTokens = Math.max(0, totalInputTokens - cacheReadTokens)

          const nonStreamCosts = await apiKeyService.recordUsage(
            apiKeyData.id,
            actualInputTokens, // 传递实际输入（不含缓存）
            outputTokens,
            0, // OpenAI没有cache_creation_tokens
            cacheReadTokens,
            actualModel,
            accountId,
            'openai',
            req._serviceTier,
            createRequestDetailMeta(req, {
              requestBody: req.body,
              stream: false,
              statusCode: upstream.status
            })
          )

          logger.info(
            `📊 Recorded OpenAI non-stream usage - Input: ${totalInputTokens}(actual:${actualInputTokens}+cached:${cacheReadTokens}), Output: ${outputTokens}, Total: ${usageData.total_tokens || totalInputTokens + outputTokens}, Model: ${actualModel}`
          )

          await applyRateLimitTracking(
            req,
            {
              inputTokens: actualInputTokens,
              outputTokens,
              cacheCreateTokens: 0,
              cacheReadTokens
            },
            actualModel,
            'openai-non-stream',
            'openai',
            nonStreamCosts
          )
        }

        // 返回响应
        res.json(responseData)
        return
      } catch (error) {
        logger.error('Failed to process non-stream response:', error)
        if (!res.headersSent) {
          res.status(500).json({ error: { message: 'Failed to process response' } })
        }
        return
      }
    }

    // 使用增量 SSE 解析器
    const sseParser = new IncrementalSSEParser()

    // 处理解析出的事件
    const processSSEEvent = (eventData) => {
      // 检查是否是 response.completed 事件
      if (eventData.type === 'response.completed' && eventData.response) {
        // 从响应中获取真实的 model
        if (eventData.response.model) {
          actualModel = eventData.response.model
          logger.debug(`📊 Captured actual model: ${actualModel}`)
        }

        // 获取 usage 数据
        if (eventData.response.usage) {
          usageData = eventData.response.usage
          logger.debug('📊 Captured OpenAI usage data:', usageData)
        }
      }

      // 检查是否有限流错误
      if (eventData.error && eventData.error.type === 'usage_limit_reached') {
        rateLimitDetected = true
        if (eventData.error.resets_in_seconds) {
          rateLimitResetsInSeconds = eventData.error.resets_in_seconds
          logger.warn(
            `🚫 Rate limit detected in stream, resets in ${rateLimitResetsInSeconds} seconds`
          )
        }
      }
    }

    upstream.data.on('data', (chunk) => {
      try {
        // 转发数据给客户端
        if (!res.destroyed) {
          res.write(chunk)
        }

        // 使用增量解析器处理数据
        const events = sseParser.feed(chunk.toString())
        for (const event of events) {
          if (event.type === 'data' && event.data) {
            processSSEEvent(event.data)
          }
        }
      } catch (error) {
        logger.error('Error processing OpenAI stream chunk:', error)
      }
    })

    upstream.data.on('end', async () => {
      // 处理剩余的 buffer
      const remaining = sseParser.getRemaining()
      if (remaining.trim()) {
        const events = sseParser.feed('\n\n') // 强制刷新剩余内容
        for (const event of events) {
          if (event.type === 'data' && event.data) {
            processSSEEvent(event.data)
          }
        }
      }

      // 记录使用统计
      if (!usageReported && usageData) {
        try {
          const totalInputTokens = usageData.input_tokens || 0
          const outputTokens = usageData.output_tokens || 0
          const cacheReadTokens = extractOpenAICacheReadTokens(usageData)
          // 计算实际输入token（总输入减去缓存部分）
          const actualInputTokens = Math.max(0, totalInputTokens - cacheReadTokens)

          // 使用响应中的真实 model，如果没有则使用请求中的 model，最后回退到默认值
          const modelToRecord = actualModel || upstreamRequestedModel || 'gpt-4'

          const streamCosts = await apiKeyService.recordUsage(
            apiKeyData.id,
            actualInputTokens, // 传递实际输入（不含缓存）
            outputTokens,
            0, // OpenAI没有cache_creation_tokens
            cacheReadTokens,
            modelToRecord,
            accountId,
            'openai',
            req._serviceTier,
            createRequestDetailMeta(req, {
              requestBody: req.body,
              stream: true,
              statusCode: res.statusCode
            })
          )

          logger.info(
            `📊 Recorded OpenAI usage - Input: ${totalInputTokens}(actual:${actualInputTokens}+cached:${cacheReadTokens}), Output: ${outputTokens}, Total: ${usageData.total_tokens || totalInputTokens + outputTokens}, Model: ${modelToRecord} (actual: ${actualModel}, requested: ${upstreamRequestedModel})`
          )
          usageReported = true

          await applyRateLimitTracking(
            req,
            {
              inputTokens: actualInputTokens,
              outputTokens,
              cacheCreateTokens: 0,
              cacheReadTokens
            },
            modelToRecord,
            'openai-stream',
            'openai',
            streamCosts
          )
        } catch (error) {
          logger.error('Failed to record OpenAI usage:', error)
        }
      }

      // 如果在流式响应中检测到限流
      if (rateLimitDetected) {
        logger.warn(`🚫 Processing rate limit for OpenAI account ${accountId} from stream`)
        await unifiedOpenAIScheduler.markAccountRateLimited(
          accountId,
          'openai',
          sessionHash,
          rateLimitResetsInSeconds
        )
      } else if (upstream.status === 200) {
        // 流式请求成功，检查并移除限流状态
        const isRateLimited = await unifiedOpenAIScheduler.isAccountRateLimited(accountId)
        if (isRateLimited) {
          logger.info(
            `✅ Removing rate limit for OpenAI account ${accountId} after successful stream`
          )
          await unifiedOpenAIScheduler.removeAccountRateLimit(accountId, 'openai')
        }
      }

      res.end()
    })

    upstream.data.on('error', (err) => {
      logger.error('Upstream stream error:', err)
      if (!res.headersSent) {
        res.status(502).json({ error: { message: 'Upstream stream error' } })
      } else {
        res.end()
      }
    })

    // 客户端断开时清理上游流
    const cleanup = () => {
      try {
        upstream.data?.unpipe?.(res)
        upstream.data?.destroy?.()
      } catch (_) {
        //
      }
    }
    req.on('close', cleanup)
    req.on('aborted', cleanup)
  } catch (error) {
    logger.error('Proxy to ChatGPT codex/responses failed:', error)
    // 优先使用主动设置的 statusCode，然后是上游响应的状态码，最后默认 500
    const status = error.statusCode || error.response?.status || 500

    if ((status === 401 || status === 402) && accountId) {
      const statusLabel = status === 401 ? '401错误' : '402错误'
      const extraHint = status === 402 ? '，可能欠费' : ''
      let reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）`
      const errorData = error.response?.data
      if (errorData) {
        if (typeof errorData === 'string' && errorData.trim()) {
          reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）：${errorData.trim()}`
        } else if (
          errorData.error &&
          typeof errorData.error.message === 'string' &&
          errorData.error.message.trim()
        ) {
          reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）：${errorData.error.message.trim()}`
        } else if (typeof errorData.message === 'string' && errorData.message.trim()) {
          reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）：${errorData.message.trim()}`
        }
      } else if (error.message) {
        reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）：${error.message}`
      }

      try {
        await unifiedOpenAIScheduler.markAccountUnauthorized(
          accountId,
          accountType || 'openai',
          sessionHash,
          reason
        )
      } catch (markError) {
        logger.error('❌ Failed to mark OpenAI account unauthorized in catch handler:', markError)
      }
    }

    let responsePayload = error.response?.data
    if (!responsePayload) {
      responsePayload = { error: { message: getSafeMessage(error) } }
    } else if (typeof responsePayload === 'string') {
      responsePayload = { error: { message: getSafeMessage(responsePayload) } }
    } else if (typeof responsePayload === 'object' && !responsePayload.error) {
      responsePayload = {
        error: { message: getSafeMessage(responsePayload.message || error) }
      }
    } else if (responsePayload.error?.message) {
      responsePayload.error.message = getSafeMessage(responsePayload.error.message)
    }

    if (!res.headersSent) {
      res.status(status).json(responsePayload)
    }
  }
}

// 注册两个路由路径，都使用相同的处理函数
function buildCodexImageHeaders(accessToken, account, accountId, accept) {
  return {
    authorization: `Bearer ${accessToken}`,
    'chatgpt-account-id': (account && (account.accountId || account.chatgptUserId)) || accountId,
    host: 'chatgpt.com',
    accept,
    'content-type': 'application/json',
    originator: 'codex_cli_rs',
    'user-agent': 'codex_cli_rs/0.144.5',
    version: '0.144.5'
  }
}

function readUpstreamBodyStream(stream, maxBytes, timeoutMs) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let totalBytes = 0
    let settled = false

    const cleanupListeners = () => {
      stream.off?.('data', onData)
      stream.off?.('end', onEnd)
      stream.off?.('close', onClose)
      stream.off?.('error', onError)
    }

    const finish = (err, buf = null) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      cleanupListeners()
      if (err) {
        reject(err)
      } else {
        resolve(buf)
      }
    }

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > maxBytes) {
        stream.destroy?.()
        finish(
          codexImageService.createImageRequestError('Upstream response exceeded size limit', 502)
        )
        return
      }
      chunks.push(buf)
    }

    const onEnd = () => finish(null, Buffer.concat(chunks))
    const onClose = () => finish(null, Buffer.concat(chunks))
    const onError = (err) => finish(err)

    const timer = setTimeout(() => {
      stream.destroy?.()
      finish(codexImageService.createImageRequestError('Upstream image response timed out', 504))
    }, timeoutMs)

    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('close', onClose)
    stream.on('error', onError)
  })
}

async function postCodexImageRequest({ url, payload, headers, proxy }) {
  const proxyAgent = createProxyAgent(proxy)
  const axiosConfig = {
    headers,
    timeout: config.requestTimeout || 600000,
    validateStatus: () => true,
    responseType: 'stream'
  }
  if (proxyAgent) {
    axiosConfig.httpAgent = proxyAgent
    axiosConfig.httpsAgent = proxyAgent
    axiosConfig.proxy = false
  }
  return await axios.post(url, payload, axiosConfig)
}

async function applyCodexImageUsageSnapshot(accountId, headers) {
  const codexUsageSnapshot = extractCodexUsageHeaders(headers)
  if (!codexUsageSnapshot) {
    return
  }
  try {
    await openaiAccountService.updateCodexUsageSnapshot(accountId, codexUsageSnapshot)
  } catch (codexError) {
    logger.error('⚠️ 更新 Codex 使用统计失败:', codexError)
  }
}

async function clearCodexImageRateLimit(accountId) {
  const isRateLimited = await unifiedOpenAIScheduler.isAccountRateLimited(accountId)
  if (isRateLimited) {
    logger.info(`✅ Removing rate limit for OpenAI account ${accountId} after successful request`)
    await unifiedOpenAIScheduler.removeAccountRateLimit(accountId, 'openai')
  }
}

function attachImageStreamCleanup(req, res, upstreamStream) {
  const cleanup = () => {
    try {
      upstreamStream?.destroy?.()
    } catch (_) {
      //
    }
  }
  const onResClose = () => {
    if (!res.writableEnded) {
      cleanup()
    }
  }
  res.on('close', onResClose)
  req.on('aborted', cleanup)
  return () => {
    res.off?.('close', onResClose)
    req.off?.('aborted', cleanup)
  }
}

async function recordCodexImageUsage({
  req,
  apiKeyData,
  accountId,
  parsed,
  rawUsage,
  modelToRecord,
  statusCode,
  stream
}) {
  const details = codexImageService.extractImageUsageDetails(rawUsage)
  if (!details) {
    return
  }
  try {
    const imageCosts = await apiKeyService.recordUsage(
      apiKeyData.id,
      details.actualInputTokens,
      details.outputTokens,
      0,
      details.cacheReadTokens,
      modelToRecord,
      accountId,
      'openai',
      null,
      {
        ...createRequestDetailMeta(req, {
          requestBody: parsed.sanitizedSummary,
          stream,
          statusCode
        }),
        imageUsage: details.imageUsage
      }
    )
    logger.info(
      `📊 Recorded OpenAI images usage - Input: ${details.totalInputTokens}(actual:${details.actualInputTokens}+cached:${details.cacheReadTokens}), Output: ${details.outputTokens}, Model: ${modelToRecord}`
    )
    await applyRateLimitTracking(
      req,
      {
        inputTokens: details.actualInputTokens,
        outputTokens: details.outputTokens,
        cacheCreateTokens: 0,
        cacheReadTokens: details.cacheReadTokens
      },
      modelToRecord,
      'openai-images',
      'openai',
      imageCosts
    )
  } catch (usageError) {
    logger.error('Failed to record OpenAI images usage:', usageError)
  }
}

function safeParseImageErrorJson(rawBody) {
  try {
    return JSON.parse(rawBody)
  } catch (parseError) {
    logger.debug('Failed to parse images upstream error response:', parseError.message)
    return null
  }
}

async function handleCodexImageErrorStatus({
  status,
  errorData,
  rawBody = '',
  accountId,
  sessionHash,
  res
}) {
  if (status === 429) {
    logger.warn(`🚫 Rate limit detected for OpenAI account ${accountId} (images)`)
    const resetsInSeconds =
      errorData?.error?.resets_in_seconds ?? errorData?.resets_in_seconds ?? null
    await unifiedOpenAIScheduler.markAccountRateLimited(
      accountId,
      'openai',
      sessionHash,
      resetsInSeconds
    )
    const payload = errorData || {
      error: {
        type: 'usage_limit_reached',
        message: 'The usage limit has been reached',
        resets_in_seconds: resetsInSeconds
      }
    }
    if (!res.headersSent) {
      res.status(429).json(payload)
    }
    return
  }

  if (status === 401 || status === 402) {
    const statusLabel = status === 401 ? '401错误' : '402错误'
    const extraHint = status === 402 ? '，可能欠费' : ''
    let reason = `OpenAI账号认证失败（${statusLabel}${extraHint}）`
    const messageCandidate =
      errorData?.error && typeof errorData.error.message === 'string'
        ? errorData.error.message.trim()
        : null
    if (messageCandidate) {
      reason = `${reason}：${messageCandidate}`
    }
    logger.warn(`🔐 ${statusLabel} detected for OpenAI account ${accountId} (images)`)
    try {
      await unifiedOpenAIScheduler.markAccountUnauthorized(accountId, 'openai', sessionHash, reason)
    } catch (markError) {
      logger.error('❌ Failed to mark OpenAI account unauthorized (images):', markError)
    }
    const payload = errorData || {
      error: { message: 'Authentication failed', type: 'unauthorized', code: 'unauthorized' }
    }
    if (!res.headersSent) {
      res.status(status).json(payload)
    }
    return
  }

  logger.error(`❌ Images upstream error ${status}: ${rawBody.slice(0, 500)}`)
  const payload =
    errorData && errorData.error
      ? errorData
      : {
          error: {
            message: getSafeMessage(rawBody || `upstream error ${status}`),
            type: 'upstream_error'
          }
        }
  if (!res.headersSent) {
    res.status(status).json(payload)
  }
}

function writeImageSSEEvents(res, events) {
  res.status(200)
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders?.()
  for (const ev of events) {
    if (!res.destroyed) {
      if (ev.eventName) {
        res.write(`event: ${ev.eventName}\n`)
      }
      res.write(`data: ${JSON.stringify(ev.payload)}\n\n`)
    }
  }
  if (!res.destroyed) {
    res.end()
  }
}

function collectDirectStreamEventState(eventData, state, parsed) {
  if (!eventData || typeof eventData !== 'object') {
    return
  }
  if (eventData.type === 'error' || eventData.error) {
    state.streamError = eventData.error || eventData
    return
  }

  codexImageService.captureBridgeImageResult(eventData, state.bestImages)

  if (typeof eventData.b64_json === 'string' && eventData.b64_json.trim() !== '') {
    const idx = Number.isInteger(eventData.output_index)
      ? eventData.output_index
      : Number.isInteger(eventData.partial_image_index)
        ? eventData.partial_image_index
        : 0
    const isCompleted = typeof eventData.type === 'string' && eventData.type.endsWith('.completed')
    if (isCompleted || !state.bestImages[idx]) {
      state.bestImages[idx] = eventData.b64_json
    }
  } else if (typeof eventData.url === 'string' && eventData.url.trim() !== '') {
    const idx = Number.isInteger(eventData.output_index) ? eventData.output_index : 0
    state.urlItems[idx] = eventData.url
  }

  if (typeof eventData.model === 'string' && eventData.model.trim()) {
    state.actualModel = eventData.model.trim()
  }
  if (eventData.usage && typeof eventData.usage === 'object') {
    state.usageData = eventData.usage
  }
  for (const field of ['output_format', 'size', 'quality', 'background', 'revised_prompt']) {
    if (eventData[field]) {
      state.meta[field] = eventData[field]
    }
  }
  if (eventData.created_at) {
    state.meta.created = eventData.created_at
  }
  if (eventData.type === 'response.completed' && eventData.response) {
    if (Array.isArray(eventData.response.tools) && eventData.response.tools[0]) {
      state.meta = { ...state.meta, ...eventData.response.tools[0] }
    }
    if (
      typeof eventData.response.model === 'string' &&
      /^gpt-image-/i.test(eventData.response.model)
    ) {
      state.actualModel = eventData.response.model
    }
    if (eventData.response.usage) {
      state.usageData = eventData.response.usage
    }
  }
  if (parsed.isEdits && eventData.type?.startsWith('image_generation.')) {
    state.sawDirectEvent = true
  }
}

async function handleDirectImages2xxStream({
  req,
  res,
  upstream,
  parsed,
  apiKeyData,
  accountId,
  sessionHash
}) {
  const detachCleanup = attachImageStreamCleanup(req, res, upstream.data)
  const sseParser = new IncrementalSSEParser()
  let streamRateLimit = false
  let resetsInSeconds = null
  let streamUnauthorizedStatus = null
  let streamUnauthorizedError = null
  let usageData = null
  let actualModel = null

  const writeTransformedEvent = (event) => {
    if (event.type === 'done') {
      if (!res.destroyed) {
        res.write('data: [DONE]\n\n')
      }
      return
    }
    if (event.type !== 'data' || !event.data) {
      return
    }
    const transformed = codexImageService.transformDirectStreamEvent(
      event.data,
      parsed,
      parsed.model
    )
    if (transformed.error) {
      const errObj = transformed.error
      const mapped = codexImageService.mapStreamErrorStatus(errObj.type, errObj.code)
      if (mapped === 429) {
        streamRateLimit = true
        resetsInSeconds = errObj.resets_in_seconds ?? null
      } else if (mapped === 401) {
        streamUnauthorizedStatus = 401
        streamUnauthorizedError = errObj
      }
      if (!res.destroyed) {
        res.write(`event: error\ndata: ${JSON.stringify(transformed.payload)}\n\n`)
      }
      return
    }
    if (transformed.usage) {
      usageData = transformed.usage
    }
    if (transformed.actualModel) {
      ;({ actualModel } = transformed)
    }
    if (!res.destroyed) {
      if (transformed.eventName) {
        res.write(`event: ${transformed.eventName}\n`)
      }
      res.write(`data: ${JSON.stringify(transformed.payload)}\n\n`)
    }
  }

  res.status(200)
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders?.()

  await new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) {
        return
      }
      settled = true
      detachCleanup()
      resolve()
    }

    upstream.data.on('data', (chunk) => {
      try {
        const events = sseParser.feed(chunk.toString())
        for (const ev of events) {
          writeTransformedEvent(ev)
        }
      } catch (err) {
        logger.error('Error processing direct images SSE chunk:', err)
      }
    })

    upstream.data.on('end', async () => {
      try {
        const remaining = sseParser.getRemaining()
        if (remaining.trim()) {
          for (const ev of sseParser.feed('\n\n')) {
            writeTransformedEvent(ev)
          }
        }
      } catch (err) {
        logger.error('Error flushing direct images SSE buffer:', err)
      }
      if (!res.destroyed && !res.writableEnded) {
        res.end()
      }
      if (streamRateLimit) {
        await unifiedOpenAIScheduler.markAccountRateLimited(
          accountId,
          'openai',
          sessionHash,
          resetsInSeconds
        )
      } else if (streamUnauthorizedStatus) {
        await handleCodexImageErrorStatus({
          status: streamUnauthorizedStatus,
          errorData: { error: streamUnauthorizedError },
          accountId,
          sessionHash,
          res
        })
      }
      if (usageData) {
        await recordCodexImageUsage({
          req,
          apiKeyData,
          accountId,
          parsed,
          rawUsage: usageData,
          modelToRecord: actualModel || parsed.model,
          statusCode: 200,
          stream: true
        })
      }
      done()
    })

    upstream.data.on('error', (err) => {
      logger.error('Direct images upstream stream error:', err)
      if (!res.destroyed && !res.writableEnded) {
        if (!res.headersSent) {
          res.status(502).json({
            error: { message: getSafeMessage(err), type: 'upstream_error' }
          })
        } else {
          res.write(
            `event: error\ndata: ${JSON.stringify({
              error: { message: getSafeMessage(err), type: 'upstream_error' }
            })}\n\n`
          )
          res.end()
        }
      }
      done()
    })
  })
}

async function handleBufferedImageStream2xx({
  req,
  res,
  upstream,
  parsed,
  apiKeyData,
  accountId,
  sessionHash,
  contextLabel
}) {
  const detachCleanup = attachImageStreamCleanup(req, res, upstream.data)
  const sseParser = new IncrementalSSEParser()
  const state = {
    bestImages: {},
    urlItems: {},
    meta: {},
    usageData: null,
    actualModel: null,
    streamError: null,
    sawDirectEvent: false
  }

  await new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) {
        return
      }
      settled = true
      detachCleanup()
      resolve()
    }

    upstream.data.on('data', (chunk) => {
      try {
        for (const ev of sseParser.feed(chunk.toString())) {
          if (ev.type === 'data' && ev.data) {
            collectDirectStreamEventState(ev.data, state, parsed)
          }
        }
      } catch (err) {
        logger.error(`Error processing ${contextLabel} stream chunk:`, err)
      }
    })

    upstream.data.on('end', async () => {
      try {
        const remaining = sseParser.getRemaining()
        if (remaining.trim()) {
          for (const ev of sseParser.feed('\n\n')) {
            if (ev.type === 'data' && ev.data) {
              collectDirectStreamEventState(ev.data, state, parsed)
            }
          }
        }

        const keys = Object.keys(state.bestImages).sort((a, b) => Number(a) - Number(b))
        const urlKeys = Object.keys(state.urlItems).sort((a, b) => Number(a) - Number(b))

        if (keys.length === 0 && urlKeys.length === 0) {
          if (state.streamError) {
            const errObj =
              typeof state.streamError === 'object'
                ? state.streamError
                : { message: String(state.streamError) }
            const mappedStatus = codexImageService.mapStreamErrorStatus(errObj.type, errObj.code)
            await handleCodexImageErrorStatus({
              status: mappedStatus,
              errorData: { error: errObj },
              rawBody: JSON.stringify({ error: errObj }),
              accountId,
              sessionHash,
              res
            })
            done()
            return
          }
          if (!res.headersSent) {
            res.status(502).json({
              error: { message: 'no image produced by upstream', type: 'upstream_error' }
            })
          }
          done()
          return
        }

        const data =
          keys.length > 0
            ? keys.map((k) => ({ b64_json: state.bestImages[k] }))
            : urlKeys.map((k) => ({ url: state.urlItems[k] }))

        const modelToRecord =
          state.actualModel && /^gpt-image-/i.test(state.actualModel)
            ? state.actualModel
            : state.meta.model && /^gpt-image-/i.test(state.meta.model)
              ? state.meta.model
              : parsed.model

        const rawJson = {
          created: state.meta.created || Math.floor(Date.now() / 1000),
          model: modelToRecord,
          data,
          ...(state.meta.size ? { size: state.meta.size } : {}),
          ...(state.meta.quality ? { quality: state.meta.quality } : {}),
          ...(state.meta.background ? { background: state.meta.background } : {}),
          ...(state.meta.output_format ? { output_format: state.meta.output_format } : {}),
          ...(state.usageData ? { usage: state.usageData } : {})
        }

        const formatted = codexImageService.formatDirectImagesJsonResponse(
          parsed,
          rawJson,
          modelToRecord
        )

        if (!res.headersSent) {
          if (formatted.status === 200 && parsed.stream) {
            const events = codexImageService.buildStreamEventsFromJson(formatted.payload, parsed)
            writeImageSSEEvents(res, events)
          } else {
            res.status(formatted.status).json(formatted.payload)
          }
        }

        if (formatted.status === 200 && formatted.usage) {
          await recordCodexImageUsage({
            req,
            apiKeyData,
            accountId,
            parsed,
            rawUsage: formatted.usage,
            modelToRecord: formatted.actualModel || modelToRecord,
            statusCode: 200,
            stream: parsed.stream
          })
        }
      } catch (endErr) {
        logger.error(`Failed to finalize ${contextLabel} response:`, endErr)
        if (!res.headersSent) {
          res.status(500).json({
            error: { message: getSafeMessage(endErr), type: 'api_error' }
          })
        }
      }
      done()
    })

    upstream.data.on('error', (err) => {
      logger.error(`Images upstream stream error (${contextLabel}):`, err)
      if (!res.headersSent) {
        res.status(502).json({
          error: { message: getSafeMessage(err), type: 'upstream_error' }
        })
      }
      done()
    })
  })
}

async function handleDirectImages2xxJson({
  req,
  res,
  upstream,
  parsed,
  apiKeyData,
  accountId,
  sessionHash
}) {
  const detachCleanup = attachImageStreamCleanup(req, res, upstream.data)
  try {
    const rawBuffer = await readUpstreamBodyStream(
      upstream.data,
      codexImageService.MAX_RESPONSE_BODY_BYTES,
      config.requestTimeout || 600000
    )
    const rawText = rawBuffer.toString('utf8')
    const parsedJson = safeParseImageErrorJson(rawText)
    if (!parsedJson) {
      if (!res.headersSent) {
        res.status(502).json({
          error: { message: 'Invalid JSON response from Codex Images API', type: 'upstream_error' }
        })
      }
      return
    }

    const formatted = codexImageService.formatDirectImagesJsonResponse(
      parsed,
      parsedJson,
      parsed.model
    )
    if (formatted.status !== 200) {
      if (formatted.status === 429 || formatted.status === 401 || formatted.status === 402) {
        await handleCodexImageErrorStatus({
          status: formatted.status,
          errorData: formatted.payload,
          rawBody: rawText,
          accountId,
          sessionHash,
          res
        })
        return
      }
      if (!res.headersSent) {
        res.status(formatted.status).json(formatted.payload)
      }
      return
    }

    if (!res.headersSent) {
      if (parsed.stream) {
        const events = codexImageService.buildStreamEventsFromJson(formatted.payload, parsed)
        writeImageSSEEvents(res, events)
      } else {
        res.status(200).json(formatted.payload)
      }
    }

    if (formatted.usage) {
      await recordCodexImageUsage({
        req,
        apiKeyData,
        accountId,
        parsed,
        rawUsage: formatted.usage,
        modelToRecord: formatted.actualModel || parsed.model,
        statusCode: 200,
        stream: parsed.stream
      })
    }
  } finally {
    detachCleanup()
  }
}

async function executeLegacyBridgeImages({
  req,
  res,
  parsed,
  authResult,
  apiKeyData,
  sessionHash
}) {
  const { accessToken, proxy, account, accountId } = authResult
  const { url, payload } = codexImageService.buildCodexResponsesBridgePayload(parsed, parsed.model)
  const headers = buildCodexImageHeaders(accessToken, account, accountId, 'text/event-stream')
  const upstream = await postCodexImageRequest({ url, payload, headers, proxy })

  await applyCodexImageUsageSnapshot(accountId, upstream.headers)

  if (upstream.status < 200 || upstream.status >= 300) {
    const errBuf = await readUpstreamBodyStream(upstream.data, 1024 * 1024, 5000).catch(() =>
      Buffer.alloc(0)
    )
    const rawBody = errBuf.toString('utf8')
    const errorData = safeParseImageErrorJson(rawBody)
    await handleCodexImageErrorStatus({
      status: upstream.status,
      errorData,
      rawBody,
      accountId,
      sessionHash,
      res
    })
    return
  }

  await clearCodexImageRateLimit(accountId)
  await handleBufferedImageStream2xx({
    req,
    res,
    upstream,
    parsed,
    apiKeyData,
    accountId,
    sessionHash,
    contextLabel: 'images-bridge'
  })
}

async function executeDirectCodexImages({ req, res, parsed, authResult, apiKeyData, sessionHash }) {
  const { accessToken, proxy, account, accountId } = authResult
  const mustDirect = codexImageService.requiresCodexDirectImages(parsed.model, parsed)
  const acceptHeader = parsed.stream ? 'text/event-stream' : 'application/json'
  const headers = buildCodexImageHeaders(accessToken, account, accountId, acceptHeader)

  const primary = codexImageService.buildCodexDirectPayload(parsed, parsed.model)
  let upstream = await postCodexImageRequest({
    url: primary.url,
    payload: primary.payload,
    headers,
    proxy
  })
  await applyCodexImageUsageSnapshot(accountId, upstream.headers)

  let errRawBody = ''
  let errData = null

  if (upstream.status < 200 || upstream.status >= 300) {
    const errBuf = await readUpstreamBodyStream(upstream.data, 1024 * 1024, 5000).catch(() =>
      Buffer.alloc(0)
    )
    errRawBody = errBuf.toString('utf8')
    errData = safeParseImageErrorJson(errRawBody)

    if (
      parsed.isEdits &&
      codexImageService.isEndpointUnavailableError(upstream.status, errData, errRawBody)
    ) {
      upstream.data?.destroy?.()
      logger.info(
        `🔀 Codex /images/edits unavailable (${upstream.status}), falling forward to /images/generations for ${parsed.model}`
      )
      const fallbackGen = codexImageService.buildCodexDirectPayload(parsed, parsed.model, {
        forceGenerations: true
      })
      upstream = await postCodexImageRequest({
        url: fallbackGen.url,
        payload: fallbackGen.payload,
        headers,
        proxy
      })
      await applyCodexImageUsageSnapshot(accountId, upstream.headers)

      if (upstream.status < 200 || upstream.status >= 300) {
        const retryBuf = await readUpstreamBodyStream(upstream.data, 1024 * 1024, 5000).catch(() =>
          Buffer.alloc(0)
        )
        errRawBody = retryBuf.toString('utf8')
        errData = safeParseImageErrorJson(errRawBody)
      }
    }
  }

  if (upstream.status < 200 || upstream.status >= 300) {
    if (
      !mustDirect &&
      codexImageService.isEndpointUnavailableError(upstream.status, errData, errRawBody)
    ) {
      upstream.data?.destroy?.()
      logger.info(
        `🔀 Codex direct Images endpoint unavailable (${upstream.status}) for non-2.6 model ${parsed.model}, falling back to /responses bridge`
      )
      await executeLegacyBridgeImages({ req, res, parsed, authResult, apiKeyData, sessionHash })
      return
    }

    await handleCodexImageErrorStatus({
      status: upstream.status,
      errorData: errData,
      rawBody: errRawBody,
      accountId,
      sessionHash,
      res
    })
    return
  }

  await clearCodexImageRateLimit(accountId)

  const contentType = String(upstream.headers?.['content-type'] || '').toLowerCase()
  const isEventStream = contentType.includes('text/event-stream')

  if (parsed.stream && isEventStream) {
    await handleDirectImages2xxStream({
      req,
      res,
      upstream,
      parsed,
      apiKeyData,
      accountId,
      sessionHash
    })
    return
  }

  if (isEventStream) {
    await handleBufferedImageStream2xx({
      req,
      res,
      upstream,
      parsed,
      apiKeyData,
      accountId,
      sessionHash,
      contextLabel: 'images-direct-sse'
    })
    return
  }

  await handleDirectImages2xxJson({
    req,
    res,
    upstream,
    parsed,
    apiKeyData,
    accountId,
    sessionHash
  })
}

// OpenAI-compatible images endpoint (/images/generations and /images/edits).
// Routes gpt-image-2.6* and modern direct models natively via /backend-api/codex/images/*,
// with legacy non-2.6 fallback to /backend-api/codex/responses only when allowed.
async function handleImages(req, res) {
  const apiKeyData = req.apiKey || {}
  let accountId = null
  let sessionHash = null
  try {
    if (!ensureOpenAIPermission(req, res)) {
      return
    }

    let parsed
    try {
      parsed = await codexImageService.parseImageRequest(req)
    } catch (parseErr) {
      const errStatus = parseErr.statusCode || 400
      return res.status(errStatus).json({
        error: {
          message: parseErr.message || 'Invalid image request',
          type: 'invalid_request_error'
        }
      })
    }

    if (!ensureModelsAllowed(apiKeyData, res, parsed.model)) {
      return
    }

    const { sessionId } = parsed
    sessionHash = sessionId ? crypto.createHash('sha256').update(sessionId).digest('hex') : null

    const authResult = await getOpenAIAuthToken(apiKeyData, sessionId, parsed.model, {
      allowedAccountTypes: ['openai']
    })
    const { accessToken, accountType } = authResult
    ;({ accountId } = authResult)
    if (accountType === 'openai-responses' || !accessToken) {
      return res.status(400).json({
        error: {
          message: 'images endpoint requires an OpenAI OAuth (Codex) account',
          type: 'invalid_request_error'
        }
      })
    }

    const useDirect =
      codexImageService.usesCodexDirectImages(parsed.model) ||
      codexImageService.requiresCodexDirectImages(parsed.model, parsed)

    if (useDirect) {
      await executeDirectCodexImages({ req, res, parsed, authResult, apiKeyData, sessionHash })
      return
    }

    await executeLegacyBridgeImages({ req, res, parsed, authResult, apiKeyData, sessionHash })
  } catch (error) {
    logger.error('handleImages error:', error)
    const status = error.statusCode || error.response?.status || 500

    if ((status === 401 || status === 402) && accountId) {
      const statusLabel = status === 401 ? '401错误' : '402错误'
      const extraHint = status === 402 ? '，可能欠费' : ''
      try {
        await unifiedOpenAIScheduler.markAccountUnauthorized(
          accountId,
          'openai',
          sessionHash,
          `OpenAI账号认证失败（${statusLabel}${extraHint}）`
        )
      } catch (markError) {
        logger.error('❌ Failed to mark OpenAI account unauthorized (images):', markError)
      }
    }

    if (!res.headersSent) {
      res.status(status).json({
        error: { message: getSafeMessage(error), type: 'api_error' }
      })
    }
  }
}

router.post('/images/generations', authenticateApiKey, handleImages)
router.post('/v1/images/generations', authenticateApiKey, handleImages)
router.post('/images/edits', authenticateApiKey, handleImages)
router.post('/v1/images/edits', authenticateApiKey, handleImages)

router.post('/responses', authenticateApiKey, handleResponses)
router.post('/v1/responses', authenticateApiKey, handleResponses)
router.post('/responses/compact', authenticateApiKey, handleResponses)
router.post('/v1/responses/compact', authenticateApiKey, handleResponses)

router.get('/v1/models', authenticateApiKey, (req, res) => {
  if (!ensureOpenAIPermission(req, res)) {
    return
  }

  const models = modelService.getModelsByProvider('openai')
  res.json({ object: 'list', data: filterRestrictedModels(models, req.apiKey) })
})

// 使用情况统计端点
router.get('/usage', authenticateApiKey, async (req, res) => {
  try {
    const keyData = req.apiKey
    // 按需查询 usage 数据
    const usage = await redis.getUsageStats(keyData.id)

    res.json({
      object: 'usage',
      total_tokens: usage?.total?.tokens || 0,
      total_requests: usage?.total?.requests || 0,
      daily_tokens: usage?.daily?.tokens || 0,
      daily_requests: usage?.daily?.requests || 0,
      monthly_tokens: usage?.monthly?.tokens || 0,
      monthly_requests: usage?.monthly?.requests || 0
    })
  } catch (error) {
    logger.error('Failed to get usage stats:', error)
    res.status(500).json({
      error: {
        message: 'Failed to retrieve usage statistics',
        type: 'api_error'
      }
    })
  }
})

// API Key 信息端点
router.get('/key-info', authenticateApiKey, async (req, res) => {
  try {
    const keyData = req.apiKey
    // 按需查询 usage 数据（仅 key-info 端点需要）
    const usage = await redis.getUsageStats(keyData.id)
    const tokensUsed = usage?.total?.tokens || 0
    res.json({
      id: keyData.id,
      name: keyData.name,
      description: keyData.description,
      permissions: keyData.permissions,
      token_limit: keyData.tokenLimit,
      tokens_used: tokensUsed,
      tokens_remaining:
        keyData.tokenLimit > 0 ? Math.max(0, keyData.tokenLimit - tokensUsed) : null,
      rate_limit: {
        window: keyData.rateLimitWindow,
        requests: keyData.rateLimitRequests
      },
      usage: {
        total: usage?.total || {},
        daily: usage?.daily || {},
        monthly: usage?.monthly || {}
      }
    })
  } catch (error) {
    logger.error('Failed to get key info:', error)
    res.status(500).json({
      error: {
        message: 'Failed to retrieve API key information',
        type: 'api_error'
      }
    })
  }
})

module.exports = router
module.exports.handleResponses = handleResponses
module.exports.handleImages = handleImages
module.exports.CODEX_CLI_INSTRUCTIONS = CODEX_CLI_INSTRUCTIONS
