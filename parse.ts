/**
 * 链接解析
 * - CDN 链接（.mp3 / .m4a）直接短路返回
 * - 其余链接拉 HTML 后用 cheerio 提取 og:audio / og:title / og:image 等
 * - 用 AbortController 真正取消 fetch（替代原 cloud-functions 的假超时）
 */

import * as cheerio from "cheerio"
import type { CheerioAPI } from "cheerio"
import type { ContentData, RequestRes } from "./types.ts"
import { Code } from "./types.ts"

const MAX_FETCH_MILLI = 4_000
const WX_AUDIO_URL = "https://res.wx.qq.com/voice/getvoice?mediaid="
// 桌面浏览器 UA，避免某些站点对裸 fetch 返回挑战页
const FETCH_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"

/** 主入口 */
export async function parseText(link: string): Promise<RequestRes<ContentData>> {
  if (judgeIsCdnLink(link)) {
    return { code: Code.OK, data: { infoType: "podcast", audioUrl: link } }
  }
  const html = await fetchLink(link)
  if (!html) return { code: Code.NotFound }
  return parseHtml(html, link)
}

/** 判断是否为 https 协议的 mp3 / m4a 直链 */
function judgeIsCdnLink(link: string): boolean {
  const reg = /^http(s)?:\/\/[\w.-]*\w{1,32}\.\w{2,6}\/\S+.(mp3|m4a)[?=&\w]*$/g
  return Array.from(link.matchAll(reg)).length > 0
}

/** 拉取 HTML，4s 内必须开始返回（abort 真取消底层请求） */
async function fetchLink(link: string): Promise<string> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), MAX_FETCH_MILLI)
  try {
    const res = await fetch(link, {
      method: "GET",
      signal: ac.signal,
      headers: { "User-Agent": FETCH_UA, Accept: "text/html,*/*" },
    })
    if (!res.ok) return ""
    const html = await res.text()
    const lower = html.toLowerCase()
    // 一些站点返回极简 HTML（验证页 / 错误页），必须包含 head + meta 才有解析价值
    if (!lower.includes("head") || !lower.includes("meta")) return ""
    return html
  } catch {
    return ""
  } finally {
    clearTimeout(timer)
  }
}

/** 从 HTML 中解析出播客信息 */
function parseHtml(html: string, originLink: string): RequestRes<ContentData> {
  const $ = cheerio.load(html)
  let appName = ""
  let sourceType = ""
  let title = ""
  let audioUrl = ""
  let description = ""
  let imageUrl = ""
  let twitterImage = ""
  let linkUrl = ""
  let seriesName = ""
  let seriesUrl = ""

  // 是否为微信公众号
  const isMp = originLink.includes("mp.weixin.qq.com")

  $("head meta").each((_, el) => {
    const meta = $(el)
    const p = meta.attr("property")
    const n = meta.attr("name")
    const c = meta.attr("content") ?? ""
    if (p === "og:title") title = c
    else if (p === "og:description" || p === "description") description = c
    else if (p === "og:image") imageUrl = c
    else if (p === "og:audio") audioUrl = c
    else if (n === "application-name") appName = c
    else if (p === "twitter:image") twitterImage = c
    else if (p === "og:url") linkUrl = c
    else if (p === "og:site_name" && !appName) appName = c
  })

  // og:audio 缺失时退而求其次，正则匹配 mp3 / m4a
  if (!audioUrl) {
    audioUrl = getAudioUrl(html, { isMp })
    if (!audioUrl) return { code: Code.NotFound }
  }

  if (!imageUrl && twitterImage) imageUrl = twitterImage
  if (!title) title = $("head title").text().trim()

  // 解析 schema.org 的 JSON-LD（Apple Podcast / 小宇宙 都靠这个）
  $("head script").each((_, el) => {
    const spt = $(el)
    const name = spt.attr("name")
    if (name !== "schema:podcast-show" && name !== "schema:podcast-episode") return
    let json: Record<string, any> = {}
    try {
      json = JSON.parse(spt.text())
    } catch {
      return
    }
    if (name === "schema:podcast-show") {
      const epUrl: string = json.url ?? ""
      if (epUrl) linkUrl = epUrl
      const partOfSeries: Record<string, string> = json.partOfSeries ?? {}
      seriesName = partOfSeries.name ?? ""
      seriesUrl = partOfSeries.url ?? ""
      if (json.description) description = json.description
    } else {
      if (json.name) title = json.name
      if (json.description) description = json.description
      if (json.isPartOf) seriesName = json.isPartOf
    }
  })

  // 微信公众号：图片有防盗链，置空；从昵称取 seriesName
  if (isMp) {
    sourceType = "weixin_mp"
    imageUrl = ""
    const reg4Mp = /(?<=class="profile_nickname">)\S+(?=<\/strong>)/g
    for (const m of html.matchAll(reg4Mp)) {
      seriesName = m[0]
    }
  }

  if (!linkUrl) linkUrl = originLink

  if (appName === "小宇宙") sourceType = "xiaoyuzhou"
  else if (appName === "一派·Podcast") {
    sourceType = "sspai"
    if (!seriesName) seriesName = "一派·Podcast"
    if (!seriesUrl) seriesUrl = "https://sspai.typlog.io/"
  } else if (linkUrl.includes("podcasts.apple.com")) sourceType = "apple_podcast"
  else if (appName && !seriesName) seriesName = appName

  return {
    code: Code.OK,
    data: {
      infoType: "podcast",
      title,
      audioUrl,
      description,
      imageUrl,
      linkUrl,
      sourceType,
      seriesName,
      seriesUrl,
    },
  }
}

/** 全局搜 mp3 / m4a 直链；微信公众号额外支持 voice_id 提取 */
function getAudioUrl(html: string, opt: { isMp: boolean }): string {
  const reg0 =
    /http(s)?:\/\/[^\s/"']{2,40}\/[^\s"']{2,240}\.(mp3|m4a)\?[^\s/"']{3,240}/g
  for (const m of html.matchAll(reg0)) return m[0]
  const reg = /http(s)?:\/\/[^\s/"']{2,40}\/[^\s"']{2,240}\.(mp3|m4a)/g
  for (const m of html.matchAll(reg)) return m[0]
  if (!opt.isMp) return ""
  const reg2 = /(?<="voice_id":")\w{10,50}(?=")/g
  for (const m of html.matchAll(reg2)) return WX_AUDIO_URL + m[0]
  const reg3 = /(?<='voice_id':')\w{10,50}(?=')/g
  for (const m of html.matchAll(reg3)) return WX_AUDIO_URL + m[0]
  return ""
}

// 保留 CheerioAPI 类型引用，避免编译器在某些 strip-types 模式下报未使用
export type { CheerioAPI }
