/**
 * 把 MVU 变量（variables.stat_data）转成规划模型能读的「本轮状态」。
 *
 * 为什么要有这个文件：
 * 生图规划以前只拿到正文，画面上有谁、穿什么、在哪儿，全靠模型从正文里猜。
 * 而 MVU 卡每一轮结算后本来就有准确答案（在场 / 穿搭 / 外貌 / 地点 / 时刻），
 * 只是插件没去读。这里把那份变量压成一小段中文，塞进规划上下文。
 *
 * 三条原则：
 *   1. 只喂画得出来的字段。好感度、资产、魂魄、魔晶这些进不了画面，一律不喂。
 *   2. 在场=否 的人不喂（省上下文，也防止模型把他们画进去）。
 *   3. 认不出结构就退回全量截断，不报错 —— 别的卡变量长得不一样是常态。
 */

/** 在场判定：中文「是/否」和 true/false 都要认（不同卡写法不一样）。 */
const PRESENT_TRUE = new Set(['是', '在场', 'true', '1', 'yes', 'y', '有'])
const PRESENT_FALSE = new Set(['否', '不在场', 'false', '0', 'no', 'n', '无', ''])

export function isPresent(value) {
  if (value === true) return true
  if (value === false || value === null || value === undefined) return false
  const text = String(value).trim().toLowerCase()
  if (PRESENT_TRUE.has(text)) return true
  if (PRESENT_FALSE.has(text)) return false
  // 认不出来就当作在场：宁可多画一个人，也不要整段状态失效
  return true
}

/**
 * 穿搭字段，顺序固定（画面描述里按这个顺序读最顺）。
 * 「状态」不放在这里 —— 它要单独强调一次（衣饰整齐 / 衣衫微紊 / 襟带半解），
 * 放进这一行会重复。
 */
const OUTFIT_KEYS = ['上身', '下身', '内搭', '发型']

/** 这些值等于「没有」，喂给模型只会添乱。 */
const EMPTY_VALUES = new Set(['无', '—', '-', '空', '没有', 'none', 'n/a', 'null', 'undefined'])

/** 人物字段的中文标签（只收画得出来的）。 */
const FIELD_LABELS = [
  ['种族', '种族'],
  ['性别', '性别'],
  ['年龄', '年龄'],
  ['身高', '身高'],
  ['胸围', '胸围'],
]

const clip = (text, max) => {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!raw || EMPTY_VALUES.has(raw.toLowerCase())) return ''
  // 去掉结尾标点：外貌本身是完整句子，直接拼「；衣着」会变成「味。；衣着」
  const s = raw.replace(/[；;。，,、:：\s]+$/, '')
  if (!s) return ''
  return s.length > max ? s.slice(0, max) + '…' : s
}

/** 把「穿搭」对象压成一行：上身 / 下身 / 内搭 / 发型 / 状态。 */
function outfitLine(outfit) {
  if (!outfit) return ''
  if (typeof outfit === 'string') return clip(outfit, 160)
  if (typeof outfit !== 'object') return ''
  const parts = []
  for (const key of OUTFIT_KEYS) {
    const value = clip(outfit[key], 80)
    if (value) parts.push(value)
  }
  return parts.join(' / ')
}

/** 一个人的一段描述。外貌有的卡平铺在人物下，有的卡收在「外貌档案」里（示例卡这类剧本卡）。 */
function personLine(name, person) {
  if (!person || typeof person !== 'object') return ''
  const profile = person['外貌档案'] && typeof person['外貌档案'] === 'object' ? person['外貌档案'] : {}
  const read = (key, max = 40) => clip(person[key] ?? profile[key], max)
  const bits = []
  const hair = read('发色')
  if (hair) bits.push('发色 ' + hair)
  const look = read('外貌', 140)
  if (look) bits.push(look)
  const outfit = outfitLine(person['穿搭'])
  if (outfit) bits.push('衣着：' + outfit)
  // 衣着状态（衣饰整齐 / 衣衫微紊 / 襟带半解）单独再强调一次：
  // 它决定画面里衣服的完整度，是这张图最容易画错的地方。
  const wear = clip(person['穿搭']?.['状态'], 40)
  if (wear) bits.push('衣物状态：' + wear)
  for (const [key, label] of FIELD_LABELS) {
    const value = read(key)
    if (value) bits.push(label + ' ' + value)
  }
  if (!bits.length) return ''
  return '· ' + name + '：' + bits.join('；')
}

/**
 * 主入口。statData 是 variables.stat_data；没有变量时返回空字符串。
 * options.maxChars 控制总长度（默认 3000），超了先砍不在场的、再砍人物细节。
 */
