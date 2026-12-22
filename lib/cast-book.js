/**
 * 局级人物档案 —— 「这一局新冒出来的人长什么样」。
 *
 * ## 为什么要单独一层
 *
 * 全局人物库（`data/cast-profiles/library.json`）装的是**你这张卡长期要用的人**，
 * 用户手填、精修过，不能被任何自动推断污染。
 * 但实际玩的时候，一局里会冒出很多一次性 NPC（路人、反派、临时同伴），
 * 他们不在全局库里，以前只能在正文里临时编外貌 —— 于是**同一个人每次画都不一样**。
 *
 * 局档就是给这批人一个稳定的家：
 *
 *   - 新建时从正文提取一次外貌，之后固定不变（正文明确写「剪了短发」才更新）
 *   - 只写本局文件，**一个字都不碰全局库**（A 卡的路人绝不能跑到 B 卡去）
 *   - 全局库优先：同一个人两边都有时，听全局库的（用户手填的永远压过自动推断）
 *
 * ## 文件位置
 *
 *   data/cast-profiles/<局号>.json
 *
 * 跟全局库同一个目录，一套目录管两件事，而且**在插件文件夹外面** ——
 * 覆盖更新不会把它带走。
 *
 * ## 出错怎么办
 *
 * 这个模块里所有函数**都不抛错**：读不到就当没有、写不进就返回失败标记。
 * 局档只是「让形象更稳」的加分项，绝不能因为它让图片出不来。
 */
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 契约版本。只加字段不改含义。 */
export const CAST_BOOK_SCHEMA = 'dsh-cast-book/1'

/** 局档里只保留这几个外貌字段：规划模型能可靠给出的就这些，其余留空不瞎填。 */
export const LOCAL_TRAIT_KEYS = ['feature', 'face', 'faceBack', 'bodySFW', 'bodySFWBack', 'lowerSFW', 'lowerSFWBack']

