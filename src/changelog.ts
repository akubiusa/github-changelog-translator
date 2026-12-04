import XMLBuilder from 'fast-xml-builder'
import { XMLParser } from 'fast-xml-parser'
import fs from 'node:fs'
import path from 'node:path'

/**
 * GitHub Changelog の RSS をパースした結果のうち、本ツールが参照・出力する構造。
 *
 * channel の `atom:link` と `language` は、出力時に翻訳済みフィード自身の値で置き換える。
 */
export interface Feed {
  rss: {
    '@_xmlns:content': string
    '@_xmlns:wfw': string
    '@_xmlns:dc': string
    '@_xmlns:atom': string
    '@_version': string
    '@_xmlns:sy': string
    '@_xmlns:slash': string
    channel: {
      title: string
      link: string
      description: string
      lastBuildDate: string
      generator: string
      'atom:link': {
        '@_href': string
        '@_rel': string
        '@_type': string
      }
      language: string
      item?: {
        title: string | null
        link: string
        comments: string
        pubDate: string
        category: string
        guid: string
        description: string
        'content:encoded': string | null
        'wfw:commentRss': string
        'slash:comments': string
      }[]
    }
  }
}

/**
 * RSS を HTTP で取得し、本文のテキストを返す。
 *
 * @param url 取得元の URL
 * @returns レスポンスの本文
 * @throws HTTP ステータスが 2xx 以外の場合、通信に失敗した場合
 */
export async function fetchFeedXml(url: string): Promise<string> {
  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`HTTP error! status: ${response.status}`)
  }
  return await response.text()
}

/**
 * RSS の本文をパースする。属性は保持し、`rss.channel.item` は 1 件でも常に配列にする。
 *
 * @param xml RSS の本文
 * @returns パース結果
 * @throws `rss.channel` が存在しない場合（空の本文、RSS ではない本文など）
 */
export function parseFeed(xml: string): Feed {
  const parser = new XMLParser({
    ignoreAttributes: false,
    isArray: (_name, jPath) => jPath === 'rss.channel.item',
  })
  const feed = parser.parse(xml) as Partial<Feed>
  if (!feed.rss?.channel) {
    throw new Error('Invalid RSS feed: rss.channel is missing')
  }
  return feed as Feed
}

/**
 * Google Apps Script 経由でテキストを翻訳する。
 *
 * HTTP ステータスが 200 以外の場合、通信エラーの場合、レスポンスの JSON が不正な場合、
 * 翻訳結果が空文字の場合は、いずれも翻訳失敗として null を返す。
 * 呼び出し側は null の場合に原文を維持すること。
 *
 * @param message 翻訳対象のテキスト
 * @param before 翻訳元の言語
 * @param after 翻訳先の言語
 * @returns 翻訳結果。翻訳に失敗した場合は null
 * @throws GAS_URL が設定されていない場合
 */
export async function translate(
  message: string,
  before: string,
  after: string
): Promise<string | null> {
  const GASUrl = process.env.GAS_URL
  if (!GASUrl) {
    throw new Error('GAS_URL is not set')
  }
  try {
    const response = await fetch(GASUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body: JSON.stringify({
        before,
        after,
        text: message,
        mode: 'html',
      }),
    })
    if (response.status !== 200) {
      console.warn(`Translation API returned status ${response.status}`)
      return null
    }
    const data = (await response.json()) as {
      response?: {
        result?: unknown
      }
    }
    const result = data.response?.result
    if (typeof result !== 'string' || result.trim() === '') {
      console.warn('Translation API returned an empty or invalid result')
      return null
    }
    return result
  } catch (error) {
    console.warn('Translation API request failed:', error)
    return null
  }
}

/**
 * テキストを翻訳する。翻訳に失敗した場合は原文を返す。
 *
 * @param message 翻訳対象のテキスト
 * @param before 翻訳元の言語
 * @param after 翻訳先の言語
 * @returns 翻訳結果と、翻訳に成功したかどうか
 */
export async function translateOrKeep(
  message: string,
  before: string,
  after: string
): Promise<{ text: string; translated: boolean }> {
  const result = await translate(message, before, after)
  return result === null
    ? { text: message, translated: false }
    : { text: result, translated: true }
}

