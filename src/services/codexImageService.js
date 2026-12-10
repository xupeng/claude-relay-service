const DEFAULT_IMAGE_MODEL = 'gpt-image-2'
const DEFAULT_LEGACY_RESPONSES_MAIN_MODEL = 'gpt-5.6-luna'

const CODEX_IMAGES_GENERATIONS_URL = 'https://chatgpt.com/backend-api/codex/images/generations'
const CODEX_IMAGES_EDITS_URL = 'https://chatgpt.com/backend-api/codex/images/edits'
const CODEX_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses'

const MAX_INPUT_IMAGES = 16
const MAX_UPLOAD_PART_BYTES = 50 * 1024 * 1024
const MAX_TOTAL_UPLOAD_BYTES = 100 * 1024 * 1024
const MAX_RESPONSE_BODY_BYTES = 160 * 1024 * 1024

const VERBATIM_IMAGE_INSTRUCTIONS =
  "When invoking the image_generation tool, use the user's image prompt verbatim. Do not rewrite, expand, summarize, embellish, translate, normalize punctuation, or add or remove visual details or constraints. Preserve the original language, wording, capitalization, quotes, and punctuation exactly."

const CODEX_DIRECT_IMAGE_MODELS = new Set([
  'gpt-image-1.5',
  'gpt-image-2',
  'gpt-image-2-2026-04-21',
  'gpt-image-2.5-flare',
  'gpt-image-2.5-sunburst',
  'gpt-image-2.5-flare-2026-09-08',
  'gpt-image-2.5-sunburst-2026-09-08'
])

const STRING_OPTION_FIELDS = [
  'size',
  'quality',
  'complexity',
  'background',
  'output_format',
  'moderation',
  'input_fidelity',
  'style'
]

const INTEGER_OPTION_FIELDS = [
  { key: 'output_compression', min: 0, max: 100 },
  { key: 'partial_images', min: 0, max: 10 },
  { key: 'frame_count', min: 1, max: 1000 },
  { key: 'frame_duration_ms', min: 1, max: 600000 }
]

const OUTPUT_FORMAT_MIME_MAP = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml'
}

/**
 * Create an HTTP error with an explicit statusCode for invalid image requests.
 * @param {string} message
 * @param {number} statusCode
 * @returns {Error}
 */
function createImageRequestError(message, statusCode = 400) {
  const err = new Error(message)
  err.statusCode = statusCode
  err.errorType = 'invalid_request_error'
  return err
}

function getLegacyResponsesMainModel() {
  const override = (process.env.CRS_IMAGES_MAIN_MODEL || '').trim()
  return override || DEFAULT_LEGACY_RESPONSES_MAIN_MODEL
}

function isGPTImage26Model(model) {
  const normalized = String(model || '')
    .trim()
    .toLowerCase()
  return normalized === 'gpt-image-2.6' || normalized.startsWith('gpt-image-2.6-')
}

function usesCodexDirectImages(model) {
  if (isGPTImage26Model(model)) {
    return true
  }
  const normalized = String(model || '')
    .trim()
    .toLowerCase()
  return CODEX_DIRECT_IMAGE_MODELS.has(normalized)
}

function hasDirectOnlyNativeOptions(parsed) {
  if (!parsed) {
    return false
  }
  return Boolean(
    parsed.markupUrl ||
      parsed.svg !== undefined ||
      parsed.intOptions?.frame_count !== undefined ||
      parsed.intOptions?.frame_duration_ms !== undefined
  )
}

function requiresCodexDirectImages(model, parsed = null) {
  return isGPTImage26Model(model) || hasDirectOnlyNativeOptions(parsed)
}

function isMultipartContentType(contentType) {
  return typeof contentType === 'string' && /^multipart\/form-data\b/i.test(contentType.trim())
}

function detectImageMimeType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return ''
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png'
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp'
  }
  if (
    buffer.length >= 6 &&
    (buffer.toString('ascii', 0, 6) === 'GIF87a' || buffer.toString('ascii', 0, 6) === 'GIF89a')
  ) {
    return 'image/gif'
  }
  const head = buffer.subarray(0, 256).toString('utf8').trimStart().toLowerCase()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
    return 'image/svg+xml'
  }
  return ''
}

function getOutputMimeType(outputFormat, b64Data = '') {
  const normalized = String(outputFormat || '')
    .trim()
    .toLowerCase()
  if (normalized.includes('/')) {
    return normalized
  }
  if (OUTPUT_FORMAT_MIME_MAP[normalized]) {
    return OUTPUT_FORMAT_MIME_MAP[normalized]
  }
  if (typeof b64Data === 'string' && b64Data.startsWith('data:')) {
    const match = b64Data.match(/^data:([^;]+);base64,/i)
    if (match) {
      return match[1]
    }
  }
  return 'image/png'
}

