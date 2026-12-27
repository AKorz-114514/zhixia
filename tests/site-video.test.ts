import { describe, expect, it } from 'vitest'
import {
  createSitePlanState,
  extractLinks,
  isAllowedByRobots,
  normalizeUrl,
  parseRobotsTxt,
  planSitePages,
  sameOrigin,
  type RobotsRules,
  type SitePlanState
} from '../src/core/importers/site'
import {
  extractSubtitleTracks,
  extractVideoSources,
  isSubtitleUrl,
  parseSubtitles
} from '../src/core/importers/video'

// All tests use synthetic strings only: no network, no jsdom, no fixtures.

// ---------------------------------------------------------------------------
// site.ts: URL helpers and link extraction
// ---------------------------------------------------------------------------

describe('normalizeUrl / sameOrigin', () => {
  it('normalizes absolute URLs, resolves relative ones and removes fragments', () => {
    expect(normalizeUrl('https://Example.com/a/b/../c#frag')).toBe('https://example.com/a/c')
    expect(normalizeUrl('../next?x=1#frag', 'https://example.com/dir/page.html')).toBe(
      'https://example.com/next?x=1'
    )
    expect(normalizeUrl('HTTPS://EXAMPLE.COM:443/a')).toBe('https://example.com/a')
    expect(normalizeUrl('/root?q=%E4%B8%AD#x', 'https://example.com/a/b')).toBe(
      'https://example.com/root?q=%E4%B8%AD'
    )
  })

  it('rejects invalid or non-http(s) URLs with descriptive errors', () => {
    expect(() => normalizeUrl('ftp://example.com/a')).toThrow(/http\/https/)
    expect(() => normalizeUrl('/relative')).toThrow(/无效的 URL/)
    expect(() => normalizeUrl('   ')).toThrow(/不能为空/)
    expect(() => normalizeUrl('https://example.com/a', 'not-a-url')).toThrow(/baseUrl/)
    expect(() => normalizeUrl(123 as unknown as string)).toThrow(/字符串/)
  })

  it('compares scheme, host and port while ignoring paths and fragments', () => {
    expect(sameOrigin('https://example.com/a', 'https://example.com:443/b?x=1#f')).toBe(true)
    expect(sameOrigin('https://example.com/a', 'http://example.com/a')).toBe(false)
    expect(sameOrigin('https://example.com/a', 'https://example.com:8443/a')).toBe(false)
    expect(sameOrigin('https://example.com/a', 'https://sub.example.com/a')).toBe(false)
    expect(sameOrigin('not a url', 'https://example.com')).toBe(false)
  })
})