export function buildCardState(statData, options = {}) {
  const maxChars = Number(options.maxChars) > 200 ? Number(options.maxChars) : 3000
  if (!statData || typeof statData !== 'object') return ''
  // 传进来的可能是整份 variables（变量在 .stat_data 下），也可能已经是 stat_data 本身。
  if (statData.stat_data && typeof statData.stat_data === 'object') statData = statData.stat_data

  const lines = []
  const npcs = statData['NPC']
  const hasNpcShape = npcs && typeof npcs === 'object' && !Array.isArray(npcs)

  if (hasNpcShape) {
    const place = statData['地点'] && typeof statData['地点'] === 'object' ? statData['地点'] : {}
    // 在场有几种写法：人物下直接有「在场」；或写在「当前状态.状态」（在场 / 已离场 / 未登场，
    // 示例卡这类剧本卡）；或只在「地点.本轮出场人物」里列名字。三种都认，认不出就交给正文。
    const roster = new Set()
    for (const key of ['本轮出场人物', '当前同行人物']) {
      const list = place[key]
      if (!Array.isArray(list)) continue
      for (const name of list) {
        const text = String(name ?? '').trim()
        if (text && !text.startsWith('$') && !EMPTY_VALUES.has(text)) roster.add(text)
      }
    }
    const present = []
    const absent = []
    const left = []
    for (const [name, person] of Object.entries(npcs)) {
      // $meta 是 MVU 自己的标记，不是人
      if (name.startsWith('$')) continue
      if (!person || typeof person !== 'object') continue
      if (Object.hasOwn(person, '在场')) {
        if (isPresent(person['在场'])) present.push([name, person])
        else absent.push(name)
        continue
      }
      const state = String(person['当前状态']?.['状态'] ?? '').trim()
      if (state === '在场') present.push([name, person])
      else if (state === '未登场') absent.push(name)
      else if (state === '已离场') left.push(name)
      else if (roster.has(name)) present.push([name, person])
    }
    if (present.length) {
      lines.push('在场人物（变量标为在场的；正文写到的人也算）：')
      for (const [name, person] of present) {
        const line = personLine(name, person)
        lines.push(line || ('· ' + name))
      }
    } else {
      lines.push('在场人物：变量里没有标出在场的人，按正文判断。')
    }
    if (roster.size) lines.push('本轮出场名单（地点变量，含中途离开的）：' + [...roster].join('、'))
    if (left.length) lines.push('本轮已离场（只有正文写到离开前才可能出现）：' + left.join('、'))
    if (absent.length) lines.push('未登场或不在场（正文没写到就不要画进画面）：' + absent.join('、'))

    // 主角：只说「视角人物」，不写名字 —— 提示词里禁止出现主角姓名。
    // 有的卡写「主角」，有的卡写「玩家」（示例卡这类剧本卡，且外貌在 基础资料 下，不喂给画面）。
    const hero = statData['主角'] && typeof statData['主角'] === 'object'
      ? statData['主角']
      : (statData['玩家'] && typeof statData['玩家'] === 'object' ? {} : null)
    if (hero) {
      const bits = []
      const outfit = outfitLine(hero['穿搭'])
      if (outfit) bits.push('衣着：' + outfit)
      const wear = clip(hero['穿搭']?.['状态'], 40)
      if (wear) bits.push('衣物状态：' + wear)
      const look = clip(hero['外貌'], 100)
      if (look) bits.push(look)
      lines.push('主角（第一人称视角人物，不要写他的名字）：' + (bits.join('；') || '按正文'))
    }

    // 有的卡把位置写在「位置」，有的卡写在「地点」（示例卡这类剧本卡，多了 世界/具体位置）。
    const where = (statData['位置'] && typeof statData['位置'] === 'object') ? statData['位置']
      : (statData['地点'] && typeof statData['地点'] === 'object' ? statData['地点'] : null)
    if (where && typeof where === 'object') {
      const scene = [where['世界'], where['区域'], where['地点'], where['场景'], where['具体位置']]
        .map(x => (typeof x === 'string' ? clip(x, 30) : '')).filter(Boolean)
      // 「世界」和「区域」可能同名（现实/克雷登），去重免得读成「现实 · 现实」
      const unique = scene.filter((item, index) => scene.indexOf(item) === index)
      if (unique.length) lines.push('场景：' + unique.join(' · '))
    }
    const when = statData['时间']
    if (when && typeof when === 'object') {
      const clock = [when['日期'], when['时刻'], when['天气']].map(x => clip(x, 24)).filter(Boolean)
      if (clock.length) lines.push('时间：' + clock.join('　'))
    }
  }

  // 认不出 /NPC/ 结构：退回全量 JSON 截断，让模型自己找。
  if (!lines.length) {
    const dumped = clip(JSON.stringify(statData), Math.min(maxChars, 2000))
    if (!dumped || dumped === '{}') return ''
    lines.push('本轮变量（结构不是标准的 /NPC/ 写法，自己从中挑画得出来的信息）：')
    lines.push(dumped)
  }

  let body = lines.join('\n')
  if (body.length > maxChars) body = body.slice(0, maxChars) + '\n…（后面还有内容，已截断）'

  return [
    '<本轮状态>',
    '（这是这一轮结算后的变量状态：衣着、外貌、位置、衣着状态以它为准；谁出场了以正文为准；和角色列表里的固定描述冲突时，用这里的。）',
    body,
    '</本轮状态>',
  ].join('\n')
}