/**
 * フィードの各 item のタイトルと本文を翻訳して書き換える。
 *
 * タイトルまたは本文が空の item は変更しない。翻訳に失敗した場合は、タイトル・本文ごとに
 * 原文を維持して警告を出す。
 *
 * @param feed 書き換え対象のフィード
 * @param before 翻訳元の言語
 * @param after 翻訳先の言語
 * @returns 翻訳に失敗したタイトルと本文の件数（別々に数える）
 * @throws GAS_URL が設定されていない場合
 */
export async function translateItems(
  feed: Feed,
  before: string,
  after: string
): Promise<number> {
  let failedCount = 0
  const items = feed.rss.channel.item ?? []
  for (const item of items) {
    const title = item.title
    const content = item['content:encoded']
    if (!title || !content) {
      continue
    }

    const translatedTitle = await translateOrKeep(title, before, after)
    item.title = translatedTitle.text
    if (!translatedTitle.translated) {
      failedCount++
      console.warn(`Failed to translate title: ${item.link}`)
    }

    const translatedContent = await translateOrKeep(content, before, after)
    item['content:encoded'] = translatedContent.text
    if (translatedContent.translated) {
      continue
    }

    failedCount++
    console.warn(`Failed to translate content: ${item.link}`)
  }
  if (failedCount > 0) {
    console.warn(
      `${failedCount} translation(s) failed; original text was kept for them`
    )
  }
  return failedCount
}

/**
 * フィードの channel に翻訳済みフィード自身の情報を設定し、XML 文字列にする。
 *
 * channel の `atom:link rel="self"` と `language` を書き換える（引数の feed を変更する）。
 *
 * @param feed 出力するフィード
 * @param language 翻訳先の言語
 * @param selfUrl 翻訳済みフィード自身の公開 URL
 * @returns XML 文字列
 */
export function buildFeedXml(
  feed: Feed,
  language: string,
  selfUrl: string
): string {
  feed.rss.channel['atom:link'] = {
    '@_href': selfUrl,
    '@_rel': 'self',
    '@_type': 'application/rss+xml',
  }
  feed.rss.channel.language = language
  const builder = new XMLBuilder({
    ignoreAttributes: false,
  })
  return builder.build(feed)
}

/**
 * XML を指定のパスに書き込む。出力先のディレクトリがなければ作成する。
 *
 * @param outputPath 出力先のファイルパス
 * @param xml 書き込む XML 文字列
 * @throws 書き込みに失敗した場合
 */
export function writeFeed(outputPath: string, xml: string): void {
  const outputDirectory = path.dirname(outputPath)
  if (!fs.existsSync(outputDirectory)) {
    fs.mkdirSync(outputDirectory, { recursive: true })
  }
  fs.writeFileSync(outputPath, xml)
}

/**
 * RSS を取得して各 item のタイトルと本文を翻訳し、翻訳済みの RSS をファイルに出力する。
 *
 * 取得元・翻訳言語・出力先・公開 URL は環境変数 `GITHUB_CHANGELOG_URL`、
 * `BEFORE_LANGUAGE`、`AFTER_LANGUAGE`、`OUTPUT_CHANGELOG_PATH`、
 * `OUTPUT_FEED_URL` で変更できる。出力する channel の `atom:link rel="self"` には
 * `OUTPUT_FEED_URL` を、`language` には翻訳先言語を設定する。
 *
 * @throws GAS_URL が設定されていない場合、RSS の取得・パース・出力に失敗した場合
 */
export async function main(): Promise<void> {
  const githubChangeLogURL =
    process.env.GITHUB_CHANGELOG_URL ?? 'https://github.blog/changelog/feed/'
  const beforeLanguage = process.env.BEFORE_LANGUAGE ?? 'en'
  const afterLanguage = process.env.AFTER_LANGUAGE ?? 'ja'
  const outputChangeLogPath =
    process.env.OUTPUT_CHANGELOG_PATH ?? 'output/changelog.xml'
  const outputFeedURL =
    process.env.OUTPUT_FEED_URL ??
    'https://book000.github.io/github-changelog-translator/changelog.xml'

  const feed = parseFeed(await fetchFeedXml(githubChangeLogURL))
  await translateItems(feed, beforeLanguage, afterLanguage)
  writeFeed(
    outputChangeLogPath,
    buildFeedXml(feed, afterLanguage, outputFeedURL)
  )
}