function readRequestBuffer(req, maxBytes = MAX_TOTAL_UPLOAD_BYTES) {
  if (Buffer.isBuffer(req?.rawBody)) {
    if (req.rawBody.length > maxBytes) {
      return Promise.reject(createImageRequestError('Request body exceeds upload limit', 413))
    }
    return Promise.resolve(req.rawBody)
  }
  if (Buffer.isBuffer(req?.body)) {
    if (req.body.length > maxBytes) {
      return Promise.reject(createImageRequestError('Request body exceeds upload limit', 413))
    }
    return Promise.resolve(req.body)
  }
  if (!req || typeof req.on !== 'function') {
    return Promise.reject(createImageRequestError('Multipart request stream is unavailable', 400))
  }

  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false

    const fail = (err) => {
      if (settled) {
        return
      }
      settled = true
      reject(err)
    }

    req.on('data', (chunk) => {
      if (settled) {
        return
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buf.length
      if (total > maxBytes) {
        fail(createImageRequestError('Request body exceeds upload limit', 413))
        req.destroy?.()
        return
      }
      chunks.push(buf)
    })

    req.on('end', () => {
      if (settled) {
        return
      }
      settled = true
      resolve(Buffer.concat(chunks))
    })

    req.on('error', (err) => {
      fail(createImageRequestError(err?.message || 'Failed to read multipart request', 400))
    })
  })
}

function extractMultipartBoundary(contentType) {
  const match = String(contentType || '').match(/;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i)
  const boundary = (match && (match[1] || match[2]) ? match[1] || match[2] : '').trim()
  if (!boundary) {
    throw createImageRequestError('multipart boundary is required', 400)
  }
  return boundary
}

function parsePartDisposition(headerValue) {
  const nameMatch = String(headerValue || '').match(/(?:^|;\s*)name="([^"]*)"/i)
  const fileMatch = String(headerValue || '').match(/(?:^|;\s*)filename="([^"]*)"/i)
  return {
    name: nameMatch ? nameMatch[1].trim() : '',
    filename: fileMatch ? fileMatch[1].trim() : ''
  }
}

function toUploadDataUrl(data, partContentType, fieldName) {
  if (!Buffer.isBuffer(data) || data.length === 0) {
    throw createImageRequestError(`${fieldName} file must not be empty`, 400)
  }
  if (data.length > MAX_UPLOAD_PART_BYTES) {
    throw createImageRequestError(
      `multipart field "${fieldName}" exceeds the ${MAX_UPLOAD_PART_BYTES >> 20} MB per-part limit`,
      413
    )
  }

  let mimeType = String(partContentType || '')
    .split(';')[0]
    .trim()
    .toLowerCase()
  const detectedMime = detectImageMimeType(data)
  if (!mimeType || mimeType === 'application/octet-stream') {
    mimeType = detectedMime || 'image/png'
  } else if (!mimeType.startsWith('image/')) {
    if (!detectedMime) {
      throw createImageRequestError(`multipart field "${fieldName}" must be an image`, 400)
    }
    mimeType = detectedMime
  }

  return `data:${mimeType};base64,${data.toString('base64')}`
}

/**
 * Parse RFC 7578 multipart/form-data buffers without altering binary image bytes.
 * @param {Buffer} rawBuffer
 * @param {string} contentType
 * @returns {{ fields: Object<string, string>, imageUrls: string[], maskUrl: string, markupUrl: string }}
 */
