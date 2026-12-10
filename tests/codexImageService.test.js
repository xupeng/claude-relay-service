const { Readable } = require('stream')
const codexImageService = require('../src/services/codexImageService')

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
])
const VALID_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const VALID_WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50
])
const VALID_GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00')
const VALID_SVG_BYTES = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/></svg>'
)

function buildMultipartBody(boundary, parts) {
  const chunks = []
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`))
    let disposition = `Content-Disposition: form-data; name="${part.name}"`
    if (part.filename) {
      disposition += `; filename="${part.filename}"`
    }
    chunks.push(Buffer.from(`${disposition}\r\n`))
    if (part.contentType) {
      chunks.push(Buffer.from(`Content-Type: ${part.contentType}\r\n`))
    }
    chunks.push(Buffer.from('\r\n'))
    chunks.push(Buffer.isBuffer(part.value) ? part.value : Buffer.from(String(part.value)))
    chunks.push(Buffer.from('\r\n'))
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return Buffer.concat(chunks)
}

function createMultipartReq(path, boundary, rawBuffer, extraHeaders = {}) {
  const req = Readable.from([rawBuffer])
  req.path = path
  req.originalUrl = `/openai${path}`
  req.headers = {
    'content-type': `multipart/form-data; boundary="${boundary}"`,
    ...extraHeaders
  }
  return req
}

describe('codexImageService', () => {
  const originalEnvModel = process.env.CRS_IMAGES_MAIN_MODEL

  afterEach(() => {
    if (originalEnvModel === undefined) {
      delete process.env.CRS_IMAGES_MAIN_MODEL
    } else {
      process.env.CRS_IMAGES_MAIN_MODEL = originalEnvModel
    }
  })

  describe('model classification and fallback rules', () => {
    test('identifies gpt-image-2.6 family and requires direct Codex Images', () => {
      for (const model of [
        'gpt-image-2.6-sunburst',
        'gpt-image-2.6-flare',
        'gpt-image-2.6',
        'gpt-image-2.6-sunburst-2026-10-01',
        'GPT-IMAGE-2.6-SUNBURST'
      ]) {
        expect(codexImageService.isGPTImage26Model(model)).toBe(true)
        expect(codexImageService.usesCodexDirectImages(model)).toBe(true)
        expect(codexImageService.requiresCodexDirectImages(model)).toBe(true)
      }
    })

    test('distinguishes modern direct-preferred models vs legacy models', () => {
      expect(codexImageService.isGPTImage26Model('gpt-image-2.5-sunburst')).toBe(false)
      expect(codexImageService.usesCodexDirectImages('gpt-image-2.5-sunburst')).toBe(true)
      expect(codexImageService.requiresCodexDirectImages('gpt-image-2.5-sunburst')).toBe(false)

      expect(codexImageService.usesCodexDirectImages('gpt-image-2')).toBe(true)
      expect(codexImageService.usesCodexDirectImages('gpt-image-1.5')).toBe(true)
      expect(codexImageService.usesCodexDirectImages('gpt-image-1')).toBe(false)

      expect(
        codexImageService.requiresCodexDirectImages('gpt-image-2', {
          markupUrl: 'https://example.com/markup.png'
        })
      ).toBe(true)
      expect(
        codexImageService.requiresCodexDirectImages('gpt-image-2', {
          svg: { model: 'gpt-5' }
        })
      ).toBe(true)
      expect(
        codexImageService.requiresCodexDirectImages('gpt-image-2', {
          intOptions: { frame_count: 12 }
        })
      ).toBe(true)
    })

    test('uses gpt-5.6-luna instead of retired gpt-5.4-mini for legacy bridge carrier model', () => {
      delete process.env.CRS_IMAGES_MAIN_MODEL
      expect(codexImageService.getLegacyResponsesMainModel()).toBe('gpt-5.6-luna')

      process.env.CRS_IMAGES_MAIN_MODEL = 'gpt-5.6-sol'
      expect(codexImageService.getLegacyResponsesMainModel()).toBe('gpt-5.6-sol')
    })
  })

  describe('MIME detection and output helpers', () => {
    test('detects PNG, JPEG, WEBP, GIF, and SVG magic bytes accurately', () => {
      expect(codexImageService.detectImageMimeType(VALID_PNG_BYTES)).toBe('image/png')
      expect(codexImageService.detectImageMimeType(VALID_JPEG_BYTES)).toBe('image/jpeg')
      expect(codexImageService.detectImageMimeType(VALID_WEBP_BYTES)).toBe('image/webp')
      expect(codexImageService.detectImageMimeType(VALID_GIF_BYTES)).toBe('image/gif')
      expect(codexImageService.detectImageMimeType(VALID_SVG_BYTES)).toBe('image/svg+xml')
      expect(codexImageService.detectImageMimeType(Buffer.from('plain text'))).toBe('')
    })
  })

  describe('parseImageRequest (JSON and multipart)', () => {
    test('parses JSON generation request for gpt-image-2.6-sunburst with native options', async () => {
      const parsed = await codexImageService.parseImageRequest({
        path: '/v1/images/generations',
        headers: { 'content-type': 'application/json', session_id: 'sess-123' },
        body: {
          model: 'gpt-image-2.6-sunburst',
          prompt: '  Draw a sunlit greenhouse  ',
          size: '1536x1024',
          quality: 'high',
          complexity: 'high',
          background: 'transparent',
          output_format: 'webp',
          output_compression: 85,
          partial_images: 2,
          frame_count: 16,
          frame_duration_ms: 80,
          input_fidelity: 'high',
          moderation: 'low',
          style: 'vivid',
          svg: { model: 'gpt-5', reasoning: { effort: 'medium' } },
          n: 2,
          stream: true,
          response_format: 'url'
        }
      })

      expect(parsed.isEdits).toBe(false)
      expect(parsed.multipart).toBe(false)
      expect(parsed.model).toBe('gpt-image-2.6-sunburst')
      expect(parsed.prompt).toBe('Draw a sunlit greenhouse')
      expect(parsed.rawPrompt).toBe('  Draw a sunlit greenhouse  ')
      expect(parsed.n).toBe(2)
      expect(parsed.stream).toBe(true)
      expect(parsed.responseFormat).toBe('url')
      expect(parsed.sessionId).toBe('sess-123')
      expect(parsed.stringOptions).toEqual({
        size: '1536x1024',
        quality: 'high',
        complexity: 'high',
        background: 'transparent',
        output_format: 'webp',
        moderation: 'low',
        input_fidelity: 'high',
        style: 'vivid'
      })
      expect(parsed.intOptions).toEqual({
        output_compression: 85,
        partial_images: 2,
        frame_count: 16,
        frame_duration_ms: 80
      })
      expect(parsed.svg).toEqual({ model: 'gpt-5', reasoning: { effort: 'medium' } })
      expect(parsed.sanitizedSummary.imageCount).toBe(0)
    })

    test('parses JSON edit request with images, mask, and markup', async () => {
      const parsed = await codexImageService.parseImageRequest({
        path: '/v1/images/edits',
        headers: { 'content-type': 'application/json' },
        body: {
          model: 'gpt-image-2.6-sunburst',
          prompt: 'Replace the mug with a brass teapot',
          images: [{ image_url: 'data:image/png;base64,aGVsbG8=' }, 'https://example.com/ref.jpg'],
          mask: { image_url: 'data:image/png;base64,bWFzaw==' },
          markup: { url: 'https://example.com/markup.png' }
        }
      })

      expect(parsed.isEdits).toBe(true)
      expect(parsed.imageUrls).toEqual([
        'data:image/png;base64,aGVsbG8=',
        'https://example.com/ref.jpg'
      ])
      expect(parsed.maskUrl).toBe('data:image/png;base64,bWFzaw==')
      expect(parsed.markupUrl).toBe('https://example.com/markup.png')
    })

    test('parses multipart edit request preserving binary image bytes losslessly', async () => {
      const boundary = '----CrsBoundaryTest123'
      const bodyBuffer = buildMultipartBody(boundary, [
        { name: 'model', value: 'gpt-image-2.6-sunburst' },
        { name: 'prompt', value: 'Add soft studio lighting' },
        { name: 'n', value: '1' },
        { name: 'stream', value: 'false' },
        { name: 'output_compression', value: '90' },
        { name: 'svg', value: '{"model":"gpt-5","reasoning":{"effort":"low"}}' },
        {
          name: 'image[]',
          filename: 'photo.jpg',
          contentType: 'application/octet-stream',
          value: VALID_JPEG_BYTES
        },
        {
          name: 'image[]',
          filename: 'overlay.png',
          contentType: 'image/png',
          value: VALID_PNG_BYTES
        },
        {
          name: 'mask',
          filename: 'mask.webp',
          contentType: 'image/webp',
          value: VALID_WEBP_BYTES
        },
        {
          name: 'markup',
          value: 'https://example.com/sketch.png'
        }
      ])

      const parsed = await codexImageService.parseImageRequest(
        createMultipartReq('/v1/images/edits', boundary, bodyBuffer)
      )

      expect(parsed.isEdits).toBe(true)
      expect(parsed.multipart).toBe(true)
      expect(parsed.model).toBe('gpt-image-2.6-sunburst')
      expect(parsed.intOptions).toEqual({ output_compression: 90 })
      expect(parsed.svg).toEqual({ model: 'gpt-5', reasoning: { effort: 'low' } })
      expect(parsed.imageUrls).toEqual([
        `data:image/jpeg;base64,${VALID_JPEG_BYTES.toString('base64')}`,
        `data:image/png;base64,${VALID_PNG_BYTES.toString('base64')}`
      ])
      expect(parsed.maskUrl).toBe(`data:image/webp;base64,${VALID_WEBP_BYTES.toString('base64')}`)
      expect(parsed.markupUrl).toBe('https://example.com/sketch.png')
      expect(parsed.sanitizedSummary).toEqual({
        model: 'gpt-image-2.6-sunburst',
        prompt: 'Add soft studio lighting',
        n: 1,
        stream: false,
        isEdits: true,
        multipart: true,
        imageCount: 2,
        hasMask: true,
        hasMarkup: true,
        output_compression: 90
      })
    })

    test('validates malformed inputs with explicit 400 errors', async () => {
      await expect(
        codexImageService.parseImageRequest({
          path: '/v1/images/generations',
          body: { model: 'gpt-image-2.6-sunburst', prompt: '   ' }
        })
      ).rejects.toMatchObject({ statusCode: 400, message: 'prompt is required' })

      await expect(
        codexImageService.parseImageRequest({
          path: '/v1/images/generations',
          body: { model: 'dall-e-3', prompt: 'hello' }
        })
      ).rejects.toMatchObject({ statusCode: 400 })

      await expect(
        codexImageService.parseImageRequest({
          path: '/v1/images/edits',
          body: { model: 'gpt-image-2.6-sunburst', prompt: 'edit without image' }
        })
      ).rejects.toMatchObject({ statusCode: 400, message: 'image input is required' })

      await expect(
        codexImageService.parseImageRequest({
          path: '/v1/images/edits',
          body: {
            model: 'gpt-image-2.6-sunburst',
            prompt: 'edit with file_id',
            images: [{ file_id: 'file-abc' }]
          }
        })
      ).rejects.toMatchObject({ statusCode: 400 })

      await expect(
        codexImageService.parseImageRequest({
          path: '/v1/images/generations',
          body: {
            model: 'gpt-image-2.6-sunburst',
            prompt: 'bad format',
            response_format: 'bmp'
          }
        })
      ).rejects.toMatchObject({ statusCode: 400 })
    })

    test('rejects >16 images cleanly', async () => {
      const images = Array.from({ length: 17 }, (_, i) => `https://example.com/${i}.png`)
      await expect(
        codexImageService.parseImageRequest({
          path: '/v1/images/edits',
          body: { model: 'gpt-image-2.6-sunburst', prompt: 'too many', images }
        })
      ).rejects.toMatchObject({ statusCode: 400 })
    })
  })

  describe('payload builders', () => {
    test('builds direct Codex generation and edit payloads accurately', async () => {
      const parsedEdit = await codexImageService.parseImageRequest({
        path: '/v1/images/edits',
        body: {
          model: 'gpt-image-2.6-sunburst',
          prompt: 'Make sky golden hour',
          complexity: 'high',
          input_fidelity: 'high',
          images: [{ image_url: 'data:image/png;base64,aGVsbG8=' }],
          mask: { image_url: 'data:image/png;base64,bWFzaw==' },
          markup: { image_url: 'https://example.com/markup.png' },
          stream: true
        }
      })

      const editsReq = codexImageService.buildCodexDirectPayload(parsedEdit, parsedEdit.model)
      expect(editsReq.url).toBe(codexImageService.CODEX_IMAGES_EDITS_URL)
      expect(editsReq.payload).toEqual({
        model: 'gpt-image-2.6-sunburst',
        prompt: 'Make sky golden hour',
        complexity: 'high',
        input_fidelity: 'high',
        stream: true,
        images: [{ image_url: 'data:image/png;base64,aGVsbG8=' }],
        mask: { image_url: 'data:image/png;base64,bWFzaw==' },
        markup: { image_url: 'https://example.com/markup.png' }
      })

      const fallForwardReq = codexImageService.buildCodexDirectPayload(
        parsedEdit,
        parsedEdit.model,
        {
          forceGenerations: true
        }
      )
      expect(fallForwardReq.url).toBe(codexImageService.CODEX_IMAGES_GENERATIONS_URL)
      expect(fallForwardReq.payload.images).toEqual(editsReq.payload.images)
    })

    test('refuses to build legacy /responses bridge payload for gpt-image-2.6* or native options', async () => {
      const parsed26 = await codexImageService.parseImageRequest({
        path: '/v1/images/generations',
        body: { model: 'gpt-image-2.6-sunburst', prompt: 'no silent downgrade' }
      })

      expect(() =>
        codexImageService.buildCodexResponsesBridgePayload(parsed26, 'gpt-image-2.6-sunburst')
      ).toThrow(/require the direct Codex Images endpoint/)

      const parsedLegacyWithMarkup = await codexImageService.parseImageRequest({
        path: '/v1/images/edits',
        body: {
          model: 'gpt-image-2',
          prompt: 'uses markup',
          images: ['https://example.com/a.png'],
          markup: 'https://example.com/m.png'
        }
      })

      expect(() =>
        codexImageService.buildCodexResponsesBridgePayload(parsedLegacyWithMarkup, 'gpt-image-2')
      ).toThrow(/require the direct Codex Images endpoint/)
    })

    test('builds legacy /responses bridge payload for gpt-image-1 using gpt-5.6-luna', async () => {
      const parsedLegacy = await codexImageService.parseImageRequest({
        path: '/v1/images/edits',
        body: {
          model: 'gpt-image-1',
          prompt: 'Legacy edit',
          images: ['https://example.com/base.png'],
          mask: 'https://example.com/mask.png',
          size: '1024x1024'
        }
      })

      const bridge = codexImageService.buildCodexResponsesBridgePayload(parsedLegacy, 'gpt-image-1')
      expect(bridge.url).toBe(codexImageService.CODEX_RESPONSES_URL)
      expect(bridge.payload.model).toBe('gpt-5.6-luna')
      expect(bridge.payload.model).not.toBe('gpt-5.4-mini')
      expect(bridge.payload.tools[0]).toMatchObject({
        type: 'image_generation',
        action: 'edit',
        model: 'gpt-image-1',
        size: '1024x1024',
        input_image_mask: { image_url: 'https://example.com/mask.png' }
      })
      expect(bridge.payload.input[0].content).toEqual([
        { type: 'input_text', text: 'Legacy edit' },
        { type: 'input_image', image_url: 'https://example.com/base.png', detail: 'auto' }
      ])
    })
  })

  describe('error classification, usage breakdown, and SSE transforms', () => {
    test('distinguishes endpoint unavailability from model_not_found', () => {
      expect(codexImageService.isEndpointUnavailableError(405, null, '')).toBe(true)
      expect(
        codexImageService.isEndpointUnavailableError(
          404,
          { error: { message: 'Not Found' } },
          'Not Found'
        )
      ).toBe(true)
      expect(
        codexImageService.isEndpointUnavailableError(
          404,
          {
            error: {
              code: 'model_not_found',
              message: 'The model gpt-image-2.6-sunburst does not exist'
            }
          },
          ''
        )
      ).toBe(false)
      expect(
        codexImageService.isEndpointUnavailableError(400, { error: { message: 'bad' } }, '')
      ).toBe(false)
    })

    test('separates text/image input, cache read, and output token counts safely', () => {
      const details = codexImageService.extractImageUsageDetails({
        input_tokens: 1200,
        output_tokens: 4300,
        input_tokens_details: {
          text_tokens: 200,
          image_tokens: 1000,
          cached_tokens: 450,
          cached_tokens_details: {
            text_tokens: 50,
            image_tokens: 400
          }
        },
        output_tokens_details: {
          text_tokens: 100,
          image_tokens: 4200
        }
      })

      expect(details).toEqual({
        totalInputTokens: 1200,
        actualInputTokens: 750,
        outputTokens: 4300,
        cacheReadTokens: 450,
        totalTokens: 5500,
        imageUsage: {
          textInputTokens: 150,
          imageInputTokens: 600,
          textCacheReadTokens: 50,
          imageCacheReadTokens: 400,
          textOutputTokens: 100,
          imageOutputTokens: 4200
        }
      })
    })

    test('formats url response_format and transforms direct edit SSE event names', async () => {
      const parsedEdit = await codexImageService.parseImageRequest({
        path: '/v1/images/edits',
        body: {
          model: 'gpt-image-2.6-sunburst',
          prompt: 'relight',
          images: ['https://example.com/a.png'],
          output_format: 'webp',
          response_format: 'url'
        }
      })

      const formatted = codexImageService.formatDirectImagesJsonResponse(
        parsedEdit,
        {
          created: 1700000000,
          data: [{ b64_json: VALID_WEBP_BYTES.toString('base64') }],
          usage: { input_tokens: 100, output_tokens: 500 }
        },
        'gpt-image-2.6-sunburst'
      )

      expect(formatted.status).toBe(200)
      expect(formatted.actualModel).toBe('gpt-image-2.6-sunburst')
      expect(formatted.payload.data[0].b64_json).toBeUndefined()
      expect(formatted.payload.data[0].url).toBe(
        `data:image/webp;base64,${VALID_WEBP_BYTES.toString('base64')}`
      )

      const transformed = codexImageService.transformDirectStreamEvent(
        {
          type: 'image_generation.completed',
          b64_json: VALID_WEBP_BYTES.toString('base64'),
          output_format: 'webp',
          usage: { input_tokens: 100, output_tokens: 500 }
        },
        parsedEdit,
        'gpt-image-2.6-sunburst'
      )

      expect(transformed.eventName).toBe('image_edit.completed')
      expect(transformed.payload.type).toBe('image_edit.completed')
      expect(transformed.completed).toBe(true)
      expect(transformed.payload.model).toBe('gpt-image-2.6-sunburst')
      expect(transformed.payload.url).toBe(
        `data:image/webp;base64,${VALID_WEBP_BYTES.toString('base64')}`
      )
    })
  })
})