describe('extractLinks', () => {
  const base = 'https://example.com/start/index.html'
  const html = `
    <base href="/docs/">
    <a href="intro.html#part">  Intro <em>Page</em>  </a>
    <a href="/docs/intro.html">Duplicate</a>
    <a href="next.html?x=1&amp;y=2#top">Next &amp; More</a>
    <a href="/file.pdf">PDF</a>
    <a href="/img/pic.PNG?size=2">pic</a>
    <a href="/video/movie.mp4">movie</a>
    <a href="/archive.zip">zip</a>
    <a href="/binary/doc.docx">docx</a>
    <a href="mailto:test@example.com">mail</a>
    <a href="javascript:alert(1)">js</a>
    <a href="data:text/plain,hi">data</a>
    <a href="#section">fragment</a>
    <a href="   ">empty</a>
    <a href="/nodot/title" title="  Title &amp; thing  "></a>
    <a href="/relative">Relative</a>
    <a href="//cdn.example.com/lib.svg">svg</a>
    <script>const markup = '<a href="/script-link">bad</a>'</script>
    <!-- <a href="/comment-link">bad</a> -->
  `

  it('resolves relative links and filters fragments, schemes, attachments and duplicates', () => {
    expect(extractLinks(html, base)).toEqual([
      { url: 'https://example.com/docs/intro.html', anchorText: 'Intro Page' },
      { url: 'https://example.com/docs/next.html?x=1&y=2', anchorText: 'Next & More' },
      { url: 'https://example.com/nodot/title', anchorText: 'Title & thing' },
      { url: 'https://example.com/relative', anchorText: 'Relative' }
    ])
  })

  it('skips fragment-only links and fills an empty anchor text from a later duplicate', () => {
    const links = extractLinks(
      '<a href="#top">Top</a><a href="/same"></a><a href="/same#again">Later</a>',
      'https://example.com/page'
    )
    expect(links).toEqual([{ url: 'https://example.com/same', anchorText: 'Later' }])
  })

  it('does not parse anchor markup inside scripts, styles or comments', () => {
    const links = extractLinks(
      `
        <style>.x::after { content: "<a href='/css-link'>no</a>"; }</style>
        <script>const a = '<a href="/script-link">no</a>'</script>
        <template><a href="/template-link">no</a></template>
        <!-- <a href="/comment-link">no</a> -->
        <a href="/real">Real</a>
      `,
      'https://example.com/'
    )
    expect(links).toEqual([{ url: 'https://example.com/real', anchorText: 'Real' }])
  })

  it('rejects malformed arguments instead of throwing from individual bad links', () => {
    expect(() => extractLinks(null as unknown as string, base)).toThrow(/html/)
    expect(() => extractLinks('<a>', 'not-a-url')).toThrow(/baseUrl/)
    expect(
      extractLinks('<a href="http://[broken">Bad</a><a href="/ok">OK</a>', base)
    ).toEqual([{ url: 'https://example.com/ok', anchorText: 'OK' }])
  })
})

// ---------------------------------------------------------------------------
// site.ts: robots.txt
// ---------------------------------------------------------------------------