/** 局号 → 安全文件名。和公共名单的规则保持一致（`[^a-zA-Z0-9._-]` 换成下划线）。 */
export function bookFileOf(dir, gameId) {
  const key = String(gameId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'unknown'
  return join(dir, key + '.json')
}

/** 空档案。读不到文件时返回它，调用方不用判空。 */
export function emptyBook(gameId = '') {
  return { schema: CAST_BOOK_SCHEMA, gameId: String(gameId || ''), updatedAt: '', characters: [] }
}

/**
 * 读一局的档案。文件不存在 / 坏 JSON / 结构不对 —— 一律返回空档案，不抛错。
 */
export async function readCastBook(dir, gameId) {
  const blank = emptyBook(gameId)
  if (!dir) return blank
  let raw
  try {
    raw = JSON.parse(await readFile(bookFileOf(dir, gameId), 'utf8'))
  } catch {
    return blank
  }
  if (!raw || typeof raw !== 'object') return blank
  const characters = Array.isArray(raw.characters) ? raw.characters.filter(item => item && item.name) : []
  return {
    schema: CAST_BOOK_SCHEMA,
    gameId: String(raw.gameId || gameId || ''),
    updatedAt: String(raw.updatedAt || ''),
    characters,
  }
}

/**
 * 写一局的档案。**先备份再写**，写坏了还有上一份。
 * 返回 `{ ok, error }`；不抛错。
 */
export async function writeCastBook(dir, gameId, book) {
  if (!dir) return { ok: false, error: '没有数据目录' }
  const file = bookFileOf(dir, gameId)
  try {
    await mkdir(dir, { recursive: true })
    // 留一份上一版：写坏了还能手工翻回来
    await copyFile(file, join(dir, 'book-backup-' + file.split(/[\\/]/).pop())).catch(() => {})
    const payload = {
      schema: CAST_BOOK_SCHEMA,
      gameId: String(gameId || ''),
      updatedAt: new Date().toISOString(),
      characters: Array.isArray(book?.characters) ? book.characters : [],
    }
    // 先写临时文件再改名：中途断电也不会留下半个 JSON
    const temp = file + '.tmp'
    await writeFile(temp, JSON.stringify(payload, null, 1), 'utf8')
    await rename(temp, file)
    return { ok: true, file, characters: payload.characters.length }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/** 局号 + 名字 → 稳定的 id（同一局同一个名字永远得到同一个 id）。 */
export function localIdOf(name) {
  const text = String(name || '').trim()
  let hash = 5381
  for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0
  return 'local-' + (hash >>> 0).toString(36)
}

/**
 * 造一条和全局库**结构完全一样**的条目。
 *
 * 为什么结构要一样：下游（`characterRoster`、`expandCallMacros`、人物库页面）
 * 全都按同一套字段读，另造一套格式等于让每个读者都改一遍。
 */
export function makeLocalCharacter({ name, traits = {}, turn = 0, card = '', note = '' } = {}) {
  const clean = String(name || '').trim()
  if (!clean) return null
  const picked = {}
  for (const key of LOCAL_TRAIT_KEYS) {
    const value = String(traits?.[key] ?? '').trim()
    if (value) picked[key] = value
  }
  // 一个字的外貌都没有 → 不建档。
  // 理由是「档案说这局长什么样」：只有名字、没有长相的条目下次出图一个字都用不上，
  // 却会在「本局档案」里挂一个人，看着像已经记住了、其实仍然按正文瞎画。
  if (!Object.keys(picked).length) return null
  return {
    id: localIdOf(clean),
    enabled: true,
    name: clean,
    // 只写自己的名字：本局新建的人还没有别名，别瞎猜
    match: clean,
    continuity: '',
    note: String(note || ('本局第 ' + (Number(turn) || 0) + ' 层首次出现，外貌按当时正文定')),
    inject: {},
    cards: card ? [String(card)] : [],
    outfitRefs: [],
    traits: picked,
    outfits: [],
    current: {},
    // 打个标记：界面靠它把「本局新建」和「长期角色」分开，合并时也知道谁优先
    scope: 'local',
    firstTurn: Number(turn) || 0,
    lastTurn: Number(turn) || 0,
  }
}

/** 一个人的所有写法（名字 + 别名），用来判断「两边是不是同一个人」。 */
function keysOf(character) {
  const match = character?.match
  const extras = Array.isArray(match)
    ? match
    : String(match ?? '').split(',').map(part => part.trim()).filter(Boolean)
  return [character?.name, ...extras].map(value => String(value ?? '').trim()).filter(Boolean)
}

/** 这是最后一道兜底，正常调用都会把 index.js 里的 sameName 传进来（保持一份实现）。 */
function defaultSameName(a, b) {
  const norm = value => String(value ?? '').replace(/[·・.\s_]/g, '').toLowerCase()
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return false
  if (x === y) return true
  return (x.length >= 2 && y.startsWith(x)) || (y.length >= 2 && x.startsWith(y))
}

// 导出兜底那份，只给测试用：测试用例 拿它跟 index.js 的 sameName
// 逐组比对，两边漂移了当场就能抓到（这份文件可以独立被调用，所以必须自带一份）。
export { defaultSameName as sameNameFallback }

/**
 * 全局库 + 局档 → 本次能用的角色表。
 *
 * 规则（顺序不能变）：
 *   1. 全局库原样在前（用户手填的永远优先）
 *   2. 局档里跟全局库任一人同名的**整个丢掉**，不合并字段 —— 两套描述混在一起会画成缝合怪
 *   3. 剩下的局档角色追加在后，`scope: 'local'`
 *
 * 返回**新对象**，不改传进来的两个参数。
 */
export function mergeCastBooks(defs, book, { sameName = defaultSameName } = {}) {
  const base = { ...(defs && typeof defs === 'object' ? defs : {}) }
  const globalChars = Array.isArray(defs?.characters) ? defs.characters : []
  const local = Array.isArray(book?.characters) ? book.characters : []
  const extra = []
  for (const character of local) {
    if (!character || character.enabled === false || !character.name) continue
    const clash = globalChars.some(existing => keysOf(existing).some(key => keysOf(character).some(other => sameName(key, other))))
    if (clash) continue
    extra.push(character)
  }
  return { ...base, characters: globalChars.concat(extra) }
}

/**
 * 名单上有、但人物库里找不到的人。
 *
 * 用 `sameName` 而不是严格相等：正文写「林小雨」，库里存的是「林小雨」，
 * 这两个是同一个人，不该被算成「缺资料」。
 */
export function missingPeople(defs, names, { sameName = defaultSameName } = {}) {
  const list = Array.isArray(names) ? names.map(name => String(name ?? '').trim()).filter(Boolean) : []
  if (!list.length) return []
  const known = []
  for (const character of Array.isArray(defs?.characters) ? defs.characters : []) {
    for (const key of keysOf(character)) known.push(key)
  }
  return list.filter(name => !known.some(key => sameName(key, name)))
}

/**
 * 把模型给的新面孔外貌写进局档。
 *
 * 已存在的人**只在正文明说永久变化时**才改（`permanent: true`），否则跳过。
 * 返回 `{ book, added, updated }`；`book` 是新对象，调用方负责落盘。
 */
export function applyNewFaces(book, faces, { turn = 0, card = '', sameName = defaultSameName } = {}) {
  const next = {
    schema: CAST_BOOK_SCHEMA,
    gameId: String(book?.gameId || ''),
    updatedAt: String(book?.updatedAt || ''),
    characters: Array.isArray(book?.characters) ? book.characters.slice() : [],
  }
  const added = []
  const updated = []
  for (const face of Array.isArray(faces) ? faces : []) {
    const name = String(face?.name || '').trim()
    if (!name) continue
    const traits = face?.traits && typeof face.traits === 'object' ? face.traits : {}
    const spot = next.characters.findIndex(item => keysOf(item).some(key => sameName(key, name)))
    if (spot < 0) {
      const created = makeLocalCharacter({ name, traits, turn, card })
      if (!created) continue
      next.characters.push(created)
      added.push(name)
      continue
    }
    // 已有的人：只在正文明确写了永久变化时才动
    if (!face.permanent) continue
    const target = { ...next.characters[spot] }
    target.traits = { ...(target.traits || {}) }
    let changed = false
    for (const key of LOCAL_TRAIT_KEYS) {
      const value = String(traits[key] ?? '').trim()
      if (!value || target.traits[key] === value) continue
      target.traits[key] = value
      changed = true
    }
    if (!changed) continue
    target.lastTurn = Number(turn) || target.lastTurn || 0
    target.note = String(target.note || '') + '｜第 ' + (Number(turn) || 0) + ' 层按正文改了外貌'
    next.characters[spot] = target
    updated.push(name)
  }
  return { book: next, added, updated }
}

/** 把局档角色整理成界面用的精简行（不带 traits 全文，页面自己按需取）。 */
export function bookSummary(book) {
  const characters = Array.isArray(book?.characters) ? book.characters : []
  return characters.map(item => ({
    id: String(item.id || ''),
    name: String(item.name || ''),
    firstTurn: Number(item.firstTurn) || 0,
    lastTurn: Number(item.lastTurn) || 0,
    hasFace: Boolean(item.traits && Object.keys(item.traits).length),
    note: String(item.note || ''),
  }))
}