function parseMultipartFormData(rawBuffer, contentType) {
  const boundary = extractMultipartBoundary(contentType)
  const delimiter = Buffer.from(`--${boundary}`)
  const fields = {}
  const imageUrls = []
  let maskUrl = ''
  let markupUrl = ''

  let pos = rawBuffer.indexOf(delimiter)
  if (pos < 0) {
    throw createImageRequestError('Invalid multipart body: boundary not found', 400)
  }

  while (pos >= 0) {
    pos += delimiter.length
    if (rawBuffer.subarray(pos, pos + 2).equals(Buffer.from('--'))) {
      break
    }
    if (rawBuffer.subarray(pos, pos + 2).equals(Buffer.from('\r\n'))) {
      pos += 2
    } else if (rawBuffer[pos] === 0x0a) {
      pos += 1
    }

    const nextBoundary = rawBuffer.indexOf(delimiter, pos)
    if (nextBoundary < 0) {
      throw createImageRequestError('Incomplete multipart body', 400)
    }

    let partEnd = nextBoundary
    if (partEnd >= 2 && rawBuffer.subarray(partEnd - 2, partEnd).equals(Buffer.from('\r\n'))) {
      partEnd -= 2
    } else if (partEnd >= 1 && rawBuffer[partEnd - 1] === 0x0a) {
      partEnd -= 1
    }

    let headerEnd = rawBuffer.indexOf(Buffer.from('\r\n\r\n'), pos)
    let headerSepLen = 4
    if (headerEnd < 0 || headerEnd > partEnd) {
      headerEnd = rawBuffer.indexOf(Buffer.from('\n\n'), pos)
      headerSepLen = 2
    }
    if (headerEnd < 0 || headerEnd > partEnd) {
      throw createImageRequestError('Invalid multipart part headers', 400)
    }

    const headerLines = rawBuffer
      .subarray(pos, headerEnd)
      .toString('utf8')
      .split(/\r?\n/)
      .filter(Boolean)
    const partHeaders = {}
    for (const line of headerLines) {
      const colonIdx = line.indexOf(':')
      if (colonIdx > 0) {
        const key = line.slice(0, colonIdx).trim().toLowerCase()
        partHeaders[key] = line.slice(colonIdx + 1).trim()
      }
    }

    const bodySlice = rawBuffer.subarray(headerEnd + headerSepLen, partEnd)
    const { name, filename } = parsePartDisposition(partHeaders['content-disposition'])

    if (name) {
      const isImageField = name === 'image' || /^image\[.*\]$/i.test(name)
      const isMaskField = name === 'mask'
      const isMarkupField = name === 'markup'
      const hasFilePart = Boolean(filename) || isImageField || isMaskField || isMarkupField

      if (hasFilePart && (isImageField || isMaskField || isMarkupField)) {
        if (filename || !isValidImageInputUrl(bodySlice.toString('utf8').trim())) {
          const dataUrl = toUploadDataUrl(bodySlice, partHeaders['content-type'], name)
          if (isImageField) {
            if (imageUrls.length >= MAX_INPUT_IMAGES) {
              throw createImageRequestError(
                `images must contain at most ${MAX_INPUT_IMAGES} images`,
                400
              )
            }
            imageUrls.push(dataUrl)
          } else if (isMaskField) {
            maskUrl = dataUrl
          } else if (isMarkupField) {
            markupUrl = dataUrl
          }
        } else {
          const textUrl = validateImageInputUrl(bodySlice.toString('utf8'), name)
          if (isImageField) {
            imageUrls.push(textUrl)
          } else if (isMaskField) {
            maskUrl = textUrl
          } else if (isMarkupField) {
            markupUrl = textUrl
          }
        }
      } else {
        if (bodySlice.length > MAX_UPLOAD_PART_BYTES) {
          throw createImageRequestError(
            `multipart field "${name}" exceeds the ${MAX_UPLOAD_PART_BYTES >> 20} MB per-part limit`,
            413
          )
        }
        fields[name] = bodySlice.toString('utf8').trim()
      }
    }

    pos = nextBoundary
  }

  return { fields, imageUrls, maskUrl, markupUrl }
}

function isValidImageInputUrl(value) {
  if (typeof value !== 'string') {
    return false
  }
  const trimmed = value.trim()
  return (
    /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\r\n]+$/i.test(trimmed) ||
    /^https?:\/\/\S+$/i.test(trimmed)
  )
}

function validateImageInputUrl(rawUrl, fieldLabel) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!trimmed) {
    throw createImageRequestError(`${fieldLabel}.image_url is required`, 400)
  }
  if (!isValidImageInputUrl(trimmed)) {
    throw createImageRequestError(
      `${fieldLabel}.image_url must be an image data URL or HTTP(S) URL`,
      400
    )
  }
  return trimmed
}

function extractJsonImageUrl(entry, fieldLabel) {
  if (entry === null || entry === undefined) {
    return ''
  }
  if (typeof entry === 'string') {
    return validateImageInputUrl(entry, fieldLabel)
  }
  if (typeof entry !== 'object' || Array.isArray(entry)) {
    throw createImageRequestError(`invalid ${fieldLabel} field type`, 400)
  }
  if (Object.prototype.hasOwnProperty.call(entry, 'file_id')) {
    throw createImageRequestError(
      `${fieldLabel}.file_id is not supported (use ${fieldLabel}.image_url instead)`,
      400
    )
  }
  const urlCandidate =
    typeof entry.image_url === 'string'
      ? entry.image_url
      : typeof entry.url === 'string'
        ? entry.url
        : ''
  return validateImageInputUrl(urlCandidate, fieldLabel)
}

function parseJsonImageInputs(body) {
  const imageUrls = []
  let hasExplicitImageField = false

  if (body.images !== undefined && body.images !== null) {
    hasExplicitImageField = true
    if (!Array.isArray(body.images)) {
      throw createImageRequestError('invalid images field type', 400)
    }
    for (let i = 0; i < body.images.length; i++) {
      const url = extractJsonImageUrl(body.images[i], `images[${i}]`)
      if (url) {
        imageUrls.push(url)
      }
    }
  }

  if (body.image !== undefined && body.image !== null) {
    hasExplicitImageField = true
    if (Array.isArray(body.image)) {
      for (let i = 0; i < body.image.length; i++) {
        const url = extractJsonImageUrl(body.image[i], `image[${i}]`)
        if (url) {
          imageUrls.push(url)
        }
      }
    } else {
      const url = extractJsonImageUrl(body.image, 'image')
      if (url) {
        imageUrls.push(url)
      }
    }
  }

  if (imageUrls.length > MAX_INPUT_IMAGES) {
    throw createImageRequestError(`images must contain at most ${MAX_INPUT_IMAGES} images`, 400)
  }

  let maskUrl = ''
  if (body.mask !== undefined && body.mask !== null) {
    maskUrl = extractJsonImageUrl(body.mask, 'mask')
  }

  let markupUrl = ''
  if (body.markup !== undefined && body.markup !== null) {
    markupUrl = extractJsonImageUrl(body.markup, 'markup')
  }

  return { imageUrls, maskUrl, markupUrl, hasExplicitImageField }
}

