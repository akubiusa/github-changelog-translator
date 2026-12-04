import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HttpResponse, http } from 'msw'
import { setupServer } from 'msw/node'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest'
import { type Feed, main, parseFeed, translate } from '../src/changelog'

const GAS_URL = 'https://gas.example.test/translate'
const FEED_URL = 'https://feed.example.test/changelog/'
const FEED_SELF_URL = 'https://pages.example.test/changelog.xml'
const INVALID_RSS_MESSAGE = 'Invalid RSS feed: rss.channel is missing'

/** GAS への翻訳リクエストの body。 */
interface TranslationRequest {
  before: string
  after: string
  text: string
  mode: string
}

/** `test/fixtures` のファイルを文字列として読み込む。 */
function fixture(name: string): string {
  return fs.readFileSync(
    fileURLToPath(new URL(`fixtures/${name}`, import.meta.url)),
    'utf8'
  )
}

/** フィードの item を返す。item がない場合は例外を投げる。 */
function itemsOf(feed: Feed): NonNullable<Feed['rss']['channel']['item']> {
  const items = feed.rss.channel.item
  if (!items) {
    throw new Error('The feed has no items')
  }
  return items
}

const unhandledUrls: string[] = []
const server = setupServer()
let temporaryDirectory: string
let outputPath: string
let translationRequests: TranslationRequest[]

/** RSS の取得先が `body` を 200 で返すようにスタブする。 */
function stubFeed(body: string): void {
  server.use(http.get(FEED_URL, () => HttpResponse.text(body)))
}

/**
 * 翻訳結果を `JA:<原文>` にする GAS のスタブを設定する。
 * `failOn` が true を返すテキストには HTTP 500 を返す。
 */
function stubTranslation(
  failOn: (text: string) => boolean = () => false
): void {
  server.use(
    http.post(GAS_URL, async ({ request }) => {
      const body = (await request.json()) as TranslationRequest
      translationRequests.push(body)
      return failOn(body.text)
        ? new HttpResponse('failure', { status: 500 })
        : HttpResponse.json({ response: { result: `JA:${body.text}` } })
    })
  )
}

/** 出力ファイルを読み込んでパースする。 */
function readOutput(): Feed {
  return parseFeed(fs.readFileSync(outputPath, 'utf8'))
}

beforeAll(() => {
  server.events.on('request:unhandled', ({ request }) => {
    unhandledUrls.push(request.url)
  })
  server.listen({ onUnhandledFrame: 'error' })
})

beforeEach(() => {
  temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-'))
  outputPath = path.join(temporaryDirectory, 'changelog.xml')
  vi.stubEnv('GAS_URL', GAS_URL)
  vi.stubEnv('GITHUB_CHANGELOG_URL', FEED_URL)
  vi.stubEnv('BEFORE_LANGUAGE', undefined)
  vi.stubEnv('AFTER_LANGUAGE', undefined)
  vi.stubEnv('OUTPUT_CHANGELOG_PATH', outputPath)
  vi.stubEnv('OUTPUT_FEED_URL', FEED_SELF_URL)
  translationRequests = []
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  server.resetHandlers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  fs.rmSync(temporaryDirectory, { recursive: true, force: true })
  expect(unhandledUrls.splice(0)).toEqual([])
})

afterAll(() => {
  server.close()
})

describe('parseFeed', () => {
  test('returns the items of the captured upstream feed with their attributes', () => {
    const feed = parseFeed(fixture('changelog.xml'))
    const items = itemsOf(feed)

    expect(feed.rss['@_version']).toBe('2.0')
    expect(feed.rss.channel['atom:link']['@_rel']).toBe('self')
    expect(items).toHaveLength(2)
    expect(items[0].title).toBe(
      'CodeQL 2.27.5/6 improves precision and updates bundled JDK'
    )
    expect(items[0].link).toBe(
      'https://blog.github.com/changelog/2026-12-04-codeql-2-27-5-6-improves-precision-and-updates-bundled-jdk/'
    )
    expect(items[0]['content:encoded']).toMatch(
      /^<p>CodeQL is the static analysis engine/
    )
  })

  test('returns an array even when the feed has a single item', () => {
    const feed = parseFeed(
      '<rss version="2.0"><channel><title>t</title><item><title>only</title></item></channel></rss>'
    )

    expect(itemsOf(feed)).toEqual([{ title: 'only' }])
  })

  test('returns no items for a channel without items', () => {
    const feed = parseFeed(fixture('empty.xml'))

    expect(feed.rss.channel.item).toBeUndefined()
  })

  test.each([
    ['a non-RSS body', fixture('not-rss.txt')],
    ['an empty body', ''],
  ])('throws for %s', (_name, body) => {
    expect(() => parseFeed(body)).toThrow(new Error(INVALID_RSS_MESSAGE))
  })
})