describe('parseRobotsTxt / isAllowedByRobots', () => {
  const robots = [
    '# mixed case fields and comments',
    'User-agent: *',
    'Disallow: /private',
    'Allow: /private/public',
    'Disallow: /search?q=private',
    'Disallow: /tmp/*.zip$',
    'Crawl-delay: 2',
    'Sitemap: https://example.com/sitemap.xml',
    '',
    'USER-AGENT: ZhixiaBot',
    'DISALLOW: /bot-only',
    'Allow:'
  ].join('\r\n')

  it('parses groups and supports allow/deny, empty Disallow and crawl metadata', () => {
    const policy = parseRobotsTxt(robots)

    expect(policy.userAgent).toBe('*')
    expect(policy.matchedGroups).toEqual(['*'])
    expect(policy.rules).toEqual([
      { type: 'disallow', path: '/private' },
      { type: 'allow', path: '/private/public' },
      { type: 'disallow', path: '/search?q=private' },
      { type: 'disallow', path: '/tmp/*.zip$' }
    ])
    expect(policy.crawlDelaySeconds).toBe(2)
    expect(policy.sitemaps).toEqual(['https://example.com/sitemap.xml'])

    const allowAll = parseRobotsTxt('User-agent: *\nDisallow:\n')
    expect(allowAll.rules).toEqual([])
    expect(isAllowedByRobots('https://example.com/anything', allowAll)).toBe(true)
  })

  it('uses longest-prefix matching and lets Allow win an equal-length tie', () => {
    const policy = parseRobotsTxt(robots)

    expect(isAllowedByRobots('https://example.com/private', policy)).toBe(false)
    expect(isAllowedByRobots('https://example.com/private/public/page', policy)).toBe(true)
    // Plainprefix rules: /private also blocks /privateer.
    expect(isAllowedByRobots('https://example.com/privateer', policy)).toBe(false)

    const tie = parseRobotsTxt('User-agent: *\nDisallow: /same\nAllow: /same\n')
    expect(isAllowedByRobots('https://example.com/same', tie)).toBe(true)
  })

  it('includes the query string when matching and supports * and $ patterns', () => {
    const policy = parseRobotsTxt(robots)

    expect(isAllowedByRobots('https://example.com/search?q=private', policy)).toBe(false)
    expect(isAllowedByRobots('https://example.com/search?q=private&x=1', policy)).toBe(false)
    expect(isAllowedByRobots('https://example.com/search?q=public', policy)).toBe(true)
    expect(isAllowedByRobots('https://example.com/tmp/archive.zip', policy)).toBe(false)
    expect(isAllowedByRobots('https://example.com/tmp/archive.zip?download=1', policy)).toBe(true)
  })

  it('matches named user agents case-insensitively and falls back to *', () => {
    const specific = parseRobotsTxt(robots, 'ZhixiaBot/1.0')
    expect(specific.matchedGroups).toEqual(['zhixiabot'])
    expect(specific.rules).toEqual([{ type: 'disallow', path: '/bot-only' }])
    expect(isAllowedByRobots('https://example.com/private', specific)).toBe(true)
    expect(isAllowedByRobots('https://example.com/bot-only', specific)).toBe(false)

    const lowerCase = parseRobotsTxt(robots, 'zhixiabot')
    expect(lowerCase.matchedGroups).toEqual(['zhixiabot'])

    const fallback = parseRobotsTxt(robots, 'SomeOtherBot/9')
    expect(fallback.matchedGroups).toEqual(['*'])
    expect(isAllowedByRobots('https://example.com/private', fallback)).toBe(false)
  })

  it('merges multiple matching groups and accepts a bare rule array', () => {
    const policy = parseRobotsTxt(
      [
        'User-agent: MyBot',
        'Disallow: /a',
        '',
        'User-agent: mybot',
        'Disallow: /b'
      ].join('\n'),
      'mybot/2.0'
    )
    expect(policy.rules).toEqual([
      { type: 'disallow', path: '/a' },
      { type: 'disallow', path: '/b' }
    ])
    expect(isAllowedByRobots('https://example.com/a', policy)).toBe(false)
    expect(isAllowedByRobots('https://example.com/b', policy)).toBe(false)

    expect(
      isAllowedByRobots('https://example.com/x', [{ type: 'disallow', path: '/x' }])
    ).toBe(false)
  })

  it('treats path matching as case-sensitive and ignores malformed lines', () => {
    const policy = parseRobotsTxt(
      ['nonsense', 'User-agent: *', 'Disallow', 'Disallow: /Admin', 'Disallow: /search'].join(
        '\n'
      )
    )
    expect(policy.rules).toEqual([
      { type: 'disallow', path: '/Admin' },
      { type: 'disallow', path: '/search' }
    ])
    expect(isAllowedByRobots('https://example.com/Admin', policy)).toBe(false)
    expect(isAllowedByRobots('https://example.com/admin', policy)).toBe(true)
    expect(isAllowedByRobots('https://example.com/search?q=1', policy)).toBe(false)
  })

  it('handles malformed arguments and invalid URLs defensively', () => {
    const policy = parseRobotsTxt('User-agent: *\nDisallow: /\n')
    expect(() => parseRobotsTxt(123 as unknown as string)).toThrow(/字符串/)
    expect(() => parseRobotsTxt('', null as unknown as string)).toThrow(/userAgent/)
    expect(isAllowedByRobots('not-a-url', policy)).toBe(false)
    expect(isAllowedByRobots('ftp://example.com/file', policy)).toBe(false)
    expect(isAllowedByRobots('https://example.com/file', null as unknown as RobotsRules)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// site.ts: crawl planner limits, state and robots integration
// ---------------------------------------------------------------------------

describe('planSitePages', () => {
  const startUrl = 'https://site.example/docs/start.html'
  const aUrl = 'https://site.example/docs/a'
  const childUrl = 'https://site.example/docs/child.html'
  const startHtml = `
    <a href="/docs/a#one"> A </a>
    <a href="/docs/b">B</a>
    <a href="https://other.example/ext">External</a>
    <a href="/docs/a">A duplicate</a>
    <a href="/docs/file.pdf">PDF</a>
  `
  const aHtml = `
    <a href="child.html">Child</a>
    <a href="/docs/start.html">Back</a>
    <a href="/docs/b#x">B</a>
  `

  it('returns the start page at depth 0 and same-origin children at depth 1', () => {
    const state = createSitePlanState()
    expect(planSitePages(startUrl, startHtml, {}, state)).toEqual([
      { url: startUrl, depth: 0, anchorText: '' },
      { url: aUrl, depth: 1, anchorText: 'A' },
      { url: 'https://site.example/docs/b', depth: 1, anchorText: 'B' }
    ])
    expect([...state.visited]).toEqual([
      startUrl,
      aUrl,
      'https://site.example/docs/b'
    ])
    expect(state.depths?.get(aUrl)).toBe(1)
  })

  it('expands previously returned pages only once and never goes deeper than 2', () => {
    const state = createSitePlanState()
    planSitePages(startUrl, startHtml, {}, state)

    const second = planSitePages(aUrl, aHtml, {}, state)
    expect(second).toEqual([{ url: childUrl, depth: 2, anchorText: 'Child' }])

    const third = planSitePages(childUrl, '<a href="/docs/grandchild">Grandchild</a>', {}, state)
    expect(third).toEqual([])
    // Repeated HTML for a visited page does not re-emit its children.
    expect(planSitePages(aUrl, aHtml, {}, state)).toEqual([])
    expect(state.depths?.get(childUrl)).toBe(2)
  })

  it('honours maxDepth as a configurable lower bound', () => {
    const state = createSitePlanState()
    const first = planSitePages(startUrl, startHtml, { maxDepth: 1 }, state)
    expect(first.map((page) => page.depth)).toEqual([0, 1, 1])
    expect(planSitePages(aUrl, aHtml, { maxDepth: 1 }, state)).toEqual([])
  })

  it('hard-caps maxDepth at 2 even when a larger value is requested', () => {
    const state = createSitePlanState()
    planSitePages(startUrl, startHtml, {}, state)
    planSitePages(aUrl, aHtml, {}, state)

    expect(
      planSitePages(childUrl, '<a href="/docs/grandchild">Grandchild</a>', { maxDepth: 5 }, state)
    ).toEqual([])
  })

  it('default-caps and hard-caps maxPages at 30 including the start page', () => {
    const manyLinks = Array.from({ length: 50 }, (_, index) => `<a href="/p${index}">P${index}</a>`).join(
      ''
    )
    const root = 'https://site.example/'

    const defaults = planSitePages(root, manyLinks, {}, createSitePlanState())
    expect(defaults).toHaveLength(30)
    expect(defaults[0]).toEqual({ url: root, depth: 0, anchorText: '' })
    expect(defaults.filter((page) => page.depth === 1)).toHaveLength(29)

    const hardCap = planSitePages(root, manyLinks, { maxPages: 100 }, createSitePlanState())
    expect(hardCap).toHaveLength(30)

    const custom = planSitePages(root, manyLinks, { maxPages: 3 }, createSitePlanState())
    expect(custom.map((page) => page.url)).toEqual([root, 'https://site.example/p0', 'https://site.example/p1'])
  })

  it('allows cross-origin links only when sameOrigin is explicitly false', () => {
    const html = '<a href="https://other.example/ext">External</a><a href="/local">Local</a>'
    const sameOnly = planSitePages(startUrl, html, {}, createSitePlanState())
    expect(sameOnly.map((page) => page.url)).toEqual([startUrl, 'https://site.example/local'])

    const crossOrigin = planSitePages(startUrl, html, { sameOrigin: false }, createSitePlanState())
    expect(crossOrigin.map((page) => page.url)).toEqual([
      startUrl,
      'https://other.example/ext',
      'https://site.example/local'
    ])
  })

  it('skips links disallowed by an optional robots policy', () => {
    const robots = parseRobotsTxt('User-agent: *\nDisallow: /blocked\n')
    const pages = planSitePages(
      startUrl,
      '<a href="/blocked">Blocked</a><a href="/open">Open</a>',
      { robots },
      createSitePlanState()
    )
    expect(pages.map((page) => page.url)).toEqual([startUrl, 'https://site.example/open'])
  })

  it('validates arguments and merges cleanly with a pre-seeded state', () => {
    expect(() => planSitePages('not-a-url', '')).toThrow(/startUrl/)
    expect(() => planSitePages(startUrl, null as unknown as string)).toThrow(/html/)
    expect(() => planSitePages(startUrl, '', { maxPages: 0 })).toThrow(/maxPages/)
    expect(() => planSitePages(startUrl, '', { maxDepth: -1 })).toThrow(/maxDepth/)
    expect(() =>
      planSitePages(startUrl, '', { sameOrigin: 'yes' as unknown as boolean })
    ).toThrow(/sameOrigin/)
    expect(() => planSitePages(startUrl, '', {}, {} as SitePlanState)).toThrow(/state\.visited/)

    const state: SitePlanState = { visited: new Set([startUrl]) }
    const pages = planSitePages(startUrl, '<a href="/next">Next</a>', {}, state)
    expect(pages).toEqual([{ url: 'https://site.example/next', depth: 1, anchorText: 'Next' }])
    expect(state.depths?.get(startUrl)).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// video.ts: subtitle URL detection and SRT/WebVTT parsing
// ---------------------------------------------------------------------------

describe('isSubtitleUrl', () => {
  it('recognizes subtitle paths with query strings and fragments', () => {
    expect(isSubtitleUrl('https://example.com/subs/en.vtt?token=1')).toBe(true)
    expect(isSubtitleUrl('https://example.com/subs/en.SRT#x')).toBe(true)
    expect(isSubtitleUrl('/captions/lesson.webvtt?x=1')).toBe(true)
    expect(isSubtitleUrl('lesson.srt')).toBe(true)
  })

  it('rejects non-subtitle and non-http(s) URLs', () => {
    expect(isSubtitleUrl('https://example.com/lesson.vtt.txt')).toBe(false)
    expect(isSubtitleUrl('https://example.com/watch?v=lesson.vtt')).toBe(false)
    expect(isSubtitleUrl('data:text/vtt;base64,AAAA')).toBe(false)
    expect(isSubtitleUrl('javascript:alert(1)//x.vtt')).toBe(false)
    expect(isSubtitleUrl('')).toBe(false)
    expect(isSubtitleUrl(null as unknown as string)).toBe(false)
  })
})

describe('parseSubtitles', () => {
  it('parses SRT with BOM, CRLF, formatting, entities and multiline cues', () => {
    const srt = [
      '\uFEFF1',
      '00:00:01,000 --> 00:00:03,500',
      '<i>Hello</i> &amp; welcome',
      'Second line<br>break',
      '',
      '2',
      '00:00:04,000 --> 00:00:05,000',
      '<font color="#fff">Bye</font>',
      ''
    ].join('\r\n')

    const parsed = parseSubtitles(srt)
    expect(parsed.format).toBe('srt')
    expect(parsed.cues).toEqual([
      { startMs: 1000, endMs: 3500, text: 'Hello & welcome\nSecond line\nbreak' },
      { startMs: 4000, endMs: 5000, text: 'Bye' }
    ])
    expect(parsed.text).toBe('Hello & welcome Second line break Bye')
  })

  it('parses WebVTT headers, cue ids, NOTE/STYLE blocks, settings and voice tags', () => {
    const vtt = `WEBVTT - demo

NOTE this note is ignored
and this line too

STYLE
::cue { color: yellow; }

cue-one
00:01.000 --> 00:03.250 align:start position:20%
<v Roger>Hello <00:00:02.000>there</v>

00:00:06.000 --> 00:00:07.000
Next &amp; more
`

    const parsed = parseSubtitles(vtt, 'auto')
    expect(parsed.format).toBe('vtt')
    expect(parsed.cues).toEqual([
      { startMs: 1000, endMs: 3250, text: 'Hello there' },
      { startMs: 6000, endMs: 7000, text: 'Next & more' }
    ])
    expect(parsed.text).toBe('Hello there\n\nNext & more')
  })

  it('merges nearby cues into paragraphs and starts a new one after a pause', () => {
    const srt = [
      '1',
      '00:00:00,000 --> 00:00:01,000',
      'One',
      '',
      '2',
      '00:00:01,200 --> 00:00:02,000',
      'two',
      '',
      '3',
      '00:00:04,500 --> 00:00:05,500',
      'Three',
      ''
    ].join('\n')

    const parsed = parseSubtitles(srt)
    expect(parsed.cues).toHaveLength(3)
    expect(parsed.text).toBe('One two\n\nThree')
  })

  it('joins adjacent CJK cues without inserting a space', () => {
    const srt = [
      '1',
      '00:00:00,000 --> 00:00:01,000',
      '你好',
      '',
      '2',
      '00:00:01,100 --> 00:00:02,000',
      '世界',
      ''
    ].join('\n')
    expect(parseSubtitles(srt).text).toBe('你好世界')
  })

  it('tolerates malformed input, invalid timings, reversed ranges and missing blanks', () => {
    expect(parseSubtitles('not a subtitle file')).toEqual({
      format: 'unknown',
      cues: [],
      text: ''
    })
    expect(parseSubtitles('')).toEqual({ format: 'unknown', cues: [], text: '' })
    expect(parseSubtitles(null as unknown as string)).toEqual({
      format: 'unknown',
      cues: [],
      text: ''
    })

    const malformed = [
      'WEBVTT',
      '00:99:99,000 --> bad',
      '00:00:05.000 --> 00:00:04.000',
      '<i>Backwards</i>',
      '00:00:06,000 --> 00:00:07,000',
      'Good'
    ].join('\n')
    const parsed = parseSubtitles(malformed)
    expect(parsed.format).toBe('vtt')
    expect(parsed.cues).toEqual([
      { startMs: 5000, endMs: 5000, text: 'Backwards' },
      { startMs: 6000, endMs: 7000, text: 'Good' }
    ])

    const noBlank = [
      '1',
      '00:00:00,000 --> 00:00:01,000',
      'One',
      '2',
      '00:00:02,000 --> 00:00:03,000',
      'Two',
      ''
    ].join('\n')
    expect(parseSubtitles(noBlank).cues.map((cue) => cue.text)).toEqual(['One', 'Two'])
  })

  it('honours explicit format hints and falls back to autodetection for unknown hints', () => {
    const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n'
    const srt = '1\n00:00:01,000 --> 00:00:02,000\nHello\n'
    expect(parseSubtitles(vtt, 'vtt').format).toBe('vtt')
    expect(parseSubtitles(vtt, 'webvtt').format).toBe('vtt')
    expect(parseSubtitles(srt, 'srt').format).toBe('srt')
    expect(parseSubtitles(srt, 'bogus' as never).format).toBe('srt')
  })
})

// ---------------------------------------------------------------------------
// video.ts: public HTML track and optional video-source extraction
// ---------------------------------------------------------------------------

describe('extractSubtitleTracks', () => {
  const base = 'https://example.com/course/page.html'
  const html = `
    <video controls>
      <track kind="subtitles" src="/subs/en.vtt" srclang="en" label="English" default>
      <track kind="captions" src="subs/zh-Hans.vtt?token=1&amp;x=2" srclang="zh-Hans" label="中文 &amp; 字幕">
      <TRACK KIND="CAPTIONS" SRC='//cdn.example.com/lecture.vtt' SRCLANG='fr' LABEL='Français'>
      <track src="../subs/no-kind.vtt" label="No kind">
      <track kind="descriptions" src="/subs/desc.vtt" label="Desc">
      <track kind="chapters" src="/subs/chapters.vtt">
      <track kind="metadata" src="/meta.vtt">
      <track kind="subtitles" src="javascript:alert(1)">
      <track kind="captions" src="data:text/vtt,WEBVTT">
      <track kind="subtitles" src="blob:https://example.com/1">
      <track kind="subtitles" src="/subs/en.vtt" label="Duplicate">
      <track kind="captions" src="">
    </video>
    <script>const t = '<track kind="subtitles" src="/bad.vtt">'</script>
    <!-- <track kind="captions" src="/comment.vtt"> -->
  `

  it('extracts subtitle/caption tracks, resolves relative URLs and cleans labels', () => {
    expect(extractSubtitleTracks(html, base)).toEqual([
      {
        url: 'https://example.com/subs/en.vtt',
        label: 'English',
        lang: 'en',
        kind: 'subtitles'
      },
      {
        url: 'https://example.com/course/subs/zh-Hans.vtt?token=1&x=2',
        label: '中文 & 字幕',
        lang: 'zh-Hans',
        kind: 'captions'
      },
      {
        url: 'https://cdn.example.com/lecture.vtt',
        label: 'Français',
        lang: 'fr',
        kind: 'captions'
      },
      {
        url: 'https://example.com/subs/no-kind.vtt',
        label: 'No kind',
        lang: '',
        kind: 'subtitles'
      }
    ])
  })

  it('uses the first valid base href and ignores unsafe or empty tracks', () => {
    const tracks = extractSubtitleTracks(
      '<base href="https://cdn.example.com/assets/"><track kind="subtitles" src="en.vtt" label="EN">',
      'https://example.com/page'
    )
    expect(tracks).toEqual([
      {
        url: 'https://cdn.example.com/assets/en.vtt',
        label: 'EN',
        lang: '',
        kind: 'subtitles'
      }
    ])

    expect(
      extractSubtitleTracks(
        '<track kind="subtitles" src="javascript:alert(1)"><track kind="captions" src="data:text/vtt,x"><track src="">',
        base
      )
    ).toEqual([])
  })

  it('rejects malformed arguments', () => {
    expect(() => extractSubtitleTracks(null as unknown as string, base)).toThrow(/html/)
    expect(() => extractSubtitleTracks('<track>', 'not-a-url')).toThrow(/baseUrl/)
  })
})

describe('extractVideoSources (optional helper)', () => {
  const base = 'https://example.com/course/page.html'
  const html = `
    <video src="/media/lesson.mp4"></video>
    <video>
      <source src="lesson.webm" type="video/webm">
      <source src="lesson.m3u8" type="application/vnd.apple.mpegurl">
      <source src="audio.mp3" type="audio/mpeg">
      <source src="/img/poster.png" type="image/png">
    </video>
    <source src="/media/extra.mov">
    <source src="/media/audio.mp3">
    <source src="javascript:alert(1)" type="video/mp4">
    <script>const s = '<video src="/bad.mp4">'</script>
  `

  it('keeps direct video/manifests and skips audio, images, unsafe URLs and script content', () => {
    expect(extractVideoSources(html, base)).toEqual([
      { url: 'https://example.com/media/lesson.mp4', type: '' },
      { url: 'https://example.com/course/lesson.webm', type: 'video/webm' },
      {
        url: 'https://example.com/course/lesson.m3u8',
        type: 'application/vnd.apple.mpegurl'
      },
      { url: 'https://example.com/media/extra.mov', type: '' }
    ])
  })
})