function parseIntegerOption(rawValue, { key, min, max }, isMultipart) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return undefined
  }
  let parsed = rawValue
  if (isMultipart && typeof rawValue === 'string') {
    if (!/^-?\d+$/.test(rawValue.trim())) {
      throw createImageRequestError(`invalid ${key} field value`, 400)
    }
    parsed = Number(rawValue.trim())
  }
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw createImageRequestError(`${key} must be an integer between ${min} and ${max}`, 400)
  }
  return parsed
}

function parseBooleanOption(rawValue, fieldName, isMultipart) {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return false
  }
  if (typeof rawValue === 'boolean') {
    return rawValue
  }
  if (isMultipart && typeof rawValue === 'string') {
    const normalized = rawValue.trim().toLowerCase()
    if (normalized === 'true' || normalized === '1') {
      return true
    }
    if (normalized === 'false' || normalized === '0') {
      return false
    }
  }
  throw createImageRequestError(`invalid ${fieldName} field type`, 400)
}

function sanitizeSvgOption(rawSvg, isMultipart) {
  if (rawSvg === undefined || rawSvg === null || rawSvg === '') {
    return undefined
  }
  let svgObj = rawSvg
  if (isMultipart && typeof rawSvg === 'string') {
    try {
      svgObj = JSON.parse(rawSvg)
    } catch {
      throw createImageRequestError('invalid svg field JSON', 400)
    }
  }
  if (!svgObj || typeof svgObj !== 'object' || Array.isArray(svgObj)) {
    throw createImageRequestError('invalid svg field type', 400)
  }
  const sanitized = {}
  if (typeof svgObj.model === 'string' && svgObj.model.trim()) {
    sanitized.model = svgObj.model.trim()
  }
  if (
    svgObj.reasoning &&
    typeof svgObj.reasoning === 'object' &&
    !Array.isArray(svgObj.reasoning)
  ) {
    const reasoning = {}
    if (typeof svgObj.reasoning.effort === 'string' && svgObj.reasoning.effort.trim()) {
      reasoning.effort = svgObj.reasoning.effort.trim()
    }
    if (Object.keys(reasoning).length > 0) {
      sanitized.reasoning = reasoning
    }
  }
  return Object.keys(sanitized).length > 0 ? sanitized : undefined
}

/**
 * Parse and validate an incoming OpenAI-compatible Images API request (JSON or multipart).
 * @param {Object} req - Express request
 * @returns {Promise<Object>}
 */