describe('translate', () => {
  test('returns the translated text and sends the request fields', async () => {
    stubTranslation()

    await expect(translate('hello', 'en', 'ja')).resolves.toBe('JA:hello')
    expect(translationRequests).toEqual([
      { before: 'en', after: 'ja', text: 'hello', mode: 'html' },
    ])
  })

  test.each([
    ['a non-200 status', () => new HttpResponse('failure', { status: 500 })],
    [
      'a 2xx status other than 200',
      () => new HttpResponse(null, { status: 204 }),
    ],
    ['a network error', () => HttpResponse.error()],
    ['an invalid JSON body', () => HttpResponse.text('not json')],
    ['an empty result', () => HttpResponse.json({ response: { result: '' } })],
    [
      'a whitespace-only result',
      () => HttpResponse.json({ response: { result: '  \n' } }),
    ],
    ['a missing result', () => HttpResponse.json({ response: {} })],
    [
      'a non-string result',
      () => HttpResponse.json({ response: { result: 1 } }),
    ],
  ])('returns null for %s', async (_name, respond) => {
    server.use(http.post(GAS_URL, respond))

    await expect(translate('hello', 'en', 'ja')).resolves.toBeNull()
  })

  test('throws when GAS_URL is not set', async () => {
    vi.stubEnv('GAS_URL', undefined)

    await expect(translate('hello', 'en', 'ja')).rejects.toThrow(
      new Error('GAS_URL is not set')
    )
  })
})