async function parseImageRequest(req) {
  const pathText = String(req?.path || req?.originalUrl || '').split('?')[0]
  const isEdits = /\/images\/edits$/i.test(pathText)
  const contentType = req?.headers?.['content-type'] || ''
  const multipart = isMultipartContentType(contentType)

  let rawFields = {}
  let imageUrls = []
  let maskUrl = ''
  let markupUrl = ''
  let hasExplicitImageField = false

  if (multipart) {
    const rawBuffer = await readRequestBuffer(req)
    const parsedMultipart = parseMultipartFormData(rawBuffer, contentType)
    rawFields = parsedMultipart.fields
    ;({ imageUrls, maskUrl, markupUrl } = parsedMultipart)
    hasExplicitImageField = imageUrls.length > 0
  } else {
    rawFields =
      req?.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
    ;({ imageUrls, maskUrl, markupUrl, hasExplicitImageField } = parseJsonImageInputs(rawFields))
  }

  const rawPrompt = typeof rawFields.prompt === 'string' ? rawFields.prompt : ''
  const prompt = rawPrompt.trim()
  if (!prompt) {
    throw createImageRequestError('prompt is required', 400)
  }

  const model = (rawFields.model || DEFAULT_IMAGE_MODEL).toString().trim()
  if (!/^gpt-image-/i.test(model)) {
    throw createImageRequestError(
      `images endpoint requires a gpt-image-* model, got "${model}"`,
      400
    )
  }

  const n =
    rawFields.n === undefined || rawFields.n === null || rawFields.n === ''
      ? 1
      : parseIntegerOption(rawFields.n, { key: 'n', min: 1, max: 10 }, multipart)

  const stream = parseBooleanOption(rawFields.stream, 'stream', multipart)

  const rawResponseFormat =
    typeof rawFields.response_format === 'string'
      ? rawFields.response_format.trim().toLowerCase()
      : ''
  if (rawResponseFormat && rawResponseFormat !== 'b64_json' && rawResponseFormat !== 'url') {
    throw createImageRequestError(
      `unsupported response_format "${rawResponseFormat}", expected "b64_json" or "url"`,
      400
    )
  }
  const responseFormat = rawResponseFormat || 'b64_json'

  if ((isEdits || hasExplicitImageField || maskUrl || markupUrl) && imageUrls.length === 0) {
    throw createImageRequestError('image input is required', 400)
  }

  const stringOptions = {}
  for (const field of STRING_OPTION_FIELDS) {
    const value = rawFields[field]
    if (value !== undefined && value !== null && String(value).trim()) {
      stringOptions[field] = String(value).trim()
    }
  }

  const intOptions = {}
  for (const spec of INTEGER_OPTION_FIELDS) {
    const parsedInt = parseIntegerOption(rawFields[spec.key], spec, multipart)
    if (parsedInt !== undefined) {
      intOptions[spec.key] = parsedInt
    }
  }

  const svg = sanitizeSvgOption(rawFields.svg, multipart)

  const sessionId =
    req?.headers?.['session_id'] ||
    (typeof rawFields.session_id === 'string' ? rawFields.session_id : null) ||
    null

  const sanitizedSummary = {
    model,
    prompt,
    n,
    stream,
    isEdits,
    multipart,
    imageCount: imageUrls.length,
    hasMask: Boolean(maskUrl),
    hasMarkup: Boolean(markupUrl),
    ...stringOptions,
    ...intOptions
  }

  return {
    isEdits,
    multipart,
    model,
    prompt,
    rawPrompt: multipart ? prompt : rawPrompt,
    n,
    stream,
    responseFormat,
    stringOptions,
    intOptions,
    svg,
    imageUrls,
    maskUrl,
    markupUrl,
    sessionId,
    sanitizedSummary
  }
}

/**
 * Build the direct ChatGPT Codex Images API payload and endpoint URL.
 * @param {Object} parsed
 * @param {string} targetModel
 * @param {Object} [options]
 * @returns {{ url: string, payload: Object }}
 */
function buildCodexDirectPayload(parsed, targetModel = parsed.model, options = {}) {
  const forceGenerations = options.forceGenerations === true
  const url =
    parsed.isEdits && !forceGenerations ? CODEX_IMAGES_EDITS_URL : CODEX_IMAGES_GENERATIONS_URL

  const payload = {
    model: targetModel,
    prompt: parsed.rawPrompt || parsed.prompt
  }

  for (const [key, value] of Object.entries(parsed.stringOptions || {})) {
    if (value !== undefined && value !== '') {
      payload[key] = value
    }
  }

  if (parsed.n > 1) {
    payload.n = parsed.n
  }

  for (const [key, value] of Object.entries(parsed.intOptions || {})) {
    if (value !== undefined) {
      payload[key] = value
    }
  }

  if (parsed.svg !== undefined) {
    payload.svg = parsed.svg
  }

  if (parsed.stream) {
    payload.stream = true
  }

  if (parsed.imageUrls && parsed.imageUrls.length > 0) {
    payload.images = parsed.imageUrls.map((imageUrl) => ({ image_url: imageUrl }))
    if (parsed.maskUrl) {
      payload.mask = { image_url: parsed.maskUrl }
    }
    if (parsed.markupUrl) {
      payload.markup = { image_url: parsed.markupUrl }
    }
  }

  return { url, payload }
}

/**
 * Build legacy Codex /responses bridge payload for non-2.6 models only.
 * @param {Object} parsed
 * @param {string} targetModel
 * @returns {{ url: string, payload: Object }}
 */
function buildCodexResponsesBridgePayload(parsed, targetModel = parsed.model) {
  if (requiresCodexDirectImages(targetModel, parsed)) {
    throw createImageRequestError(
      `model "${targetModel}" and its native options require the direct Codex Images endpoint`,
      400
    )
  }

  const content = [{ type: 'input_text', text: parsed.prompt }]
  for (const imageUrl of parsed.imageUrls || []) {
    content.push({ type: 'input_image', image_url: imageUrl, detail: 'auto' })
  }

  const action =
    parsed.isEdits || (parsed.imageUrls && parsed.imageUrls.length > 0) ? 'edit' : 'generate'
  const tool = {
    type: 'image_generation',
    action,
    model: targetModel
  }

  for (const field of [
    'size',
    'quality',
    'complexity',
    'background',
    'output_format',
    'moderation',
    'style'
  ]) {
    const value = parsed.stringOptions?.[field]
    if (value) {
      tool[field] = value
    }
  }

  if (parsed.intOptions?.output_compression !== undefined) {
    tool.output_compression = parsed.intOptions.output_compression
  }
  if (parsed.intOptions?.partial_images !== undefined) {
    tool.partial_images = parsed.intOptions.partial_images
  }
  if (parsed.n > 1) {
    tool.n = parsed.n
  }
  if (parsed.maskUrl) {
    tool.input_image_mask = { image_url: parsed.maskUrl }
  }

  const payload = {
    instructions: VERBATIM_IMAGE_INSTRUCTIONS,
    stream: true,
    reasoning: { effort: 'medium', summary: 'auto' },
    parallel_tool_calls: true,
    include: ['reasoning.encrypted_content'],
    model: getLegacyResponsesMainModel(),
    store: false,
    tool_choice: { type: 'image_generation' },
    input: [{ type: 'message', role: 'user', content }],
    tools: [tool]
  }

  return { url: CODEX_RESPONSES_URL, payload }
}

function isModelNotFoundError(errorData, rawBody = '') {
  const code = String(errorData?.error?.code || errorData?.code || '')
    .trim()
    .toLowerCase()
  const type = String(errorData?.error?.type || errorData?.type || '')
    .trim()
    .toLowerCase()
  const message = String(errorData?.error?.message || errorData?.message || rawBody || '')
    .trim()
    .toLowerCase()

  if (code === 'model_not_found' || type === 'model_not_found') {
    return true
  }
  return (
    message.includes('model_not_found') ||
    (message.includes('model') &&
      (message.includes('does not exist') ||
        message.includes('not found') ||
        message.includes('not supported')))
  )
}

function isEndpointUnavailableError(status, errorData, rawBody = '') {
  if (status === 405) {
    return true
  }
  if (status === 404) {
    return !isModelNotFoundError(errorData, rawBody)
  }
  return false
}

function toBoundedNonNegInt(value) {
  const num = Number(value)
  if (!Number.isFinite(num) || num < 0) {
    return 0
  }
  return Math.trunc(num)
}

/**
 * Normalize direct or bridged Images API usage into CRS token & image-detail breakdown.
 * @param {Object} usageData
 * @returns {Object|null}
 */
function extractImageUsageDetails(usageData) {
  if (!usageData || typeof usageData !== 'object') {
    return null
  }

  const totalInputTokens = toBoundedNonNegInt(usageData.input_tokens ?? usageData.prompt_tokens)
  const outputTokens = toBoundedNonNegInt(usageData.output_tokens ?? usageData.completion_tokens)
  const inputDetails = usageData.input_tokens_details || usageData.prompt_tokens_details || {}
  const cachedDetails = inputDetails.cached_tokens_details || {}

  let cacheReadTokens = toBoundedNonNegInt(
    inputDetails.cached_tokens ?? inputDetails.cached_token ?? usageData.cached_tokens
  )
  const cachedImageTokensRaw = toBoundedNonNegInt(cachedDetails.image_tokens)
  const cachedTextTokensRaw = toBoundedNonNegInt(cachedDetails.text_tokens)

  if (
    inputDetails.cached_tokens === undefined &&
    inputDetails.cached_token === undefined &&
    typeof inputDetails.cached_tokens_details === 'object' &&
    inputDetails.cached_tokens_details !== null
  ) {
    const cappedImage = Math.min(cachedImageTokensRaw, totalInputTokens)
    const cappedText = Math.min(cachedTextTokensRaw, Math.max(0, totalInputTokens - cappedImage))
    cacheReadTokens = cappedImage + cappedText
  } else {
    cacheReadTokens = Math.min(cacheReadTokens, totalInputTokens)
  }

  const totalImageInputTokens = Math.min(
    toBoundedNonNegInt(inputDetails.image_tokens),
    totalInputTokens
  )
  const imageCacheReadTokens = Math.min(
    cachedImageTokensRaw,
    totalImageInputTokens,
    cacheReadTokens
  )
  const uncachedImageInputTokens = Math.max(0, totalImageInputTokens - imageCacheReadTokens)
  const actualInputTokens = Math.max(0, totalInputTokens - cacheReadTokens)
  const uncachedTextInputTokens = Math.max(0, actualInputTokens - uncachedImageInputTokens)
  const textCacheReadTokens = Math.max(0, cacheReadTokens - imageCacheReadTokens)

  const outputDetails = usageData.output_tokens_details || usageData.completion_tokens_details || {}
  const imageOutputTokens =
    outputDetails.image_tokens !== undefined
      ? Math.min(toBoundedNonNegInt(outputDetails.image_tokens), outputTokens)
      : outputTokens
  const textOutputTokens = Math.max(0, outputTokens - imageOutputTokens)

  return {
    totalInputTokens,
    actualInputTokens,
    outputTokens,
    cacheReadTokens,
    totalTokens: toBoundedNonNegInt(usageData.total_tokens) || totalInputTokens + outputTokens,
    imageUsage: {
      textInputTokens: uncachedTextInputTokens,
      imageInputTokens: uncachedImageInputTokens,
      textCacheReadTokens,
      imageCacheReadTokens,
      textOutputTokens,
      imageOutputTokens
    }
  }
}