describe('main', () => {
  test('writes the translated feed with the configured languages and self link', async () => {
    vi.stubEnv('BEFORE_LANGUAGE', 'fr')
    vi.stubEnv('AFTER_LANGUAGE', 'de')
    stubFeed(fixture('changelog.xml'))
    stubTranslation()
    const source = itemsOf(parseFeed(fixture('changelog.xml')))

    await main()

    const output = readOutput()
    const items = itemsOf(output)
    expect(items.map((item) => item.title)).toEqual(
      source.map((item) => `JA:${item.title}`)
    )
    expect(items.map((item) => item['content:encoded'])).toEqual(
      source.map((item) => `JA:${item['content:encoded']}`)
    )
    expect(items.map((item) => item.link)).toEqual(
      source.map((item) => item.link)
    )
    expect(output.rss.channel['atom:link']).toEqual({
      '@_href': FEED_SELF_URL,
      '@_rel': 'self',
      '@_type': 'application/rss+xml',
    })
    expect(output.rss.channel.language).toBe('de')
    expect(translationRequests).toHaveLength(4)
    expect(
      translationRequests.every(
        (request) => request.before === 'fr' && request.after === 'de'
      )
    ).toBe(true)
    expect(console.warn).not.toHaveBeenCalled()
  })

  test('leaves items without a title or content untouched and does not translate them', async () => {
    stubFeed(fixture('broken.xml'))
    stubTranslation()
    const source = itemsOf(parseFeed(fixture('broken.xml')))

    await main()

    const items = itemsOf(readOutput())
    expect(items[0]).toEqual(source[0])
    expect(items[1]).toEqual(source[1])
    expect(items[2].title).toBe(`JA:${source[2].title}`)
    expect(items[2]['content:encoded']).toBe(
      `JA:${source[2]['content:encoded']}`
    )
    expect(translationRequests).toHaveLength(2)
  })

  test('keeps only the original title when only its translation fails', async () => {
    stubFeed(fixture('changelog.xml'))
    const source = itemsOf(parseFeed(fixture('changelog.xml')))
    stubTranslation((text) => text === source[0].title)

    await main()

    const items = itemsOf(readOutput())
    expect(items[0].title).toBe(source[0].title)
    expect(items[0]['content:encoded']).toBe(
      `JA:${source[0]['content:encoded']}`
    )
    expect(items[1].title).toBe(`JA:${source[1].title}`)
    expect(items[1]['content:encoded']).toBe(
      `JA:${source[1]['content:encoded']}`
    )
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      ['Translation API returned status 500'],
      [`Failed to translate title: ${source[0].link}`],
      ['1 translation(s) failed; original text was kept for them'],
    ])
  })

  test('keeps only the original content when only its translation fails', async () => {
    stubFeed(fixture('changelog.xml'))
    const source = itemsOf(parseFeed(fixture('changelog.xml')))
    stubTranslation((text) => text === source[1]['content:encoded'])

    await main()

    const items = itemsOf(readOutput())
    expect(items[0].title).toBe(`JA:${source[0].title}`)
    expect(items[0]['content:encoded']).toBe(
      `JA:${source[0]['content:encoded']}`
    )
    expect(items[1].title).toBe(`JA:${source[1].title}`)
    expect(items[1]['content:encoded']).toBe(source[1]['content:encoded'])
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      ['Translation API returned status 500'],
      [`Failed to translate content: ${source[1].link}`],
      ['1 translation(s) failed; original text was kept for them'],
    ])
  })

  test('produces the same output without duplicate items when run twice', async () => {
    stubFeed(fixture('changelog.xml'))
    stubTranslation()

    await main()
    const first = fs.readFileSync(outputPath, 'utf8')
    await main()
    const second = fs.readFileSync(outputPath, 'utf8')

    expect(second).toBe(first)
    expect(itemsOf(parseFeed(second))).toHaveLength(2)
  })

  test('writes a feed without items and calls no translation for an empty channel', async () => {
    stubFeed(fixture('empty.xml'))
    stubTranslation()

    await main()

    expect(readOutput().rss.channel.item).toBeUndefined()
    expect(translationRequests).toEqual([])
  })

  test('creates the output directory when it does not exist', async () => {
    outputPath = path.join(temporaryDirectory, 'nested', 'dir', 'changelog.xml')
    vi.stubEnv('OUTPUT_CHANGELOG_PATH', outputPath)
    stubFeed(fixture('changelog.xml'))
    stubTranslation()

    await main()

    expect(itemsOf(readOutput())).toHaveLength(2)
  })

  describe('when it cannot complete', () => {
    const PREVIOUS_OUTPUT = '<previous-output />'

    beforeEach(() => {
      fs.writeFileSync(outputPath, PREVIOUS_OUTPUT)
      stubTranslation()
    })

    test.each([
      [
        'an HTTP 500 response',
        () => new HttpResponse('failure', { status: 500 }),
        new Error('HTTP error! status: 500'),
      ],
      [
        'an empty 200 response',
        () => new HttpResponse('', { status: 200 }),
        new Error(INVALID_RSS_MESSAGE),
      ],
      [
        'a non-RSS 200 response',
        () => HttpResponse.text(fixture('not-rss.txt')),
        new Error(INVALID_RSS_MESSAGE),
      ],
    ])(
      'rejects and keeps the previous output for %s',
      async (_name, respond, error) => {
        server.use(http.get(FEED_URL, respond))

        await expect(main()).rejects.toThrow(error)

        expect(fs.readFileSync(outputPath, 'utf8')).toBe(PREVIOUS_OUTPUT)
        expect(translationRequests).toEqual([])
      }
    )

    test('rejects and keeps the previous output for a network error', async () => {
      server.use(http.get(FEED_URL, () => HttpResponse.error()))

      await expect(main()).rejects.toBeInstanceOf(TypeError)

      expect(fs.readFileSync(outputPath, 'utf8')).toBe(PREVIOUS_OUTPUT)
      expect(translationRequests).toEqual([])
    })

    test('rejects and keeps the previous output when GAS_URL is not set', async () => {
      stubFeed(fixture('changelog.xml'))
      vi.stubEnv('GAS_URL', undefined)

      await expect(main()).rejects.toThrow(new Error('GAS_URL is not set'))

      expect(fs.readFileSync(outputPath, 'utf8')).toBe(PREVIOUS_OUTPUT)
    })
  })
})