function mapStreamErrorStatus(errType, code) {
  const t = String(errType || '')
    .trim()
    .toLowerCase()
  const c = String(code || '')
    .trim()
    .toLowerCase()
  if (t.includes('rate_limit') || c.includes('rate_limit')) {
    return 429
  }
  if (t.includes('authentication') || c.includes('invalid_api_key') || c === 'unauthorized') {
    return 401
  }
  if (t.includes('permission') || c === 'forbidden') {
    return 403
  }
  if (t.includes('not_found') || c.includes('not_found')) {
    return 404
  }
  if (
    t.includes('invalid_request') ||
    t === 'image_generation_user_error' ||
    c === 'moderation_blocked' ||
    c.includes('content_policy') ||
    c.includes('policy_violation') ||
    c.includes('safety_violation')
  ) {
    return 400
  }
  return 502
}

function formatImageOutputItem(item, responseFormat, fallbackOutputFormat) {
  const normalized = { ...item }
  if (responseFormat === 'url' && typeof item.b64_json === 'string' && item.b64_json) {
    const mime = getOutputMimeType(item.output_format || fallbackOutputFormat, item.b64_json)
    normalized.url = `data:${mime};base64,${item.b64_json}`
    delete normalized.b64_json
  }
  return normalized
}

/**
 * Validate and format a non-streaming JSON response from /backend-api/codex/images/*.
 * @param {Object} parsed
 * @param {Object} body
 * @param {string} imageModel
 * @returns {{ status: number, payload: Object, usage: Object|null, actualModel: string }}
 */
function formatDirectImagesJsonResponse(parsed, body, imageModel) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      status: 502,
      payload: {
        error: { message: 'Invalid Images API JSON response', type: 'upstream_error' }
      },
      usage: null,
      actualModel: imageModel
    }
  }

  if (body.error) {
    const errObj = typeof body.error === 'object' ? body.error : { message: String(body.error) }
    const status = mapStreamErrorStatus(errObj.type, errObj.code)
    return {
      status,
      payload: { error: errObj },
      usage: null,
      actualModel: imageModel
    }
  }

  const items = Array.isArray(body.data)
    ? body.data.filter(
        (item) =>
          item &&
          typeof item === 'object' &&
          ((typeof item.b64_json === 'string' && item.b64_json.trim() !== '') ||
            (typeof item.url === 'string' && item.url.trim() !== ''))
      )
    : []

  if (items.length === 0) {
    return {
      status: 502,
      payload: {
        error: { message: 'Images API returned no image output', type: 'upstream_error' }
      },
      usage: null,
      actualModel: imageModel
    }
  }

  const upstreamTopModel =
    typeof body.model === 'string' && body.model.trim() ? body.model.trim() : ''
  const fallbackOutputFormat = body.output_format || parsed.stringOptions?.output_format || 'png'

  const data = items.map((item) => {
    const formatted = formatImageOutputItem(item, parsed.responseFormat, fallbackOutputFormat)
    if (!formatted.model) {
      formatted.model = upstreamTopModel || imageModel
    }
    return formatted
  })

  const actualModel =
    (typeof data[0]?.model === 'string' && data[0].model.trim()) || upstreamTopModel || imageModel

  const responsePayload = {
    ...body,
    created: body.created || Math.floor(Date.now() / 1000),
    model: upstreamTopModel || imageModel,
    data
  }

  return {
    status: 200,
    payload: responsePayload,
    usage: body.usage || null,
    actualModel
  }
}

/**
 * Transform an upstream SSE event from direct Codex Images API for downstream clients.
 * @param {Object} eventData
 * @param {Object} parsed
 * @param {string} imageModel
 * @returns {{ eventName: string, payload: Object, completed: boolean, usage: Object|null, actualModel: string|null, error: Object|null }}
 */
function transformDirectStreamEvent(eventData, parsed, imageModel) {
  if (!eventData || typeof eventData !== 'object') {
    return {
      eventName: '',
      payload: eventData,
      completed: false,
      usage: null,
      actualModel: null,
      error: null
    }
  }

  if (eventData.type === 'error' || eventData.error) {
    return {
      eventName: 'error',
      payload: eventData,
      completed: false,
      usage: null,
      actualModel: null,
      error: eventData.error || eventData
    }
  }

  const cloned = { ...eventData }
  let eventName = typeof cloned.type === 'string' ? cloned.type : ''

  if (parsed.isEdits && eventName.startsWith('image_generation.')) {
    eventName = eventName.replace('image_generation.', 'image_edit.')
    cloned.type = eventName
  }

  const upstreamModel =
    typeof cloned.model === 'string' && cloned.model.trim() ? cloned.model.trim() : ''
  if (!upstreamModel) {
    cloned.model = imageModel
  }

  if (parsed.responseFormat === 'url' && typeof cloned.b64_json === 'string' && cloned.b64_json) {
    const mime = getOutputMimeType(
      cloned.output_format || parsed.stringOptions?.output_format,
      cloned.b64_json
    )
    cloned.url = `data:${mime};base64,${cloned.b64_json}`
  }

  const completed =
    eventName.endsWith('.completed') &&
    ((typeof cloned.b64_json === 'string' && cloned.b64_json.trim() !== '') ||
      (typeof cloned.url === 'string' && cloned.url.trim() !== ''))

  return {
    eventName,
    payload: cloned,
    completed,
    usage: cloned.usage || null,
    actualModel: upstreamModel || (completed ? imageModel : null),
    error: null
  }
}

/**
 * Build downstream SSE completed event payloads when upstream returned plain JSON for stream=true.
 * @param {Object} formattedJson
 * @param {Object} parsed
 * @returns {Array<{ eventName: string, payload: Object }>}
 */
function buildStreamEventsFromJson(formattedJson, parsed) {
  const eventName = parsed.isEdits ? 'image_edit.completed' : 'image_generation.completed'
  const createdAt = formattedJson.created || Math.floor(Date.now() / 1000)
  const items = Array.isArray(formattedJson.data) ? formattedJson.data : []

  return items.map((item, idx) => {
    const eventPayload = {
      type: eventName,
      created_at: createdAt,
      model: item.model || formattedJson.model || parsed.model,
      ...(item.b64_json ? { b64_json: item.b64_json } : {}),
      ...(item.url ? { url: item.url } : {}),
      ...(item.revised_prompt ? { revised_prompt: item.revised_prompt } : {}),
      ...(item.output_format || formattedJson.output_format
        ? { output_format: item.output_format || formattedJson.output_format }
        : {}),
      ...(item.size || formattedJson.size ? { size: item.size || formattedJson.size } : {}),
      ...(item.quality || formattedJson.quality
        ? { quality: item.quality || formattedJson.quality }
        : {}),
      ...(item.background || formattedJson.background
        ? { background: item.background || formattedJson.background }
        : {})
    }
    if (idx === items.length - 1 && formattedJson.usage) {
      eventPayload.usage = formattedJson.usage
    }
    return { eventName, payload: eventPayload }
  })
}

function captureBridgeImageResult(eventData, bestImages) {
  if (!eventData || typeof eventData !== 'object') {
    return null
  }

  if (typeof eventData.partial_image_b64 === 'string') {
    const index = Number.isInteger(eventData.partial_image_index)
      ? eventData.partial_image_index
      : 0
    if (!bestImages[index] || eventData.partial_image_b64.length >= bestImages[index].length) {
      bestImages[index] = eventData.partial_image_b64
    }
  }

  if (
    eventData.type === 'response.output_item.done' &&
    eventData.item?.type === 'image_generation_call' &&
    typeof eventData.item.result === 'string' &&
    eventData.item.result.trim() !== ''
  ) {
    const index = Number.isInteger(eventData.output_index)
      ? eventData.output_index
      : Object.keys(bestImages).length
    bestImages[index] = eventData.item.result
    return eventData.item
  }

  if (eventData.type === 'response.completed' && Array.isArray(eventData.response?.output)) {
    const completedCalls = eventData.response.output.filter(
      (outputItem) =>
        outputItem?.type === 'image_generation_call' &&
        typeof outputItem.result === 'string' &&
        outputItem.result.trim() !== ''
    )
    if (completedCalls.length > 0) {
      for (const existingKey of Object.keys(bestImages)) {
        delete bestImages[existingKey]
      }
      completedCalls.forEach((call, idx) => {
        bestImages[idx] = call.result
      })
      return completedCalls[0]
    }
  }

  return null
}

module.exports = {
  DEFAULT_IMAGE_MODEL,
  DEFAULT_LEGACY_RESPONSES_MAIN_MODEL,
  CODEX_IMAGES_GENERATIONS_URL,
  CODEX_IMAGES_EDITS_URL,
  CODEX_RESPONSES_URL,
  MAX_INPUT_IMAGES,
  MAX_UPLOAD_PART_BYTES,
  MAX_TOTAL_UPLOAD_BYTES,
  MAX_RESPONSE_BODY_BYTES,
  createImageRequestError,
  getLegacyResponsesMainModel,
  isGPTImage26Model,
  usesCodexDirectImages,
  requiresCodexDirectImages,
  isMultipartContentType,
  detectImageMimeType,
  getOutputMimeType,
  parseMultipartFormData,
  parseImageRequest,
  buildCodexDirectPayload,
  buildCodexResponsesBridgePayload,
  isModelNotFoundError,
  isEndpointUnavailableError,
  extractImageUsageDetails,
  formatDirectImagesJsonResponse,
  transformDirectStreamEvent,
  buildStreamEventsFromJson,
  captureBridgeImageResult,
  mapStreamErrorStatus
}
