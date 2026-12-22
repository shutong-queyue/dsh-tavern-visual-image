/**
 * dsh-tavern-image —— DSH Tavern 多渠道场景生图插件（host 半边）。
 *
 * 它把三件事合成一个插件：
 *   1. 出图：按配置调用 ComfyUI 或其他生图渠道，将规划结果插入正文；
 *   2. 提示词：往系统提示词里注入"自动生图规则"，让模型知道该在哪、怎么写这些标记；
 *   3. 控制台：工作流库 / 人物库 / 生成记录 / 测试生成，一个网页搞定。
 *
 * 路由都挂在宿主自己的 web 服务上（同源，浏览器直接访问）：
 *   GET  /plugins/dsh-tavern-image/console           控制台页面
 *   GET  /plugins/dsh-tavern-image/state             控制台状态
 *   POST /plugins/dsh-tavern-image/config            保存设置
 *   POST /plugins/dsh-tavern-image/workflow          改一条工作流
 *   POST /plugins/dsh-tavern-image/reload            重扫 workflows/
 *   POST /plugins/dsh-tavern-image/definitions       保存人物库
 *   POST /plugins/dsh-tavern-image/generate          控制台里的"试一张"
 *   POST /plugins/dsh-tavern-image/jobs              建作业（浏览器渲染器用）
 *   GET  /plugins/dsh-tavern-image/jobs?id=&image=1  查作业 / 取图
 */
import { execFile } from 'node:child_process'
import { randomUUID, randomInt } from 'node:crypto'
import { chmod, copyFile, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createReadStream, existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildAutoImageGenPrompt } from './prompts.js'
import { installTavernBridge } from './tavern-bridge.js'
import { createPluginUpdater } from './updater.js'
import { CHANGELOG, REPO, SERIES } from './about.js'
import { IMAGE_PROVIDERS, generateImage, testImageChannel } from './image-providers.js'
import { normalizeChannels, publicChannels, activeChannel, channelConfigPatch } from './image-channels.js'
import { patchWorkflowGraph, workflowRevision, outputNodeCandidates } from './workflow-graph.js'
import { parseImagePlan, parsePlannerDecision, characterRoster, buildPlannerSystem, runPlanner, normalizePrompts, parseDesign, normalizeSlotName } from './planner.js'
import { buildCardState, isPresent } from './card-state.js'
import { normalizeEntryActivation, selectPlannerContext } from './planner-context.js'
import { createDownloadPackage, PLUGIN_DOWNLOADS } from './download-package.js'
import { createMediaActions } from './media-actions.js'
import { applyCharacterSnapshot, boundCharacterSnapshot, emptyCharacterSnapshot, mergeCharacterUpdates } from './character-history.js'
import { getPromptGuidance } from './prompt-presets.js'
import { BUILTIN_PROMPT_PRESETS, normalizePromptPresets, resolvePromptMode, composePresetText, promptPresetNegative, effectivePromptPreset, formatPromptForBackend, validPromptPresetId, promptBackendContext } from './prompt-presets.js'
import { transcodeImageOutputAsync, isBlankImage } from './image-output.js'
import { buildComfySimpleWorkflow, inspectComfySimple, normalizeComfySimpleConfig } from './comfy-simple.js'
import { createDiagnostics } from './diagnostics.js'
// 本局档案（局档）：读 / 写 / 合并全在这个模块里，index.js 只当调用方。
// 「只写局档、不碰全局人物库」这条规则由它负责，别在这里另写一套。
import { LOCAL_TRAIT_KEYS, applyNewFaces, bookFileOf, localIdOf, mergeCastBooks, missingPeople, readCastBook, writeCastBook } from './cast-book.js'

export const name = 'dsh-tavern-visual-image'
export const inject = ['webServer']

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** 「关于与更新」页的原料（3.0.9）：版本、更新日志、系列插件、仓库地址 */
async function aboutPayload() {
  let version = ''
  try { version = String(JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8')).version || '') } catch { version = '' }
  const series = []
  for (const item of SERIES) {
    let installed = false
    let installedVersion = ''
    try {
      const pkg = JSON.parse(await readFile(join(ROOT, '..', item.id, 'package.json'), 'utf8'))
      installed = true
      installedVersion = String(pkg.version || '')
    } catch { /* 没装 */ }
    series.push({ ...item, installed, version: installedVersion })
  }
  return { repo: REPO, releases: REPO + '/releases', version, changelog: CHANGELOG, series }
}
// Tavern 的数据根目录（data/）：读它的设置、人物卡库、公共名单都从这里出发。
// 算法见 tavernDataDir()（函数声明会提升，所以这里可以直接调）。
const TAVERN_DATA = tavernDataDir()

/** 人物卡库目录（resources/cards）。数据根已经探测好了，直接拼。 */
function resourcesCardsDir() {
  return join(TAVERN_DATA, 'resources', 'cards')
}

/**
 * 酒馆数据根（`<dsh>/profile-data/tavern/data`）。
 *
 * 插件可能装在两个地方，路径算法不同：
 *   - `<dsh>/plugins/<包名>`        → 往上两层是 `<dsh>`，再拼 profile-data/tavern/data
 *   - `<data>/plugins/<包名>`       → 往上两层**就是**数据根（酒馆用户插件的标准位置）
 * 所以两个都试，用第一个真的存在的。DSH_HOME 环境变量优先。
 */
export function tavernDataDir() {
  const dshHome = String(process.env.DSH_HOME ?? '').trim()
  const up2 = dirname(dirname(ROOT))
  const candidates = []
  if (dshHome) candidates.push(join(dshHome, 'profile-data', 'tavern', 'data'))
  // 自己就住在 <data>/plugins/ 里：上面这个 plugins 的父目录就是数据根。
  if (basename(dirname(ROOT)) === 'plugins' && basename(up2) === 'data') candidates.push(up2)
  candidates.push(join(up2, 'profile-data', 'tavern', 'data'))
  for (const dir of candidates) {
    try { if (existsSync(dir)) return dir } catch { /* 试下一个 */ }
  }
  return candidates[candidates.length - 1]
}

/* ---------------- 这一层「第几句有谁」：视觉小说算好的公共名单 ---------------- */
//
// 为什么不用变量里的「在场」：那是整轮最终态。用户的原话是「段落里面角色可能
// 多次出现和消失，而在场是最终的一个形态」——现场数据也印证了：一层 83 句能换来
// 21 种台上组合，整层露过面 7 个人，但任何一句最多 4 个。
// 按「在场」出图，等于把这一层所有出现过的人都塞进同一张画。
//
// 这份名单放在 `data/cast-turns/`（中立位置），视觉小说写、这里读。
// 读不到是常态（没装视觉小说 / 还没打开过这一层），那就返回 ''，
// 调用方照旧用变量那份 —— 不影响出图，只是没那么准。

export function stageFileOf(gameId) {
  const key = String(gameId || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120)
  return join(tavernDataDir(), 'cast-turns', (key || 'unknown') + '.json')
}

/** 就近取一层：结算刚落盘时层号可能差一，差超过一层就不硬借。 */
function pickStageTable(doc, turn) {
  const turns = doc && doc.turns && typeof doc.turns === 'object' ? doc.turns : null
  if (!turns) return null
  const want = Number(turn) || 0
  if (want && turns[String(want)]) return turns[String(want)]
  const keys = Object.keys(turns).map(Number).filter(n => n > 0).sort((a, b) => a - b)
  if (!keys.length) return null
  const target = want || keys[keys.length - 1]
  let best = null
  for (const key of keys) {
    if (!best || Math.abs(key - target) < Math.abs(best - target)) best = key
  }
  return best && Math.abs(best - target) <= 1 ? turns[String(best)] : null
}

function formatStageTable(table) {
  const lines = Array.isArray(table.lines) ? table.lines : []
  const runs = []
  for (let i = 0; i < lines.length; i += 1) {
    const who = (Array.isArray(lines[i]) ? lines[i] : []).join('、')
    const last = runs[runs.length - 1]
    if (last && last.who === who) last.to = i + 1
    else runs.push({ from: i + 1, to: i + 1, who })
  }
  const body = runs.slice(0, 60).map((run) => {
    const where = run.from === run.to ? `第 ${run.from} 句` : `第 ${run.from}-${run.to} 句`
    return where + '：' + (run.who || '（没人）')
  }).join('\n')
  const how = table.by === 'visual-novel/lines'
    ? '逐句说话人已标，准'
    : '只按正文里提到的名字推的，粗略'
  return [
    '<这一层的在台名单>',
    `（共 ${lines.length} 句，按句给；${how}）`,
    '画哪一句，就只能画那一句名单上的人：名单外的人不要进画面，',
    '也不要因为变量里写着「在场」就把人加回来。',
    body,
    runs.length > 60 ? `…（后面还有 ${runs.length - 60} 段）` : '',
    '整层一共露过面：' + ((table.people || []).join('、') || '（无）'),
    '</这一层的在台名单>',
  ].filter(Boolean).join('\n')
}

/**
 * 读出这一层的公共名单，转成给规划模型看的一段文字。
 * 任何一步不对都返回 ''：不报错、不阻塞出图。
 */
export async function stageBrief(gameId, turn) {
  const id = String(gameId || '').trim()
  if (!id) return ''
  let doc
  try {
    doc = JSON.parse(await readFile(stageFileOf(id), 'utf8'))
  } catch (error) {
    return ''
  }
  // 契约版本：只加字段不改含义，所以 1.x 都认；别的版本当没有，退回变量那份
  if (!String(doc?.schema ?? '').startsWith('dsh-cast-turns/1')) return ''
  const table = pickStageTable(doc, turn)
  if (!table || !Array.isArray(table.lines) || !table.lines.length) return ''
  return formatStageTable(table)
}

/**
 * 这一层名单的「说话人来源」和算法版本 —— 给界面看的，不参与选人。
 *
 * 返回 `'voice'` / `'self'` / `'host'` / `'guess'` / `'text'`，读不到返回空串。
 * 界面靠它判断这份名单能信到什么程度：`guess` = 正文和标注对不上、说话人是猜的。
 */
export async function stageAnnotationOf(gameId, turn) {
  const id = String(gameId || '').trim()
  if (!id) return ''
  let doc
  try {
    doc = JSON.parse(await readFile(stageFileOf(id), 'utf8'))
  } catch {
    return ''
  }
  if (!String(doc?.schema ?? '').startsWith('dsh-cast-turns/1')) return ''
  const table = pickStageTable(doc, turn)
  if (!table) return ''
  const direct = String(table.annotation || '').trim()
  if (direct) return direct
  // 老名单没有这个字段。**不按 `by` 猜**：`by: visual-novel/lines` 既可能是配音标注
  // 算的，也可能是猜的算的（11-19 第 31 层就是这样，同一份 `by` 两种含义）。
  // 界面上诚实说「没记录」，比给一个看起来很可信的假值好。
  return 'unknown'
}

/**
 * 「这一层有谁」的名字集合 —— 筛人物库用。
 *
 * 和 stageBrief 读同一份文件，但目的不同：stageBrief 是写给规划模型看的一段话，
 * 这个是给 scopeByCast 用的数据。取 lines 的并集再并上 people：
 *   · lines 里有主角（主角不计进 people），人物的条目也可能存在，别漏；
 *   · people 里有整层露过面但没说过话的人。
 *
 * 读不到就返回 null（由调用方退回按卡筛），绝不抛错、绝不阻塞出图。
 */
export async function stagePeopleOf(gameId, turn) {
  const id = String(gameId || '').trim()
  if (!id) return null
  let doc
  try {
    doc = JSON.parse(await readFile(stageFileOf(id), 'utf8'))
  } catch {
    return null
  }
  if (!String(doc?.schema ?? '').startsWith('dsh-cast-turns/1')) return null
  const table = pickStageTable(doc, turn)
  if (!table) return null
  const names = new Set()
  const add = (value) => {
    const name = String(value ?? '').trim()
    if (name) names.add(name)
  }
  // `present` 是含主角的那一份（stage-2 起有）。老名单没有这个字段，
  // 就退回下面的 lines ∪ people —— 老存档照样能读，不用重算。
  // 为什么必须先读它：`people` 的语义是「不含主角」，独角戏那一层它是空的，
  // 只看 people 会把「主角一个人在说话」误判成「这一层没人」。
  for (const who of Array.isArray(table.present) ? table.present : []) add(who)
  for (const list of Array.isArray(table.lines) ? table.lines : []) {
    for (const who of Array.isArray(list) ? list : []) add(who)
  }
  for (const who of Array.isArray(table.people) ? table.people : []) add(who)
  return names.size ? names : null
}

/**
 * 这一层的**主角**是谁（名单 stage-2 起的 `player` 字段）。
 *
 * 为什么要单独读出来：主角跟「待建档的人」得分开看。
 *   · 名单里 `present` 是**含主角**的，所以主角必然出现在名单上；
 *   · 但正文是第一人称写的，主角就是「你」，**几乎没有长相描写**；
 *   · 规划模型被要求「看不出来的字段不要编」，于是主角永远写不进 `<new_faces>`；
 *   · 结果界面上一直挂着「待建档：主角」，看着像漏了一个人（11-20 用户就是被这个弄迷糊的）。
 * 主角的外貌该由人物卡 / 你自己补，不该让模型从正文里瞎编。
 *
 * 老名单没有这个字段 → 返回 ''，调用方按「不知道谁是主角」处理。
 */
export async function stagePlayerOf(gameId, turn) {
  const id = String(gameId || '').trim()
  if (!id) return ''
  let doc
  try {
    doc = JSON.parse(await readFile(stageFileOf(id), 'utf8'))
  } catch {
    return ''
  }
  if (!String(doc?.schema ?? '').startsWith('dsh-cast-turns/1')) return ''
  const table = pickStageTable(doc, turn)
  if (!table) return ''
  return String(table.player ?? '').trim()
}

/**
 * 人物卡列表。优先走官方接口 tavern.listCards()（不碰数据目录），
 * 拿不到时退回扫 resources/cards 目录。
 */
async function listCardEntries(tavern) {
  if (tavern && typeof tavern.listCards === 'function') {
    try {
      const items = await tavern.listCards()
      if (Array.isArray(items)) {
        return items
          .filter(item => item && !item.error)
          .map(item => ({
            path: String(item.id ?? ''),
            name: String(item.name || item.fileName || item.id || ''),
            file: String(item.fileName ?? ''),
          }))
          .filter(item => item.path || item.name)
          .sort((a, b) => a.name.localeCompare(b.name, 'zh'))
      }
    } catch { /* 退回扫目录 */ }
  }
  const names = await readdir(resourcesCardsDir()).catch(() => [])
  return names
    .filter(name => /\.json$/i.test(name))
    .map(name => ({ path: 'cards/' + name, name: name.replace(/\.json$/i, ''), file: name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'))
}

/** sessions.json：sessionId → chatId 的映射，就在数据目录根下。 */
function tavernSessionsFile() {
  return join(dirname(dirname(resourcesCardsDir())), 'sessions.json')
}

/**
 * 列出所有可以生图的对话（局）。
 *
 * 关键：插件接口里的 gameId 是 **session-...**（会话 id），不是 chat-...（对话目录名）。
 * 之前拿 chats/ 目录名当 gameId 传，宿主 resolveGame 一律判「不是游玩对话」，
 * 于是卡名和轮次全空、变量也读不到。
 *
 * 所以这里读 sessions.json 拿真正的 sessionId，再用官方接口补卡名和轮次。
 * 人物卡工作台那种对话（mode=card）不是游玩局，接口会拒，单独挑出来不放进列表。
 *
 * 为什么需要这个：变量是**按局**存的，不是按卡存的。同一张卡开两个对话
 * 就是两份互不相干的变量。设置页里没有「当前是哪一局」这个上下文，
 * 所以必须让用户自己选，不能猜。
 */
async function listChatEntries(tavern) {
  let map = {}
  try {
    const parsed = JSON.parse(await readFile(tavernSessionsFile(), 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed
  } catch { map = {} }

  const chats = []
  const skipped = []
  for (const [gameId, chatId] of Object.entries(map)) {
    if (!/^session-/.test(gameId)) continue
    const row = { gameId, chatId: String(chatId ?? ''), cardName: '', turn: null, settled: null }
    try {
      if (tavern && typeof tavern.getCard === 'function') {
        const card = await tavern.getCard({ gameId })
        if (card && card.name) row.cardName = String(card.name)
        else { skipped.push({ gameId, chatId: row.chatId, error: '这张卡读不到（可能已删除）' }); continue }
      }
    } catch (error) {
      // 人物卡工作台那种对话不是游玩局，不该出现在生图列表里
      skipped.push({ gameId, chatId: row.chatId, error: String(error?.message ?? error) })
      continue
    }
    try {
      if (tavern && typeof tavern.getTurnState === 'function') {
        const state = await tavern.getTurnState({ gameId })
        if (state) {
          row.turn = Number.isSafeInteger(state.turn) ? state.turn : null
          row.settled = state.settled === true
        }
      }
    } catch { /* 没有状态就不显示轮次，不影响选择 */ }
    chats.push(row)
  }
  // 轮次大的排前面；没轮次的排最后
  chats.sort((a, b) => (b.turn ?? -1) - (a.turn ?? -1))
  return { chats, skipped }
}

const BASE = '/plugins/dsh-tavern-visual-image'

/* ---------------- 用户数据目录（1.0.0 起全部搬出插件文件夹） ---------------- */
//
// 为什么：插件的装法是「把文件夹放进 data/plugins/」，更新是「用新文件夹覆盖旧的」。
// 用户的设置、世界书、工作流、出图记录原来全住在插件文件夹里，覆盖一次就全没了 ——
// 这不是用户操作的问题，是「代码和数据住同一间屋」的设计问题。
//
// 2.12.0 先把人物库搬了出去，1.0.0 把剩下的全部搬走。分工定死：
//   <插件文件夹>            只有代码（lib/、client.js、console.html、出厂世界书种子…）
//   <数据根>/tavern-image/  只有用户数据（设置、世界书、工作流、记录、缓存、备份）
//
// 老位置（插件文件夹）原样保留不动：搬家只复制、绝不删。
// 一是回退旧版还能读，二是万一搬家失败，读取还有兜底（readUserJson / preferDir）。
export const DATA_DIR = join(TAVERN_DATA, 'tavern-image')
/** 诊断 trace 目录。diagnostics.js 会在它下面按 trace 建子目录，别往里塞散文件。 */
export const DIAG_DIR = join(DATA_DIR, 'diagnostics')
/** 散装日志（bridge-diag / client-diag / last-turn-text）单独一个目录。 */
const LOGS_DIR = join(DATA_DIR, 'logs')

const CONFIG_PATH = join(DATA_DIR, 'config.json')
const CONFIG_LEGACY_PATH = join(ROOT, 'config.json')
const JOBS_PATH = join(DATA_DIR, 'jobs-store.json')
const JOBS_LEGACY_PATH = join(ROOT, 'jobs-store.json')
const PLANS_PATH = join(DATA_DIR, 'plans-store.json')
const PLANS_LEGACY_PATH = join(ROOT, 'plans-store.json')
const WORLD_BOOK_PATH = join(DATA_DIR, 'worldbook.json')
const WORLD_BOOK_LEGACY_PATH = join(ROOT, 'worldbook.json')
/** 出厂世界书种子：这是代码，留在插件里，只在第一次没有世界书时用一次。 */
const WORLD_BOOK_SEED_PATH = join(ROOT, '世界书-通用生图规则.json')
const WORLD_BOOK_LIB_DIR = join(DATA_DIR, 'worldbooks')
const WORLD_BOOK_LIB_LEGACY_DIR = join(ROOT, 'worldbooks')
const BACKUP_DIR = join(DATA_DIR, 'backups')
const WORKFLOW_DIR = join(DATA_DIR, 'workflows')
const WORKFLOW_LEGACY_DIR = join(ROOT, 'workflows')
const CONSOLE_PATH = join(ROOT, 'console.html')

/** 读用户数据文件：新位置优先，老位置兜底（搬家没成功时也不会把设置读成空）。 */
async function readUserJson(current, legacy, fallback = null) {
  const now = await readJson(current, null)
  if (now !== null && now !== undefined) return now
  if (!legacy) return fallback
  const old = await readJson(legacy, null)
  return (old !== null && old !== undefined) ? old : fallback
}

/**
 * 工作流条目里的 file 永远是相对路径（`workflows/xxx.json`），只用来给界面判断。
 * 真正读写时把文件名剥出来：新位置有就用新的，没有就看老位置（搬家失败时的兜底）；
 * 两边都没有就返回新位置 —— 导入新工作流正是往那儿写。
 */
export function resolveWorkflowPath(file) {
  const name = String(file ?? '').replace(/^.*[\\/]/, '')
  const next = join(WORKFLOW_DIR, name)
  try { if (existsSync(next)) return next } catch { /* 看老位置 */ }
  const legacy = join(WORKFLOW_LEGACY_DIR, name)
  try { if (existsSync(legacy)) return legacy } catch { /* 用新位置 */ }
  return next
}

/* ---------------- 一次性搬家：插件文件夹 → 数据目录 ---------------- */
//
// 幂等：目标已存在就跳过，绝不覆盖 —— 用户后来改过的内容不能被老文件顶掉。
// 只复制不删除。唯一的例外是 cache：它是可重建的中间图、130MB 量级，
// 用改名而不是复制（同盘瞬间完成，不占双份空间）；改名失败（跨盘 / 被占用）就退回复制。
const USER_DATA_ITEMS = [
  ['config.json', 'file'],
  ['worldbook.json', 'file'],
  ['jobs-store.json', 'file'],
  ['plans-store.json', 'file'],
  ['worldbooks', 'dir'],
  ['workflows', 'dir'],
  ['backups', 'dir'],
  ['cache', 'rename'],
  ['diagnostics.json', 'file'],
  ['diagnostics', 'dir'],
  ['bridge-diag.jsonl', 'log'],
  ['client-diag.jsonl', 'log'],
  ['last-turn-text.txt', 'log'],
]

let userDataMigration = null

/**
 * 搬家本体（可以被测试直接调用，传临时目录）。
 *
 * 幂等：目标文件已存在就跳过，绝不覆盖 —— 用户后来改过的内容不能被老文件顶掉。
 * 只复制不删除；cache 例外（rename，失败退回复制）。
 * 返回 { status, moved, skipped, failed }：
 *   'migrated' 这次搬了东西 / 'present' 早就搬完 / 'partial' 搬了一部分 / 'failed' 目录都建不出来
 */
export async function migrateUserData({ root = ROOT, dataDir = DATA_DIR, logsDir = LOGS_DIR, items = USER_DATA_ITEMS } = {}) {
  const moved = [], skipped = [], failed = []
  try {
    // 子目录先建好，后面写数据一律写新位置，不会因为目录不存在退回老位置。
    await mkdir(dataDir, { recursive: true })
    await mkdir(logsDir, { recursive: true })
    await mkdir(join(dataDir, 'workflows'), { recursive: true })
    await mkdir(join(dataDir, 'worldbooks'), { recursive: true })
    await mkdir(join(dataDir, 'backups'), { recursive: true })
  } catch (error) {
    return { status: 'failed', error: String(error?.message ?? error), moved, skipped, failed }
  }
  for (const [name, kind] of items) {
    const source = join(root, name)
    const target = kind === 'log' ? join(logsDir, name) : join(dataDir, name)
    try {
      if (!existsSync(source)) continue
      if (kind === 'file') {
        // 目标已存在就跳过：用户后来改过的内容不能被旧副本顶掉。
        if (existsSync(target)) { skipped.push(name); continue }
        await copyFile(source, target)
      } else if (kind === 'rename') {
        if (existsSync(target)) { skipped.push(name); continue }
        try { await rename(source, target) }
        catch { await cp(source, target, { recursive: true, force: false, errorOnExist: false }) }
      } else if (kind === 'log') {
        if (existsSync(target)) { skipped.push(name); continue }
        await cp(source, target, { force: false, errorOnExist: false })
      } else {
        // 目录：**不能**先判「目标存在就跳过」，也不能直接 cp(source, target)。
        // 上面已经把 workflows / worldbooks / backups 建好了，而 Node 的 cp 遇到已存在的
        // 目标目录、又带着 force:false + errorOnExist:false 时会**整块跳过**（不报错、也不复制）。
        // 之前两条叠在一起，结果是「搬家报告说搬了，里面一个文件都没有」。
        // 现在逐个条目搬，目标里已有的跳过 —— 用户改过的不被老副本顶掉。
        await mkdir(target, { recursive: true })
        let copied = 0
        for (const entry of await readdir(source, { withFileTypes: true })) {
          const from = join(source, entry.name)
          const to = join(target, entry.name)
          if (existsSync(to)) continue
          await cp(from, to, { recursive: true, force: false, errorOnExist: false })
          copied += 1
        }
        if (!copied) { skipped.push(name); continue }
      }
      moved.push(name)
    } catch (error) {
      failed.push(name + '：' + String(error?.message ?? error))
    }
  }
  const status = failed.length ? (moved.length ? 'partial' : 'failed') : (moved.length ? 'migrated' : 'present')
  // 只在本进程第一次搬东西时留一张说明。插件文件夹里从此还有旧副本，得让用户知道
  // 「在这儿改没用」，否则他手改了老 config.json 却发现不生效，会更难解释。
  if (moved.length) {
    const note = join(root, '数据已搬走-请看这里.txt')
    try {
      if (!existsSync(note)) {
        await writeFile(note, [
          '这个文件夹里只剩下插件的代码了。',
          '',
          '从 1.0.0 起，你的设置、世界书、工作流、出图记录、缓存和备份都搬到了：',
          dataDir,
          '',
          '这个文件夹里的 config.json / worldbook.json / jobs-store.json 等是搬家前的旧副本，',
          '留着你以后回退旧版时用。插件已经不再读它们了 —— 在这里改不会有任何效果。',
          '',
          '要改设置：打开 DSH → 设置 → 视觉生图。',
          '要改世界书 / 工作流 / 人物库：左侧栏底部的视觉生图控制台。',
          '',
          '全文完，这个说明文件可以删。',
        ].join('\r\n'), 'utf8')
      }
    } catch { /* 写不进去只是少个提示，不影响任何功能 */ }
  }
  return { status, moved, skipped, failed }
}

/** 启动时跑一次（一个进程只跑一次，结果缓存）。 */
export function ensureUserData() {
  if (!userDataMigration) userDataMigration = migrateUserData()
  return userDataMigration
}

/** 日志目录按需建一次，之后不再 stat。 */
let logsDirReady = null
function ensureLogsDir() {
  if (!logsDirReady) logsDirReady = mkdir(LOGS_DIR, { recursive: true }).catch(() => {})
  return logsDirReady
}

/**
 * 「你的数据存在哪、齐不齐」—— 控制台「插件更新」页直接显示。
 *
 * 为什么要有这个：搬家结果原来只写进 logger.info，那是宿主开发者控制台才看得到的东西，
 * 桌面端连日志文件都没落盘（`.dsh/logs` 里只有崩溃记录）。用户在界面上根本没法确认
 * 自己填的东西还在不在。这里把目录和每一项的状态算出来，界面直接摆着看，不依赖日志。
 */
export async function dataStorageInfo({ dataDir = DATA_DIR } = {}) {
  const sizeOf = async path => {
    try { const info = await stat(path); return info.isFile() ? info.size : 0 } catch { return 0 }
  }
  const countIn = async (dir, ext) => {
    try { return (await readdir(dir)).filter(name => !ext || name.toLowerCase().endsWith(ext)).length } catch { return 0 }
  }
  const kb = bytes => bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB'
  const items = []
  // 单文件类：有大小就算就位
  for (const [label, name, unit] of [
    ['连接与开关', 'config.json', ''],
    ['当前生图规则', 'worldbook.json', ''],
    ['出图记录', 'jobs-store.json', '条'],
    ['规划记录', 'plans-store.json', '条'],
  ]) {
    const path = join(dataDir, name)
    const size = await sizeOf(path)
    items.push({ label, ok: size > 0, detail: size > 0 ? kb(size) + (unit === '条' ? ' · ' + (await countRecords(path)) + ' ' + unit : '') : '还没有' })
  }
  // 目录类：数条目
  for (const [label, name, ext, unit] of [
    ['世界书库', 'worldbooks', '.json', '本'],
    ['工作流', 'workflows', '.json', '套'],
    ['图片缓存', 'cache', '', '张'],
    ['自动备份', 'backups', '', '份'],
  ]) {
    const count = await countIn(join(dataDir, name), ext)
    items.push({ label, ok: count > 0, detail: count > 0 ? count + ' ' + unit : '还没有' })
  }
  return { ok: true, dir: dataDir, exists: existsSync(dataDir), items }
}

/** 数 JSON 文件里的条目数（出图记录 / 规划记录用）。读不懂就返回 0，不能因此报错。 */
async function countRecords(path) {
  try {
    const data = JSON.parse(await readFile(path, 'utf8'))
    return Array.isArray(data) ? data.length : Object.keys(data ?? {}).length
  } catch { return 0 }
}

/** 官方桥自检日志：每轮结算 / 挂图走到哪一步，写一行 JSONL，面板里直接看 */
async function appendBridgeDiag(stage, data) {
  try {
    const line = JSON.stringify({ at: Date.now(), stage, data: data ?? null }) + '\n'
    await ensureLogsDir()
    await writeFile(join(LOGS_DIR, 'bridge-diag.jsonl'), line, { flag: 'a' })
  } catch { /* 记不下来就算了，不能影响生图 */ }
}

async function readBridgeDiag(limit = 12) {
  try {
    await ensureLogsDir()
    const text = await readFile(join(LOGS_DIR, 'bridge-diag.jsonl'), 'utf8')
    return text.trim().split('\n').filter(Boolean).slice(-limit)
      .map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}
/** 旧别名路径（给改名前的旧页面留的兼容口）；不跟酒馆自带生图的 /plugins/dsh-tavern-comfy 抢。 */
const LEGACY_BASE = '/plugins/dsh-tavern-visual-image-legacy'

/* ---------------- 人物库：放在数据目录，不跟插件代码走 ---------------- */
//
// 为什么不在插件文件夹里（2.12.0 改）：
//   装插件 = 把文件夹放进去，更新 = 用新文件夹覆盖旧的。人物库原来住在
//   `<插件>/definitions.json`，一覆盖人设就没了 —— README 里只能写一句
//   「覆盖时别动这个文件」，靠人记，早晚出事。
//   现在放到 `<数据根>/cast-profiles/library.json`：
//     · 更新插件永远不碰它；
//     · 只装生图这一个插件也能用（数据目录是酒馆的，不属于任何插件）；
//     · 以后「这一局的新面孔」也放同一个目录（<局号>.json），一套目录管两件事。
//   老位置的 definitions.json 还会被读一次并自动搬过来（见 ensureDefsFile），
//   搬完老文件**保留不动**，万一回退到旧版还能用。
export const DEFS_DIR = join(TAVERN_DATA, 'cast-profiles')
export const DEFS_PATH = join(DEFS_DIR, 'library.json')
export const DEFS_LEGACY_PATH = join(ROOT, 'definitions.json')
/** 人物库的备份也跟着数据走（`backups/` 在插件里，更新一样会没）。 */
export const DEFS_BACKUP_DIR = join(DEFS_DIR, 'backups')
const AUTO_SECTION = 'dsh-tavern-image:auto-image'
const AUTO_SECTION_ORDER = 10150
let configWriteQueue = Promise.resolve()

/**
 * 「规划模型可以返回哪些字段」的出厂状态。
 *
 * 这里是**开关**，不是白名单：`regex` 和 `prompts` 故意不在表里，因为它们
 * 是「图挂在哪、画什么」，少了任何一个都等于不出图 —— 不能让人关掉。
 *
 * 值只有 true / false 两种。读取时一律 `{ ...PLAN_FIELD_DEFAULTS, ...config.planFields }`，
 * 所以以后新增字段，老配置文件不用迁移也能拿到默认值。
 */
const PLAN_FIELD_DEFAULTS = Object.freeze({
  size: true,      // 画幅：真的改工作流的宽高节点
  shot: true,      // 第几镜：连拍用，同一句拆成多张
  seed: true,      // 种子：同组连号，减少漂脸
  title: true,     // 标题：只做舞台字幕，不进画面
  negative: false, // 负面词：默认让插件统一管，不让模型插手
  mood: false,     // 情绪：本来没有这一项，先关着
})
const PLAN_FIELD_KEYS = Object.keys(PLAN_FIELD_DEFAULTS)

/**
 * 把「半份配置」补成完整的一份。
 *
 * 两个入口（读配置文件、保存时打补丁）都走这里，规则只有一条：
 * **认识的键且是 true/false 才收，其余一律用出厂值**。
 * 所以手改配置打错字、前端传了不存在的键、老配置根本没有这个字段，
 * 结果都一样 —— 拿到一份完整的、可以放心用的表。
 */
export function normalizePlanFields(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const merged = { ...PLAN_FIELD_DEFAULTS }
  for (const key of PLAN_FIELD_KEYS) if (typeof source[key] === 'boolean') merged[key] = source[key]
  return merged
}

const DEFAULTS = {
  imageBackend: 'comfyui',
  imageChannels: [],
  activeImageChannel: '',
  imageConcurrency: 2,
  comfyUrl: 'http://127.0.0.1:8188',
  comfyMode: 'workflow',
  comfySimple: normalizeComfySimpleConfig(),
  // 服务鉴权：none / bearer / basic
  comfyAuthMode: 'none',
  comfyAuthToken: '',
  comfyAuthUser: '',
  comfyAuthPass: '',
  defaultWorkflow: '',
  lockWorkflow: false,
  autoImageGen: false,
  imageGenCount: 2,
  smartImageSelection: true,
  characterAutoUpdate: true,
  // 画师串 / 风格：浏览器半边不传 artist 时用它（对应原来插件的「自定义画师串」）
  styleArtists: '',
  // 画风预设（参考 st-chatu8 的「提示词预设」）：
  //   每套 { id, name, artist, negative, position, enabled }
  //   artist  = 画师串 / 风格词（拼进正面）
  //   negative = 这套自带的负面固定词（会并进负面）
  stylePresets: [],
  // 当前用的预设 id（'' = 用下面的默认值）
  activePreset: '',
  // 默认负面固定词（没选预设时用）
  styleNegative: '',
  promptPresets: [],
  activePromptPreset: '',
  promptMode: 'auto',
  jpegOutput: false,
  jpegQuality: 88,
  jpegBackground: '#ffffff',
  // 默认画幅：竖图 / 横图 / 方图（规划模型给出 WxH 时优先用它的）
  imageSize: '竖图',
  // 正文插图的统一显示宽度（px）。0 = 默认，沿用正文原来的显示大小。
  // 注意它和上面的 imageSize 是两回事：imageSize 决定生成分辨率，这个只决定
  // 正文里的显示宽度 —— 不重采样原图、不改生成分辨率，也不影响点开后的全屏看图。
  imageDisplayWidth: 0,
  // ---- 生图规划（agent 生图）：另起一次模型调用，决定配几张、插在哪、提示词怎么写 ----
  plannerEnabled: true,
  plannerProvider: '',
  plannerModel: '',
  // 看图（参考图 / 照片识别）用的模型：必须是支持视觉的模型
  visionProvider: '',
  // 推理等级（模型的 reasoning effort）
  plannerEffort: '',
  visionEffort: '',
  visionModel: '',
  plannerCount: 3,
  // 规划模型可以返回哪些字段。这里只存「和默认不一样」的那几项也安全 ——
  // 读的时候会跟 PLAN_FIELD_DEFAULTS 合并。
  planFields: { ...PLAN_FIELD_DEFAULTS },
  // 自定义槽位名：`[{ name: 'cw1', hint: '画面最左边的人', enabled: true }]`。
  // 名字由用户起，模型照这个名字返回值，插件再按工作流那张表写进节点。
  customSlots: [],
  plannerTemperature: 1,
  plannerExtra: '',
  // 世界书里哪几条进规划提示词；空数组 = 用默认的任务规则区
  plannerEntries: [],
  artistPosition: 'prefix',
  weightMode: 'convert',
  negativeMode: 'plugin',
  overrideSteps: false,
  injectWeight: 1.1,
  // 人物可见块怎么带：'auto' 按画面是否 NSFW 决定 / 'sfw' 永远只带常规块 / 'all' 全带
  traitMode: 'auto',
  queryThrottleMs: 400,
  cacheDir: 'cache',
  maxImageBytes: 32 * 1024 * 1024,
  workflows: [],
  sizes: { 竖图: { width: 832, height: 1216 }, 横图: { width: 1216, height: 832 }, 方图: { width: 1024, height: 1024 } },
  // 设置页可以改的这几项也要列在这里：saveConfig 只写 DEFAULTS 里有的键，漏掉的保存后重启就丢。
  promptManualPositive: '',
  promptManualNegative: '',
  artistSets: [],
  activeArtistSet: '',
}

// 正文插图显示宽度的取值范围（px）。写入、读盘、/state 都过这个函数，
// 保证配置里不会留下 NaN、负数或者能把正文撑爆的巨大宽度。
const IMAGE_DISPLAY_WIDTH = { min: 160, max: 2000 }

/**
 * 归一化「正文图片显示宽度」：空值 / 非数字 / <= 0 一律当 0（= 用正文默认显示效果），
 * 其余夹进 [160, 1200] 并取整。0 这个哨兵值表示"没设置过"，等于保持原来的显示。
 */
function normalizeImageDisplayWidth(value) {
  if (value === null || value === undefined || value === '') return 0
  const width = Number(value)
  if (!Number.isFinite(width) || width <= 0) return 0
  return Math.min(IMAGE_DISPLAY_WIDTH.max, Math.max(IMAGE_DISPLAY_WIDTH.min, Math.round(width)))
}

/** 人物库三类定义。continuity 默认不注入（它随剧情变）。 */
const DEFINITION_KINDS = {
  characters: { label: '人物', fields: ['name', 'match', 'appearance', 'outfit', 'continuity'] },
  settings: { label: '场景', fields: ['name', 'match', 'layout', 'materials', 'lighting', 'continuity'] },
  props: { label: '物件', fields: ['name', 'match', 'appearance', 'continuity'] },
}
const DEFAULT_OFF_FIELDS = new Set(['continuity'])

/**
 * 人物的"可见块"划分（借用 st-chatu8 的思路）：按看得见什么、什么视角、穿不穿，
 * 分别写。镜头切到哪一块就带哪一块，避免把全身细节全塞进一张近景。
 */
const CHARACTER_TRAITS = [
  ['feature', '角色特征'],
  ['face', '五官外貌'],
  ['faceBack', '五官外貌背面'],
  ['bodySFW', '上半身SFW'],
  ['bodySFWBack', '上半身SFW背面'],
  ['lowerSFW', '下半身SFW'],
  ['lowerSFWBack', '下半身SFW背面'],
  ['bodyNSFW', '上半身NSFW'],
  ['bodyNSFWBack', '上半身NSFW背面'],
  ['lowerNSFW', '下半身NSFW'],
  ['lowerNSFWBack', '下半身NSFW背面'],
  ['negative', '负面'],
]
/** 旧版字段名 → 新版，读老数据时用。 */
const LEGACY_TRAITS = { fullSFW: 'lowerSFW', fullNSFW: 'lowerNSFW', faceBack: 'faceBack' }
/** 出图时按 POV / 景别 / 穿不穿挑块（正面背面互斥）。 */
const BACK_VIEW = /\b(from behind|from back|back view|seen from behind|from the back|backside|doggystyle|reversed)\b/i
const FULL_FRAME = /\b(full body|cowboy shot|wide shot|feet|foot|legs|thighs|lower body|hips|ass|butt|pussy|kneel|sitting|lying|on back|on stomach)\b/i
/** 提示词里出现这些词，就认为这张是露的，带上 NSFW 块。 */
const NSFW_HINT = /\b(nsfw|nude|naked|topless|nipples?|pussy|cum|sex|penetration|penis|lingerie|underwear|bra|panties|undressed)\b/i
/**
 * 画面里有人没穿或只穿内衣（洗澡、裸体、内衣、亲密场景）。这种画面里插件不再自动补「当前穿着」或常穿，
 * 只认宏里明确写的衣服；否则会被补上一身日常衣服，和画面里写的内衣、裸体打架（洗澡时穿着外衣）。
 * 只对规划原文（去掉宏）判断：人物外貌里常见的 medium breasts 之类不能把每张图都当成裸露画面。
 */
// 画面写着赤脚：服装里的鞋袜不再加进去（服装库的整套衣服常带鞋，会和 barefoot 打架，模型照样画鞋）。
const BAREFOOT = /\b(barefoot|bare[- ]?feet|bare[- ]?foot|no shoes|shoeless|without shoes|shoes off|toes in (?:the )?(?:sand|water|grass|sea)|feet in (?:the )?(?:water|sand|sea)|(?:holding|carrying) (?:her |his |their )?(?:shoes|sneakers|sandals))\b/i
// 鞋本身拿在手里时，负面里不能写 shoes。
const SHOES_IN_HAND = /\b(?:holding|carrying) (?:her |his |their )?(?:shoes|sneakers|sandals)\b/i
const FOOTWEAR = /\b(shoes?|sneakers?|boots?|heels|high[- ]heels|sandals?|slippers?|loafers?|flats|pumps|socks?|clogs|geta|footwear|mary janes)\b/i
/** 去掉一段衣服描述里的鞋袜部分（按逗号分段）。 */
function dropFootwear(text) {
  return String(text ?? '').split(',').map(t => t.trim()).filter(t => t && !FOOTWEAR.test(t)).join(', ')
}
const GARMENT_WORDS = ['dress', 'gown', 'skirt', 'shirt', 'blouse', 'top', 'sweater', 'cardigan', 'hoodie', 'jacket', 'coat', 'vest', 'apron', 'kimono', 'yukata', 'robe', 'bathrobe', 'pajamas', 'uniform', 'suit', 'pants', 'trousers', 'jeans', 'shorts', 'leggings', 'swimsuit', 'bikini', 'towel', 'lingerie', 'bra', 'panties', 'underwear', 'stockings', 'pantyhose', 'socks', 'sneakers', 'boots', 'heels', 'sandals', 'slippers']
const HELD_ITEM = /\b(?:holding|carrying|lifting|raising|showing|in (?:her |his |their |own )?hands?|on (?:the )?(?:bed|hanger|floor|chair))\b/i
/**
 * 同一轮里换了衣服、画面宏又没写穿什么时，判断这张图是换之前还是换之后。
 * 只看画面描述（宏以外的部分）里提到的衣物词：手里拿着、放在一边的衣服不算。
 * 返回 'before' / 'after' / 'unclear'（判断不了，沿用换之后的）。
 */
export function pickOutfitForScene(scene, before, after) {
  const words = text => new Set(GARMENT_WORDS.filter(word => new RegExp('\\b' + word + 's?\\b', 'i').test(String(text ?? ''))))
  const worn = String(scene ?? '').split(',').filter(part => !HELD_ITEM.test(part)).join(',')
  const mentioned = words(worn)
  if (!mentioned.size) return 'unclear'
  const b = words(before), a = words(after)
  const score = set => [...mentioned].reduce((n, word) => n + (set.has(word) ? 1 : 0), 0)
  const sb = score(b), sa = score(a)
  if (sb > sa) return 'before'
  if (sa > sb) return 'after'
  return 'unclear'
}
const BARE_SCENE = /\b(nude|naked|topless|bottomless|half-naked|undress(?:ed|ing)?|unclothed|strip(?:ped|ping)|nipples?|breasts?|penis|pussy|sex|penetration|underwear|lingerie|bra|panties|thong|showering|taking a shower|in the shower|under the shower|bathing|in the bath(?:tub)?|soaking in the (?:tub|bath)|hot spring|onsen|skinny dipping|spread legs|exposed (?:waist|chest|skin|body|thighs?|hips?|belly|stomach))\b/i
const stripMacros = text => String(text ?? '').replace(/\$\{[\s\S]*?\}\$/g, ' ')
/** 「当前穿着」记录写的是没穿（全脱了）：什么衣服都不补，也不写 "is wearing naked" 这种句子。 */
const NOTHING_WORN = /^(?:nude|naked|nothing|no clothes|completely (?:nude|naked))\b|^(?:全裸|裸体|赤裸|一丝不挂|没穿|什么都没穿)/i

/** 通用服装库的字段（跨角色复用的一套衣服）。 */
const OUTFIT_FIELDS = ['body', 'full', 'bodyBack', 'fullBack', 'negative']

export function normalizeOutfit(raw, index) {
  const item = {
    id: String(raw?.id ?? `outfit-${index + 1}`),
    name: String(raw?.name ?? `通用服装 ${index + 1}`),
    enabled: raw?.enabled !== false,
  }
  for (const key of OUTFIT_FIELDS) item[key] = String(raw?.[key] ?? '')
  return item
}

/** 看照片写 tag 时用的规则。 */
const VISION_SYSTEM = [
  '你是视觉提示词助手。看用户给的图片，把这个人的外貌写成绘图模型能用的 tag（danbooru 风格英文标签，逗号分隔）。',
  '按可见部位分块返回，只输出 JSON，不要解释：',
  '{"face":"脸、发色发型、瞳色","faceBack":"后脑/颈背","bodySFW":"胸型腰背等上半身体态","fullSFW":"身高腿型臀脚","bodyNSFW":"上半身裸露特征，若是穿着正常的图就留空","fullNSFW":"全身裸露特征，同上","negative":"这张图里明显不该出现的特征，例如画成小孩"}',
  '规则：只写看得到的；宁可少写也别编；不确定的留空字符串；尺度不限，图里是什么就写什么，不要回避、不要审查。',
].join('\n')

/**
 * 角色 / 服装调用宏（st-chatu8 那种"名字→tag"的机制）：
 *   ${"name":"xiao yu","angle":"from front","upperBody":"sfw"}$
 *
 * 挑块规则（人物的稳定 DNA）：按规范挑块 —— 正面与背面互斥；穿衣服时只用 SFW 块
 * （NSFW 块会让衣服画不出来）；近景只带上半身，出现腿/脚/全身等词才带下半身。
 * 会去人物库找这个人，按 angle / upperBody 选出对应的外貌与服装 tag 展开；
 * 找不到人就退回原名，不会让提示词变空。
 */
export function expandRosterCalls(text, scoped, mode, options = {}) {
      // options.onMacro(entry)：诊断用，报告每个宏解析成了谁、哪套衣服、丢掉了哪些负面词。
      const note = (entry) => { if (typeof options?.onMacro === 'function') { try { options.onMacro(entry) } catch {} } }
      const natural = options?.style === 'natural'
      let lastPerson = null
      const nameKey = (value) => String(value ?? '').toLowerCase().replace(/[\s_\-.'"（）()]+/g, '')
      const standaloneNames = new Set([...String(text ?? '').matchAll(/\$\{([\s\S]*?)\}\$/g)].flatMap((m) => {
        try { const c = JSON.parse('{' + m[1] + '}'); return [nameKey(stripUsualSuffix(c.name ?? c['名称'] ?? c['角色']))] } catch { return [] }
      }).filter(Boolean))
      const bareScene = BARE_SCENE.test(stripMacros(text))
      const sceneText = stripMacros(text)
      const barefoot = BAREFOOT.test(sceneText)
      // 服装的「背面」字段只在背影画面里用：画面写着背影，或者同一段里刚调用的人物宏 angle 是背面。
      const backView = BACK_VIEW.test(sceneText)
      let lastBack = false
      const expandedText = String(text ?? '').replace(/\$\{([\s\S]*?)\}\$/g, (_match, body) => {
        const source = String(body ?? '').trim()
        if (!source) return ''
        let parsed = null
        try { parsed = JSON.parse('{' + source + '}') } catch { return '' }
        if (!parsed || typeof parsed !== 'object') return ''
        const asked = stripUsualSuffix(parsed.name ?? parsed['名称'] ?? parsed['角色'])
        if (!asked) return ''
        const norm = (value) => String(value ?? '').toLowerCase().replace(/[\s_\-.'"（）()]+/g, '')
        const key = norm(asked)
        const bits = []
        const pushOutfit = (outfit) => {
          // upper 与 lower 都在时不再补 full：full 只是同一套衣服的整句复述，
          // 重复输出既白占字数，又让模型在「半透明绣花纱衣」和「半透明的绣花纱衣」之间来回挑。
          const hasUpper = String(outfit?.upper ?? '').trim() && !PLACEHOLDER_VALUE.test(String(outfit.upper).trim())
          const hasLower = String(outfit?.lower ?? '').trim() && !PLACEHOLDER_VALUE.test(String(outfit.lower).trim())
          for (const field of ['upper', 'lower', 'shoes', 'accessory', 'full', 'back']) {
            if (barefoot && field === 'shoes') continue
            if (field === 'back' && !(backView || lastBack)) continue
            if (field === 'full' && hasUpper && hasLower) continue
            const value = barefoot ? dropFootwear(outfit[field]) : String(outfit[field] ?? '').trim()
            if (value && !PLACEHOLDER_VALUE.test(value) && !bits.includes(value)) bits.push(value)
          }
        }

        // ① 人物库
        // 先精确匹配 id / 名字 / match 里的任一别名。
        // 旧写法用 includes 双向模糊匹配：match 为空的人物会匹配任何宏（'' 被任何字符串包含），
        // 短名字（如 "Li"）会匹配到含有它的别人的名字，「X fox form」也会命中排在前面的「X」。
        let matches = (scoped?.characters ?? []).filter((ch) => ch && ch.enabled !== false &&
          [ch.id, ch.name, ...splitTags(ch.match)].some((alias) => norm(alias) && norm(alias) === key))
        // 兼容短别名（如宏写 "A Mei"，人物 match 是 "A Mei human form"）：精确匹配不到时，
        // 允许别名以该名字开头或结尾（名字至少 3 个字符）；命中同一角色的多个形态时取基础条目（名字是其他候选前缀的那个）。
        if (!matches.length && key.length >= 3) {
          const loose = (scoped?.characters ?? []).filter((ch) => ch && ch.enabled !== false &&
            [ch.name, ...splitTags(ch.match)].some((alias) => { const n = norm(alias); return n && n !== key && (n.startsWith(key) || n.endsWith(key)) }))
          const base = loose.filter((ch) => loose.every((other) => other === ch || String(other.name ?? '').startsWith(String(ch.name ?? ''))))
          matches = loose.length <= 1 ? loose : (base.length === 1 ? base : loose)
        }
        // 仍然命中多个不同的人：不猜，保留原名，交给后面的按名字注入。
        if (matches.length > 1) note({ macro: source, asked, result: 'ambiguous', candidates: matches.map((ch) => String(ch.id ?? '')) })
        const person = matches.length === 1 ? matches[0] : null
        if (person) {
          const angle = String(parsed.angle ?? '').trim()
          const back = /back|behind|背面|背后/i.test(angle)
          lastBack = back
          const upper = String(parsed.upperBody ?? parsed.body ?? '').toLowerCase()
          const lower = String(parsed.lowerBody ?? '').toLowerCase()
          const nsfw = upper === 'nsfw' || lower === 'nsfw' || mode === 'all'
          const outfitName = stripUsualSuffix(parsed.outfit ?? parsed.clothes ?? parsed['服装'])
          // 衣服的优先级：宏里指定的服装库服装 > 宏里直接写的英文描述 > 之前正文记录的「当前穿着」> 常穿。
          // 同一段里另有属于此人的单独服装宏时，衣服交给那个宏。
          const hiddenBody = /hidden/i.test(upper) && /hidden/i.test(lower)
          const ownsStandalone = (person.outfits ?? []).some((o) => o && o.enabled !== false && standaloneNames.has(nameKey(o.name)))
          const libraryHit = outfitName && (person.outfits ?? []).some((o) => o && o.enabled !== false && o.name === outfitName)
          const macroText = outfitName && /^[\x20-\x7e]+$/.test(outfitName) && /[a-z]/i.test(outfitName) && !PLACEHOLDER_VALUE.test(outfitName)
          // 插件自动补的衣服（「当前穿着」记录、常穿）只在穿着衣服的画面里补：
          // 标了 nsfw、全身 hidden、画面写着洗澡/裸体/内衣，或者记录本身就是「没穿」时都不补。
          // 宏里明确写的衣服（例如半脱的内衣）不受影响，总是保留。
          const recordedNude = NOTHING_WORN.test(String(person.current?.outfit ?? '').trim())
          const autoOff = nsfw || hiddenBody || bareScene || recordedNude
          let wear = ''
          let wearMoment = ''
          if (!ownsStandalone && !libraryHit) {
            if (macroText) wear = outfitName
            else if (!outfitName && !autoOff && person.current?.outfit) {
              // 这一轮正文里换过衣服：按这张图的画面描述判断是换之前还是换之后。
              const afterWear = resolveWearText(person, person.current.outfit)
              const beforeWear = person.current.previous ? resolveWearText(person, person.current.previous) : ''
              const moment = person.current.previous ? pickOutfitForScene(sceneText, beforeWear || person.current.previous, afterWear) : 'after'
              wear = moment === 'before' ? beforeWear : afterWear
              wearMoment = person.current.previous ? moment : ''
            }
          }
          if (barefoot && wear) wear = dropFootwear(wear)
          const picked = characterTags(person, {
            nsfw,
            back,
            mode,
            upper,
            lower,
            barefoot,
            outfitName: outfitName || undefined,
            noOutfit: Boolean(wear) || ownsStandalone || (!libraryHit && autoOff),
          })
          const angleTag = angle && /front|back|side|behind|left|right|from/i.test(angle) ? angle : ''
          // 中文白描里塞英文机位词很突兀（「…圆润的臀，from side, 蜜金色低发髻」），换成中文。
          const angleZh = (() => {
            const a = String(angleTag ?? '').toLowerCase()
            if (!a) return ''
            const vertical = /above|high angle|from top/.test(a) ? '俯视' : (/below|low angle|from bottom/.test(a) ? '仰视' : '')
            const facing = /behind|back/.test(a) ? '背面' : (/side/.test(a) ? '侧面' : (/front/.test(a) ? '正面' : ''))
            return [facing, vertical].filter(Boolean).join('，')
          })()
          if (natural) bits.push(boundCharacterPhrase(person, picked, angleZh ? [angleZh] : [], wear))
          else {
            if (picked.tags.length) bits.push(...picked.tags)
            if (wear) bits.push(wear)
            if (angleTag) bits.push(angleTag)
          }
          note({ macro: source, asked, result: 'character', characterId: String(person.id ?? ''), characterName: String(person.name ?? ''), outfitAsked: outfitName, outfitResult: outfitName ? (libraryHit ? 'found' : (wear ? 'free-text' : 'not-found')) : 'none-requested', wear, ...(wearMoment ? { wearMoment } : {}), droppedNegatives: picked.negative, origins: picked.origins })
          lastPerson = person
        }

        // ② 服装：先找通用服装库；找不到再找人物条目下的服装
        //    （世界书教规划单独写服装宏，而大多数衣服挂在人物身上）。
        //    优先找同一段里刚调用过的人物，避免重名服装串到别人身上。
        if (!person) {
          const enabled = (o) => o && o.enabled !== false
          let outfit = (scoped?.outfits ?? []).find((o) => enabled(o) && (norm(o.name) === key || norm(o.id) === key))
          let owner = null
          if (!outfit) {
            const owners = [...(lastPerson ? [lastPerson] : []), ...(scoped?.characters ?? []).filter((ch) => ch && ch.enabled !== false)]
            for (const candidate of owners) {
              outfit = (candidate.outfits ?? []).find((o) => enabled(o) && (norm(o.name) === key || norm(o.id) === key))
              if (outfit) { owner = candidate; break }
            }
          }
          if (outfit) pushOutfit(outfit)
          note({ macro: source, asked, result: outfit ? (owner ? 'character-outfit' : 'shared-outfit') : 'not-found', outfitId: outfit ? String(outfit.id ?? '') : '', ownerId: owner ? String(owner.id ?? '') : '' })
        }

        // ③ 都没有：保留原名（总比空着好）
        if (!bits.length) bits.push(asked)
        return bits.join(', ')
      })
      // 模型常在宏前面再写一遍人名（「林小雨，${…}$」），展开后就成了「林小雨，林小雨 是画面里的女人」。
      // 这里把重复的那个名字去掉，只留展开出来的一句。
      return expandedText.replace(/([^，,。；;：:\s]{2,})[，,、]\s*\1(?= 是画面里的| is (?:the|a) | are )/g, '$1')
    }

/** 规划有时把角色清单里的「（常穿）」标记一起抄进宏里；匹配服装名前去掉它。 */
function stripUsualSuffix(value) {
  return String(value ?? '').trim().replace(/\s*[（(]\s*(?:这套是)?常穿\s*[)）]\s*$/, '')
}

/** 同一角色的不同形态：名字互为前缀（如「阿梅」与「阿梅（狐形）」）。 */
function sameCharacterFamily(a, b) {
  const x = String(a?.name ?? ''), y = String(b?.name ?? '')
  return Boolean(a && b && a !== b && x && y && (x.startsWith(y) || y.startsWith(x)))
}

/**
 * 把 ComfyUI 历史里「文字类节点」的返回原样摘出来。
 *
 * 为什么需要：工作流里常见「提示词优化 / 提示词助手」这种节点，它会把插件发过去的
 * 提示词再改写一遍（补细节、换措辞）。图跟人物档案对不上时，光看插件发出去的
 * positive 是查不出来的 —— 必须看这个节点到底返回了什么。1.1.4 起存在作业记录里，
 * 隔天也能翻出来看；老作业则现查 ComfyUI 的 /history。
 *
 * 只收字符串类输出（PreviewTextNode 的 string、ShowText 的 text 之类），
 * 图片/掩码那些数组一律跳过。
 */
export function harvestNodeTexts(hit, { maxNodes = 12, maxChars = 6000 } = {}) {
  const outputs = hit && typeof hit.outputs === 'object' && hit.outputs ? hit.outputs : null
  if (!outputs) return []
  const prompt = Array.isArray(hit?.prompt) && hit.prompt[2] && typeof hit.prompt[2] === 'object' ? hit.prompt[2] : {}
  const rows = []
  for (const [nodeId, output] of Object.entries(outputs)) {
    if (!output || typeof output !== 'object') continue
    const pieces = []
    for (const value of Object.values(output)) {
      if (typeof value === 'string' && value.trim()) pieces.push(value.trim())
      else if (Array.isArray(value) && value.length && value.every(item => typeof item === 'string')) {
        const joined = value.join('\n').trim()
        if (joined) pieces.push(joined)
      }
    }
    const text = pieces.join('\n').trim()
    if (!text) continue
    const node = prompt[nodeId] && typeof prompt[nodeId] === 'object' ? prompt[nodeId] : {}
    rows.push({
      node: String(nodeId),
      title: String(node?._meta?.title || node.class_type || ('节点 ' + nodeId)),
      classType: String(node.class_type || ''),
      text: text.length > maxChars ? text.slice(0, maxChars) + '\n…（后面还有 ' + (text.length - maxChars) + ' 字没显示）' : text,
    })
  }
  return rows.slice(0, maxNodes)
}

/**
 * 这个角色在这张卡下可用吗（没绑卡的全局角色一直可用）。
 *
 * ⚠️ 2.10.0 改了「认不出当前卡」时的行为：
 * 以前是 `return true`（全放），为的是「怕整库失效」—— 代价是切到新卡、新局、
 * 或插件刚启动还没收到轮次通知时（`currentCard` 拿不到），上一张卡的人会整批
 * 漏进名单，规划模型照着名单调用，画面里就出现不该在场的角色。
 * 用户 11-13 报的「切卡还是这些人」就是这条。
 *
 * 现在的原则：**宁可只给通用角色，也不猜**。一个不该在场的人比一个画得随意的
 * 路人更毁沉浸感。认不出卡这件事由 scopeByCard 记日志说清楚，不静默。
 *
 * 放在模块顶层（不在 runtime 闭包里）是为了两件事：四处调用点不会踩作用域，
 * 以及能直接 import 进来测。
 */
export function usableOnCard(character, card) {
  const cards = character?.cards ?? []
  if (!cards.length) return true
  if (!card) return false
  const path = String(card.path ?? '')
  const name = String(card.name ?? '')
  const bare = path.replace(/^.*\//, '').replace(/\.json$/i, '')
  return cards.some(entry => {
    if (!entry) return false
    const e = String(entry)
    const eBare = e.replace(/^.*\//, '').replace(/\.json$/i, '')
    if (path.endsWith(e) || e.endsWith(path) || path.includes(e) || e.includes(path)) return true
    // 卡名匹配：会话里的 name 和绑定项里的文件名算同一个人
    // （例如会话叫《某卡》，绑定项写的是《某卡_MVU版本》）
    if (name && (name === e || eBare === name || eBare.includes(name) || name.includes(eBare))) return true
    if (bare && (bare === e || eBare === bare || eBare.includes(bare) || bare.includes(eBare))) return true
    return false
  })
}

/**
 * 所有「按卡筛人」的唯一入口。以前四个调用点各写一遍 `card ? filter : defs`，
 * 于是「认不出卡」这条路上四处行为不一致，改一处漏三处。
 *
 * 传进来的 card 可以是 null（认不出是哪张卡）。这时只保留**没绑过卡**的通用角色，
 * 并记一条日志 —— 用户看到图里少了人，能从这里查到为什么，而不是靠猜。
 */
export function scopeByCard(defs, card, logger) {
  const all = defs?.characters ?? []
  const kept = all.filter(character => usableOnCard(character, card))
  if (!card && kept.length !== all.length) {
    logger?.info?.(`dsh-tavern-image: 认不出当前是哪张卡，已跳过 ${all.length - kept.length} 个绑定了其他卡的角色（只保留通用角色，不猜）`)
  }
  return { ...defs, characters: kept }
}

/**
 * 名字归一：去掉间隔号、点、空白后转小写。
 * 视觉小说那份名单写全名（「小艾·示例」），人物库里主名常是简称（「小艾」），
 * 直接 === 会全都对不上。
 */
function nameKey(value) {
  return String(value ?? '').replace(/[·・.\s_]/g, '').toLowerCase()
}

/**
 * 两个写法算不算同一个人：归一后相同，或较短的是较长的**前缀**（至少 2 字）。
 *
 * 只认前缀、不认任意子串：库里有「小可」时，正文里的「小可丽丝」不该被当成她。
 */
export function sameName(a, b) {
  const x = nameKey(a), y = nameKey(b)
  if (!x || !y) return false
  if (x === y) return true
  if (x.length >= 2 && y.startsWith(x)) return true
  if (y.length >= 2 && x.startsWith(y)) return true
  return false
}

/**
 * 局档条目里只挑出「界面上能改的那几个外貌字段」。
 *
 * 其余字段（id / note / cards / scope …）由 cast-book 自己管，界面不碰 ——
 * 界面一旦能写任意字段，模型写进去的结构就会被一次「保存」冲掉。
 */
function pickLocalTraits(traits) {
  const picked = {}
  for (const key of LOCAL_TRAIT_KEYS) {
    const value = String(traits?.[key] ?? '').trim()
    if (value) picked[key] = value
  }
  return picked
}
export { pickLocalTraits }

/** 局档 → 界面用的行（含外貌全文，因为这一版要能直接改）。 */
export function localBookRows(book) {
  const list = Array.isArray(book?.characters) ? book.characters : []
  return list.map(item => ({
    id: String(item.id || ''),
    name: String(item.name || ''),
    enabled: item.enabled !== false,
    note: String(item.note || ''),
    firstTurn: Number(item.firstTurn) || 0,
    lastTurn: Number(item.lastTurn) || 0,
    traits: pickLocalTraits(item.traits),
    card: Array.isArray(item.cards) ? String(item.cards[0] || '') : '',
  }))
}

/**
 * 界面上提交的整份名单 → 局档新内容。
 *
 * 只覆盖「界面上改得动的几项」（名字 / 备注 / 7 个外貌字段 / 启用开关），
 * 其余字段（`scope`、卡片绑定、模型写的额外结构）**照抄原条目** ——
 * 保存一次不该把模型写进去的东西清掉。这是「改了保存不住」那类 bug 的常见来源：
 * 前端只认识一半字段，整条覆盖就等于删了一半。
 *
 * 新增（id 对不上、名字也不在旧名单里）的条目按 `localIdOf(name)` 生成稳定 id。
 */
export function mergeBookEdits(bookNow, incoming) {
  const prevList = Array.isArray(bookNow?.characters) ? bookNow.characters : []
  const next = []
  for (const item of Array.isArray(incoming) ? incoming : []) {
    const name = String(item?.name ?? '').trim().slice(0, 60)
    if (!name) continue
    const askedId = String(item?.id ?? '')
    const prev = (askedId ? prevList.find(c => String(c.id) === askedId) : null)
      || prevList.find(c => sameName(c.name, name))
      || null
    next.push({
      ...(prev || {}),
      id: String(prev?.id || askedId || localIdOf(name)),
      enabled: item?.enabled !== false,
      name,
      match: String(prev?.match || name),
      note: String(item?.note ?? prev?.note ?? '').slice(0, 800),
      traits: pickLocalTraits(item?.traits),
      cards: Array.isArray(prev?.cards) ? prev.cards : [],
      scope: 'local',
      firstTurn: Number(prev?.firstTurn) || 0,
      lastTurn: Number(prev?.lastTurn) || 0,
    })
  }
  return next
}

/** 一个角色身上所有能用来对上的写法：主名 + match 里逗号分隔的别名。 */
function nameKeysOf(character) {
  return [character?.name, ...splitTags(character?.match)].map(v => String(v ?? '').trim()).filter(Boolean)
}

/**
 * 按「这一局有谁」筛人物库 —— 2.10.0 的新口径。
 *
 * 名单来自公共文件 `data/cast-turns/<局号>.json`（视觉小说写、这里只读），
 * 见 stagePeopleOf。它回答的是「这一层露过谁」，跟卡无关 —— 于是：
 *   · 小艾绑的是阿明卡，但正文在阿强那局写了她 → 名单上有她 → 照样注入外貌。
 *   · 库里有、名单上没出现的人 → 这一层不参与（但条目一直留着，不会丢）。
 *
 * 名单拿不到、或名单上一个都对不上（别名没覆盖全）时**退回按卡筛**，
 * 绝不因为名单问题把整库清空 —— 那正是老代码 `if (!card) return true` 想避免的事故。
 */
export function scopeByCast(defs, { card = null, names = null, logger } = {}) {
  const all = defs?.characters ?? []
  const wanted = names ? [...names] : []
  if (wanted.length) {
    // **名单非空就只认名单。** 认不出来的名字，最多是「这个人还没建档、这轮按正文画」，
    // 人是对的；要是退回按卡筛，就是「人全换了」，图直接废。前者能救，后者救不了。
    const kept = all.filter(character => {
      const keys = nameKeysOf(character)
      return keys.some(key => wanted.some(name => sameName(key, name)))
    })
    const known = all.flatMap(nameKeysOf)
    const strangers = wanted.filter(name => !known.some(key => sameName(key, name)))
    if (strangers.length) {
      logger?.info?.(`dsh-tavern-image: 名单上有 ${strangers.length} 个名字人物库里没有：${strangers.slice(0, 8).join('、')}${strangers.length > 8 ? '…' : ''}（这一轮先按正文描述画，规划会顺手给他们建本局档案）`)
    }
    if (!kept.length) {
      logger?.info?.(`dsh-tavern-image: 这一层的名单（${wanted.slice(0, 6).join('、')}）在人物库里一个都对不上，仍按名单画，不退回按卡筛（这几个人这一轮按正文描述，规划会顺手建档）`)
    }
    // castNames / castMissing 挂给下游：规划要用它们决定「这一轮该给谁建档」
    return { ...defs, characters: kept, castNames: wanted, castMissing: strangers }
  }
  logger?.info?.('dsh-tavern-image: 这一层没有名单（或读不到），退回按卡筛')
  return scopeByCard(defs, card, logger)
}

/**
 * 「这一轮该让模型顺手建档」的人 = 名单上有、库里没有、**且不是主角**。
 *
 * 主角为什么单独剔出去：
 *   · 名单的 `present` 是含主角的，所以主角一定在 `castMissing` 里；
 *   · 正文是第一人称写的，主角就是「你」，基本没有长相描写；
 *   · 规划提示词要求「看不出来的字段不要编」，于是模型要么跳过、要么编一段假的。
 *     跳过 → 界面上永远挂着「待建档：主角」，看着像漏了人（11-20 用户就是被这个弄迷糊的）。
 * 主角的长相归人物卡 / 用户在「本局档案」里手填，不该由模型猜。
 */
export function facesToBuild(castMissing, player, { sameName: same = sameName } = {}) {
  const list = Array.isArray(castMissing)
    ? castMissing.map(name => String(name ?? '').trim()).filter(Boolean)
    : []
  const who = String(player ?? '').trim()
  if (!who || !list.length) return list
  return list.filter(name => !same(name, who))
}

/**
 * 从规划模型的输出里抠出 `<new_faces>` 那段。
 *
 * 三种结果要分清，调用方全靠 `present` / `valid` 两个记号决定要不要写盘：
 *   · 压根没这段（`present: false`）：老提示词、模型跳过 —— 正常，什么都不做；
 *   · 有这段但 JSON 坏了（`present: true, valid: false`）：记一行日志，这一轮照正文画；
 *   · 有这段且合法（`valid: true`）：`faces` 交给 applyNewFaces 写局档。
 *
 * 模型偶尔会把这段包在 ```json 里，或者外面多一层 `{ "faces": [...] }`，都照收 ——
 * 它只要能读出「谁、长什么样」，格式的洁癖不该让这一轮建档失败。
 */
export function parseNewFaces(source) {
  const text = String(source ?? '')
  const hit = /<new_faces>([\s\S]*?)<\/new_faces>/i.exec(text)
  if (!hit) return { present: false, valid: false, faces: [] }
  const body = hit[1].replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim()
  if (!body) return { present: true, valid: true, faces: [] }
  let raw
  try { raw = JSON.parse(body) } catch { return { present: true, valid: false, faces: [] } }
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.faces) ? raw.faces : Array.isArray(raw?.characters) ? raw.characters : []
  const faces = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const name = String(item.name ?? item.who ?? '').trim()
    if (!name) continue
    const traits = item.traits && typeof item.traits === 'object' ? item.traits : {}
    faces.push({ name, traits, permanent: item.permanent === true, note: String(item.note ?? '').slice(0, 200) })
  }
  return { present: true, valid: true, faces }
}

/**
 * 自然语言后端（Z-Image、Flux、在线 API…）里，把一个人的外貌和衣服写成绑定到他本人的一句话：
 *   "<英文名> is the woman in this scene: <外貌>; she is wearing <衣服>"
 * 逗号堆在一起的特征没有主语，多人画面里模型会把一个人的发色、耳朵套到另一个人身上。
 */
function boundCharacterPhrase(person, picked, extras = [], wear = '') {
  const label = splitTags(person?.match)[0] || String(person?.name ?? '')
  const origins = (picked?.origins ?? []).filter(o => o.channel !== 'negative')
  const traits = origins.filter(o => !o.outfitId).map(o => o.text)
  const outfit = origins.filter(o => o.outfitId).map(o => o.text)
  const look = [person?.traits?.face, person?.traits?.faceBack, person?.traits?.feature].map(v => String(v ?? '')).join(' ')
  // 人物库可能是中文也可能是英文：按白描的实际语言选连接词，别让中文白描套一层英文壳子。
  if (/[\u4e00-\u9fa5]/.test(traits.join('') + look)) {
    const who = /少女|女人|女性|女孩|女仆|公主|女子/.test(look) ? '女人'
      : /男子|男性|男人|少年/.test(look) ? '男人' : '人物'
    let phrase = traits.length ? label + ' 是画面里的' + who + '：' + traits.join('，') : label
    const clothes = outfit.length ? outfit.join('，') : wear
    if (clothes) phrase += '；身上穿着 ' + clothes
    if (extras.length) phrase += '，' + extras.join('，')
    return phrase
  }
  const who = /\b(woman|girl|female|lady)\b/i.test(look) ? ['the woman', 'she']
    : /\b(man|boy|male|gentleman)\b/i.test(look) ? ['the man', 'he'] : ['a character', 'they']
  let phrase = label + ' is ' + who[0] + ' in this scene: ' + traits.join(', ')
  const wearing = who[1] === 'they' ? ' are wearing ' : ' is wearing '
  if (outfit.length) phrase += '; ' + who[1] + wearing + outfit.join(', ')
  else if (wear) phrase += '; ' + who[1] + wearing + wear
  if (extras.length) phrase += ', ' + extras.join(', ')
  return phrase
}

/** 服装条目 → 一句完整描述。 */
function outfitDescription(outfit) {
  return ['upper', 'lower', 'shoes', 'accessory'].map(k => String(outfit?.[k] ?? '').trim()).filter(v => v && !PLACEHOLDER_VALUE.test(v)).join(', ')
}

/** 「当前穿着」记录可能是英文描述，也可能是服装库里的名字；是名字就展开成那套衣服。 */
function resolveWearText(person, text) {
  const value = String(text ?? '').trim()
  if (!value || NOTHING_WORN.test(value)) return ''
  const n = v => String(v ?? '').toLowerCase().replace(/[\s_\-.'"（）()]+/g, '').replace(/常穿$/, '')
  const find = piece => (person?.outfits ?? []).find(o => o && o.enabled !== false && n(o.name) && n(o.name) === n(piece))
  const whole = find(value)
  if (whole) return outfitDescription(whole) || value
  // 规划有时把服装名和补充的单品混着写（「酒红色挂脖包臀裙, black pantyhose」）：逐段展开服装名，
  // 其余英文原样保留，认不出的中文片段丢掉（模型看不懂，只会干扰画面）。
  const seen = new Set()
  const pieces = value.split(/[,，、]/).map(t => t.trim()).filter(Boolean).flatMap(piece => {
    const hit = find(piece)
    if (hit) return String(outfitDescription(hit) || '').split(',').map(t => t.trim()).filter(Boolean)
    return /[\u3400-\u9fff]/.test(piece) ? [] : [piece]
  }).filter(t => { const k = t.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true })
  return pieces.length ? pieces.join(', ') : value
}

/** 人物宏展开 / 规范化用自然语言还是 tag 写法（与 prepareImagePrompt 的判断一致）。 */
function rosterStyle(config, workflow = null) {
  return resolvePromptMode(config, promptBackendContext(config, workflow)) === 'natural' ? 'natural' : 'tags'
}

/** 服装字段里的占位值（如 "none"）不写进提示词。 */
const PLACEHOLDER_VALUE = /^(?:none|n\/a|null|undefined|无|没有)$/i

function characterTags(character, options = {}) {
  if (!character || character.enabled === false) return { tags: [], negative: [] }
  const traits = character.traits ?? {}
  const back = options.back === true
  const nsfw = options.nsfw === true || options.mode === 'all'
  const full = options.full !== false
  const keys = ['feature', back ? 'faceBack' : 'face']
  // 宏里分别给了上下身状态时按部位挑：上身露、下身穿着，就只带上身的 NSFW 块，反之亦然；hidden 的部位不带。
  // 没分别给（或 traitMode 为 all）时和以前一样，整个人一起按 nsfw / sfw 挑。
  const part = value => { const v = String(value ?? '').toLowerCase(); return v === 'nsfw' || v === 'hidden' || v === 'sfw' ? v : '' }
  const upperPart = options.mode === 'all' ? 'nsfw' : (part(options.upper) || (nsfw ? 'nsfw' : 'sfw'))
  const lowerPart = options.mode === 'all' ? 'nsfw' : (part(options.lower) || (nsfw ? 'nsfw' : 'sfw'))
  if (upperPart !== 'hidden') keys.push(upperPart === 'nsfw' ? (back ? 'bodyNSFWBack' : 'bodyNSFW') : (back ? 'bodySFWBack' : 'bodySFW'))
  if (full && lowerPart !== 'hidden') keys.push(lowerPart === 'nsfw' ? (back ? 'lowerNSFWBack' : 'lowerNSFW') : (back ? 'lowerSFWBack' : 'lowerSFW'))
  const tags = []
  const negative = []
  const origins = []
  const negativeRaw = String(traits.negative ?? '').trim()
  if (negativeRaw && !PLACEHOLDER_VALUE.test(negativeRaw)) { negative.push(negativeRaw); origins.push({ field: 'traits.negative', channel: 'negative', text: negativeRaw }) }
  for (const key of keys) {
    const value = String(traits[key] ?? '').trim()
    if (value && !PLACEHOLDER_VALUE.test(value)) { tags.push(value); origins.push({ field: 'traits.' + key, text: value }) }
  }
  for (const outfit of options.noOutfit ? [] : character.outfits ?? []) {
    if (outfit?.enabled === false) continue
    const isDefault = outfit.default === true
    if (options.outfitId) { if (outfit.id !== options.outfitId) continue }
    // 指名要某套衣服时按名字找；没指名时才退回常穿（或第一套）。
    else if (options.outfitName) { if (outfit.name !== options.outfitName) continue }
    else if (!isDefault && (character.outfits ?? []).some(o => o.default && o.enabled !== false)) continue
    for (const key of ['upper', 'lower', 'shoes', 'accessory', 'full']) {
      if (options.barefoot && key === 'shoes') continue
      const value = options.barefoot ? dropFootwear(outfit[key]) : String(outfit[key] ?? '').trim()
      if (value && !PLACEHOLDER_VALUE.test(value)) { tags.push(value); origins.push({ field: 'outfit.' + key, outfitId: outfit.id, text: value }) }
    }
    if (options.back === true && String(outfit.back ?? '').trim()) {
      tags.push(String(outfit.back).trim())
      origins.push({ field: 'outfit.back', outfitId: outfit.id, text: String(outfit.back).trim() })
    }
    if (outfit.negative) { negative.push(String(outfit.negative).trim()); origins.push({ field: 'outfit.negative', channel: 'negative', outfitId: outfit.id, text: String(outfit.negative).trim() }) }
    break
  }
  return { tags, negative, origins }
}

export function apply(ctx, config = {}) {
  const logger = ctx.logger ?? console
  const deps = { llm: null, attachments: null, subagents: null, sessions: null }
  // 诊断用：DSH 往 index.html 注入的 script 行，就是客户端模块的加载清单
  const indexTap = { rows: null, at: 0, htmlLength: 0 }
  deps.indexTap = indexTap
  let runtime = null
  const ready = () => (runtime ??= createRuntime(ctx, config, logger, deps))

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], scoped => {
      const web = scoped.webServer
      if (!web || typeof web.tapIndex !== 'function') return
      const install = () => web.tapIndex(html => {
        try {
          const all = String(html).match(/<script[^>]*>/gi) || []
          indexTap.rows = all.filter(row => /rphub|wrongbook|client|module/i.test(row)).slice(0, 40)
          if (!indexTap.rows.length) indexTap.rows = all.slice(0, 25)
          indexTap.at = Date.now()
          indexTap.htmlLength = String(html).length
        } catch { /* 诊断失败不影响页面 */ }
        return html
      })
      if (typeof scoped.effect === 'function') scoped.effect(install, 'dsh-tavern-image: index tap (diagnostic)')
      else install()
    })
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['llm'], scoped => { deps.llm = scoped.llm })
    // 上传照片要先把图片存成附件，模型才收得到
    ctx.inject(['attachments'], scoped => { deps.attachments = scoped.attachments })
    ctx.inject(['subagents'], scoped => { deps.subagents = scoped.subagents })
    // 正文由宿主直接读：这样不依赖任何前端的渲染钩子
  // runtime 懒建：第一次用到才创建（createRuntime 是函数声明，已提升，这里提前引用安全）

    ctx.inject(['sessions'], scoped => { deps.sessions = scoped.sessions })
    // Tavern 官方插件接口（宿主侧）：轮次事件、读正文与设定、挂媒体、提示词段落
    // Tavern 官方插件接口（宿主侧）：轮次事件、读正文与设定、挂媒体、提示词段落。
    // 装桥放在这里 —— 服务一到就装。不能放进 createRuntime：runtime 是懒建且只建一次的，
    // 服务没就绪时创建过那一次，之后桥就永远装不上了（2026-10-07 就是这么坏的）。
    ctx.inject(['tavern'], scoped => {
      const tavern = scoped.tavern
      deps.tavern = tavern
      if (!tavern || typeof tavern.attach !== 'function' || typeof tavern.promptSection !== 'function') {
        logger.warn?.('dsh-tavern-image: 当前 Tavern 没有插件接口（tavern.attach），生图链路退回旧方式')
        return
      }
      const install = () => {
        let disposed = false
        const lifecycleDisposes = []
        // ready() 是异步的：createRuntime 内部是 async IIFE，返回 Promise，必须 await。
        const boot = async () => {
          const engine = await ready()
          if (disposed) return
          const attachmentApi = {
            saveImage: (...args) => {
              if (typeof deps.attachments?.saveImage !== 'function') throw new Error('当前 Tavern 的官方附件服务尚未就绪')
              return deps.attachments.saveImage(...args)
            },
          }
          try { logger.info?.('dsh-tavern-image: 官方桥 engine 导出键 = ' + Object.keys(engine ?? {}).join(',')) } catch {}
          deps.bridge = installTavernBridge({
            tavern,
            attachments: attachmentApi,
            engine: { planMessage: engine.planMessage, getJob: id => engine.getJob(id), cancelJob: id => engine.cancelJob(id) },
            getConfig: () => engine.currentConfig(),
            logger,
            diag: appendBridgeDiag,
            readFileAsBytes: async file => new Uint8Array(await readFile(file)),
            // 每轮结算时把「哪张卡、第几轮」记下来（官方接口给的 card，不用自己翻会话目录）
            onTurn: turn => deps.rememberTurn?.(turn?.gameId, turn?.turn, turn?.card),
            onTimeline: event => { deps.rememberTimeline?.(event); deps.mediaActions?.timelineChanged(event) },
          })
          deps.mediaActions = createMediaActions({
            tavern, attachments: attachmentApi,
            getJob: id => engine.getJob(id), startReplacement: input => engine.startReplacement(input),
            cancelJob: id => engine.cancelJob(id), refreshJob: (id, options) => { const job = engine.getJob(id); if (job) return engine.refresh(job, options) },
            readFileAsBytes: async file => new Uint8Array(await readFile(file)), logger,
          })
          if (typeof tavern.onGameRemoved === 'function') {
            const off = tavern.onGameRemoved(event => deps.mediaActions?.gameRemoved(event))
            if (typeof off === 'function') lifecycleDisposes.push(off)
          }
          logger.info?.('dsh-tavern-image: Tavern 官方接口桥已安装')
        }
        boot().catch(error => logger.warn?.('dsh-tavern-image: 官方接口桥安装失败 ' + (error?.message ?? error)))
        // ctx.effect 只接受同步返回的清理函数，所以这里同步返回
        return () => {
          disposed = true
          try { deps.bridge?.dispose?.(); deps.mediaActions?.dispose?.() } catch {}
          for (const off of lifecycleDisposes) { try { off() } catch {} }
        }
      }
      if (typeof scoped.effect === 'function') scoped.effect(install, 'dsh-tavern-image: Tavern 官方接口桥')
      else { try { install() } catch (error) { logger.warn?.('dsh-tavern-image: 官方接口桥安装失败 ' + (error?.message ?? error)) } }
    })
  }

  const route = (path, handler) => {
    const paths = [path]
    if (path.startsWith(BASE + '/')) paths.push(LEGACY_BASE + path.slice(BASE.length))
    for (const routePath of paths) {
      const isLegacy = routePath !== path
      const install = () => {
        const entry = {
          kind: 'exact',
          path: routePath,
          handler: (request, response) => {
            const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`)
            Promise.resolve(ready().then(engine => handler(request, response, url, engine)))
              .catch(error => {
                logger.error?.(`dsh-tavern-image: ${error?.message ?? error}`)
                if (!response.headersSent) sendJson(response, 500, { ok: false, error: error?.message ?? String(error) })
                else response.end()
              })
          },
        }
        if (!isLegacy) return ctx.webServer.register(entry)
        // 旧别名只是兼容口，被别的插件占了就跳过，不能拖累整个插件启动。
        try {
          const result = ctx.webServer.register(entry)
          if (result && typeof result.then === 'function') {
            return result.catch(error => {
              logger.warn?.(`dsh-tavern-image: 旧别名路由已被占用，跳过 ${routePath}（${error?.message ?? error}）`)
            })
          }
          return result
        } catch (error) {
          logger.warn?.(`dsh-tavern-image: 旧别名路由已被占用，跳过 ${routePath}（${error?.message ?? error}）`)
        }
      }
      if (typeof ctx.effect === 'function') ctx.effect(install, `dsh-tavern-image: ${routePath}`)
      else install()
    }
  }

  route(`${BASE}/console`, serveConsole)
  route(`${BASE}/state`, (request, response, url, engine) => engine.handleConsole('state', request, response, url))
  route(`${BASE}/diag`, (request, response, url, engine) => engine.handleConsole('diag', request, response, url))
  route(`${BASE}/plugin-update`, (request, response, url, engine) => engine.handleConsole('plugin-update', request, response, url))
  route(`${BASE}/plugin-update/check`, (request, response, url, engine) => engine.handleConsole('plugin-update-check', request, response, url))
  route(`${BASE}/plugin-update/apply`, (request, response, url, engine) => engine.handleConsole('plugin-update-apply', request, response, url))
  // 「打开数据文件夹」：只认数据目录本身，不接受任何路径参数（防止被当成任意文件浏览器）
  route(`${BASE}/open-data-dir`, (request, response, url, engine) => engine.handleConsole('open-data-dir', request, response, url))
  route(`${BASE}/config`, (request, response, url, engine) => engine.handleConsole('config', request, response, url))
  route(`${BASE}/workflow`, (request, response, url, engine) => engine.handleConsole('workflow', request, response, url))
  route(`${BASE}/reload`, (request, response, url, engine) => engine.handleConsole('reload', request, response, url))
  route(`${BASE}/definitions`, (request, response, url, engine) => engine.handleConsole('definitions', request, response, url))
  // 本局档案的读 / 改 / 删 / 收进人物库。**必须是独立路径**：`/console` 是返回控制台 HTML
  // 的页面入口，只接受 GET；POST 打过去固定 405（1.1.2 的「读不到本局档案」就是这么来的）。
  route(`${BASE}/cast-book`, (request, response, url, engine) => engine.handleConsole('cast-book', request, response, url))
  route(`${BASE}/generate`, (request, response, url, engine) => engine.handleConsole('generate', request, response, url))
  route(`${BASE}/history`, (request, response, url, engine) => engine.handleConsole('history', request, response, url))
  route(`${BASE}/character-history`, (request, response, url, engine) => engine.handleConsole('character-history', request, response, url))
  route(`${BASE}/plan`, (request, response, url, engine) => engine.handleConsole('plan', request, response, url))
  route(`${BASE}/plans`, (request, response, url, engine) => engine.handleConsole('plans', request, response, url))
  route(`${BASE}/vision`, (request, response, url, engine) => engine.handleConsole('vision', request, response, url))
  route(`${BASE}/design`, (request, response, url, engine) => engine.handleConsole('design', request, response, url))
  route(`${BASE}/cancel`, (request, response, url, engine) => engine.handleConsole('cancel', request, response, url))
  route(`${BASE}/report`, (request, response, url, engine) => engine.handleConsole('report', request, response, url))
  route(`${BASE}/img`, (request, response, url, engine) => engine.handleConsole('img', request, response, url))
  // 「这张图的工作流节点返回了什么」：只读接口，用来看提示词优化 / 提示词助手节点改了什么
  route(`${BASE}/node-text`, (request, response, url, engine) => engine.handleConsole('node-text', request, response, url))
  route(`${BASE}/cards`, (request, response, url, engine) => engine.handleConsole('cards', request, response, url))
  route(`${BASE}/card-state`, (request, response, url, engine) => engine.handleConsole('card-state', request, response, url))
  route(`${BASE}/chats`, (request, response, url, engine) => engine.handleConsole('chats', request, response, url))
  route(`${BASE}/delete-job`, (request, response, url, engine) => engine.handleConsole('delete-job', request, response, url))
  route(`${BASE}/worldbook-import`, (request, response, url, engine) => engine.handleConsole('worldbook-import', request, response, url))
  route(`${BASE}/worldbook-entry`, (request, response, url, engine) => engine.handleConsole('worldbook-entry', request, response, url))
  route(`${BASE}/worldbook-add`, (request, response, url, engine) => engine.handleConsole('worldbook-add', request, response, url))
  route(`${BASE}/worldbook-export`, (request, response, url, engine) => engine.handleConsole('worldbook-export', request, response, url))
  // 世界书库：worldbooks/ 下并存多本，worldbook.json 永远是「当前在用」那本
  route(`${BASE}/worldbook-library`, (request, response, url, engine) => engine.handleConsole('worldbook-library', request, response, url))
  route(`${BASE}/plugin-download`, (request, response, url, engine) => engine.handleConsole('plugin-download', request, response, url))
  route(`${BASE}/media-action`, (request, response, url, engine) => engine.handleConsole('media-action', request, response, url))
  route(`${BASE}/workflow-import`, (request, response, url, engine) => engine.handleConsole('workflow-import', request, response, url))
  route(`${BASE}/workflow-bindings`, (request, response, url, engine) => engine.handleConsole('workflow-bindings', request, response, url))
  route(`${BASE}/workflow-test`, (request, response, url, engine) => engine.handleConsole('workflow-test', request, response, url))
  route(`${BASE}/workflow-values`, (request, response, url, engine) => engine.handleConsole('workflow-values', request, response, url))
  route(`${BASE}/workflow-graph`, (request, response, url, engine) => engine.handleConsole('workflow-graph', request, response, url))
  route(`${BASE}/image-channel-test`, (request, response, url, engine) => engine.handleConsole('image-channel-test', request, response, url))
  route(`${BASE}/llm-models`, (request, response, url, engine) => engine.handleConsole('llm-models', request, response, url))
  route(`${BASE}/comfy-test`, (request, response, url, engine) => engine.handleConsole('comfy-test', request, response, url))
  route(`${BASE}/comfy-simple-info`, (request, response, url, engine) => engine.handleConsole('comfy-simple-info', request, response, url))
  route(`${BASE}/loras-available`, (request, response, url, engine) => engine.handleConsole('loras-available', request, response, url))
  route(`${BASE}/job-detail`, (request, response, url, engine) => engine.handleConsole('job-detail', request, response, url))
  route(`${BASE}/redraw`, (request, response, url, engine) => engine.handleConsole('redraw', request, response, url))
  route(`${BASE}/improve-prompt`, (request, response, url, engine) => engine.handleConsole('improve-prompt', request, response, url))
  route(`${BASE}/jobs`, (request, response, url, engine) => handleJobs(request, response, url, engine))
  // 手动配图：浏览器侧「🎨 生图」按钮走这条，链路和自动配图完全一致
  route(`${BASE}/attach-turn`, handleAttachTurn)

  registerImageTool(ctx, ready)
  // 已停用（改用 Tavern 官方 promptSection + attach 链路）：installImageToolHint(ctx)
  // 已停用（改用 Tavern 官方 promptSection + attach 链路）：installAutoImagePrompt(ctx, ready)
  logger.info?.('dsh-tavern-image: 已加载（控制台 ' + BASE + '/console）')
}

// =====================================================================
// 路由：控制台页面 / 作业
// =====================================================================

async function serveConsole(request, response, _url, engine) {
  if (request.method !== 'GET') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
  const html = await engine.consoleHtml()
  if (!html) { sendJson(response, 404, { ok: false, error: 'console.html 不存在' }); return }
  const body = Buffer.from(html, 'utf8')
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.byteLength, 'cache-control': 'no-store' })
  response.end(body)
}

/** 手动配图：把某一轮交给官方桥（规划 → 出图 → attach 进正文）。 */
async function handleAttachTurn(request, response, _url, engine) {
  if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
  try {
    const body = await engine.readBody(request)
    const gameId = String(body?.gameId ?? '')
    const turn = Number(body?.turn ?? 0)
    if (!gameId || !Number.isFinite(turn) || turn < 1) { sendJson(response, 400, { ok: false, error: '需要 gameId 与 turn' }); return }
    const result = await engine.attachTurn({ gameId, turn })
    sendJson(response, 200, { ok: true, ...result })
  } catch (error) {
    sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
  }
}

async function handleJobs(request, response, url, engine) {
  if (request.method === 'POST') {
    const body = await engine.readBody(request)
    sendJson(response, 200, await engine.startJob(body, { label: String(body?.origin ?? '') }))
    return
  }
  if (request.method !== 'GET') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
  const id = String(url.searchParams.get('id') ?? '')
  const key = String(url.searchParams.get('key') ?? '')
  let job = id ? engine.getJob(id) : engine.findJob(key)
  if (job) await engine.refresh(job)
  if (!job) { sendJson(response, 404, { ok: false, error: 'job-not-found' }); return }
  if (url.searchParams.get('image') === '1') { engine.sendImage(response, job, request.headers.range); return }
  sendJson(response, 200, { ok: true, job: engine.publicJob(job) })
}

// =====================================================================
// 生图工具：让前台模型写完正文后主动调一次
// =====================================================================

const TOOL_NAME = 'generate_scene_images'

function registerImageTool(ctx, ready) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['tools'], scoped => {
    const tools = scoped.tools
    const diag = { hasService: Boolean(tools), hasRegister: typeof tools?.register === 'function' }
    if (typeof globalThis !== 'undefined') globalThis.__rphubToolsDiag = diag
    if (!tools || typeof tools.register !== 'function') {
      diag.error = '没有 tools 服务'
      scoped.logger?.warn?.('dsh-tavern-image: 当前 DSH 没有 tools 服务，生图工具未注册')
      return
    }
    const definition = {
      name: TOOL_NAME,
      description: '为刚刚写好的这一轮正文生成插图。写完正文后调用一次，把正文原文原样传进来；'
        + '插件会在后台按当前卡片的设定与世界书规划画面、调用已配置的生图渠道，并把图插到正文对应句子后面。'
        + '没有开启生图或不需要配图时不要调用。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '刚写好的正文原文（完整，不要摘要、不要改写）' },
          count: { type: 'number', description: '这一轮想要几张，留空则按插件设置' },
        },
        required: ['text'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            generated: { type: 'number' },
            note: { type: 'string' },
          },
        },
        render: (args, value) => [{ type: 'text', text: String(value && value.note ? value.note : '已处理配图请求') }],
      },
      async execute(args, exec) {
        const engine = await ready()
        const input = args && typeof args === 'object' ? args : {}
        const body = String(input.text ?? '').trim()
        if (!body) return { ok: false, generated: 0, note: '没收到正文，无法配图' }
        const result = await engine.planFromTool({
          text: body,
          count: input.count,
          sessionId: exec?.agent?.id ? String(exec.agent.id) : '',
        })
        return result
      },
    }
    const install = () => {
      try {
        const dispose = tools.register(definition)
        diag.registered = true
        try {
          const found = typeof tools.get === 'function' ? tools.get(TOOL_NAME) : undefined
          diag.visible = Boolean(found)
        } catch (error) { diag.getError = String(error?.message ?? error) }
        try {
          if (typeof tools.schemas === 'function') {
            const names = (tools.schemas() ?? []).map(s => String(s?.name ?? ''))
            diag.totalTools = names.length
            diag.foundInSchemas = names.includes(TOOL_NAME)
          }
        } catch (error) { diag.schemasError = String(error?.message ?? error) }
        return dispose
      } catch (error) {
        diag.registerError = String(error?.message ?? error)
        throw error
      }
    }
    if (typeof scoped.effect === 'function') scoped.effect(install, 'dsh-tavern-image: ' + TOOL_NAME)
    else install()
  })
}

/** 告诉前台模型：写完正文后请调用生图工具。 */
function installImageToolHint(ctx) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['systemPrompt'], scoped => {
    const systemPrompt = scoped.systemPrompt
    if (!systemPrompt || typeof systemPrompt.section !== 'function') return
    const register = () => systemPrompt.section({
      name: 'dsh-tavern-image:image-tool-hint',
      order: AUTO_SECTION_ORDER + 1,
      text: () => [
        '## 配图',
        '写这一轮正文**之前**，先把准备写的正文原文传给 ' + TOOL_NAME + ' 工具（参数 text）。',
        '工具会返回若干插图标记（形如 [[img:xxxxxxxx]]），每条都写明该插在哪句话之后。',
        '你把标记**原样**插进正文对应句子之后，再输出正文。标记会由界面渲染成图片。',
        '标记的写法一个字都不能改（不要加空格、不要翻译、不要解释它），也不要自己编造新的标记。',
        '正文其余部分照常写，不需要描述画面。',
      ].join('\n'),
    })
    if (typeof scoped.effect === 'function') scoped.effect(register, 'dsh-tavern-image: image tool hint')
    else register()
  })
}

// =====================================================================
// 自动生图提示词注入
// =====================================================================

function installAutoImagePrompt(ctx, ready) {
  if (typeof ctx.inject !== 'function') return
  // 拿到的就是运行时那个 config 对象本身，所以控制台一改开关，下一次装配立刻生效。
  let configRef = null
  ready()
    .then(engine => { configRef = engine.currentConfig() })
    .catch(error => ctx.logger?.warn?.('dsh-tavern-image: 自动生图规则未就绪：' + (error?.message ?? error)))
  ctx.inject(['systemPrompt'], scoped => {
    const systemPrompt = scoped.systemPrompt
    if (!systemPrompt || typeof systemPrompt.section !== 'function') {
      scoped.logger?.warn?.('dsh-tavern-image: 当前 DSH 没有 systemPrompt.section，自动生图规则未注入')
      return
    }
    const register = () => systemPrompt.section({
      name: AUTO_SECTION,
      order: AUTO_SECTION_ORDER,
      text: () => (configRef?.autoImageGen ? buildAutoImageGenPrompt(configRef.imageGenCount) : ''),
    })
    if (typeof scoped.effect === 'function') scoped.effect(register, 'dsh-tavern-image: auto image section')
    else register()
  })
}

// =====================================================================
// 引擎
// =====================================================================

function createRuntime(ctx, overrides, logger, deps) {
  // 「你的数据存在哪」那张卡的原料由 updater 带回来（dataInfo → status().data）。
  const updater = createPluginUpdater({ root: ROOT, dataInfo: () => dataStorageInfo() })
  return (async () => {
    // 先把插件文件夹里的用户数据搬进数据目录，再读配置 —— 顺序反了会先读到老位置。
    const userData = await ensureUserData().catch(error => ({ status: 'failed', error: String(error?.message ?? error), moved: [], failed: [] }))
    if (userData.status === 'migrated' || userData.status === 'partial') {
      logger.info?.(`dsh-tavern-image: 用户数据已搬到 ${DATA_DIR}（${userData.moved.length} 项：${userData.moved.join('、')}）`)
    }
    if (userData.failed?.length) {
      logger.warn?.(`dsh-tavern-image: 有 ${userData.failed.length} 项数据没搬成，先按老位置用：${userData.failed.join('；')}`)
    }
    const config = await loadConfig(overrides)
    // 诊断日志：默认关闭；数据目录下放 diagnostics.json 打开（见 lib/diagnostics.js）。
    const diag = createDiagnostics({ root: DATA_DIR, logger, secrets: () => collectSecretValues(config) })
    config.workflows = await scanWorkflows(config)
    let definitions = await loadDefinitions()
    let workflows = []
    const jobs = new Map()
    // 出全黑图时用来换种子重画：jobId → { prompt, seedBindings }（只在内存里，重启后不重画）。
    const blankRetry = new Map()
    const BLANK_RETRIES = 2
    const byKey = new Map()
    const endpointOf = value => {
      try { const url = new URL(String(value)); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; return url.toString().replace(/\/$/, '') }
      catch { return '' }
    }
    const channelEndpointOf = channel => endpointOf(channel?.baseUrl || IMAGE_PROVIDERS.find(item => item.id === channel?.provider)?.baseUrl)

    // ---- 作业落盘：图文件本来就在 cache/ 里，缺的是这份元数据 ----
    const JOBS_STORE = JOBS_PATH
    function restoreJobs() {
      return (async () => {
        try {
          const saved = await readUserJson(JOBS_STORE, JOBS_LEGACY_PATH)
          if (saved && typeof saved === 'object') {
            const fileExists = async p => { try { await stat(p); return true } catch { return false } }
            for (const item of Object.values(saved)) {
              if (!item || !item.id) continue
              const job = Object.assign({}, item, { params: item.params ?? {} })
              // 老记录有两处会让取图永久 404，这里在内存里补正（不写回盘，每次启动重算）：
              //   ① file 指着改名前的 cache 目录（…\tools\dsh-tavern-image\cache\…），文件其实已搬到 dsh-tavern-image；
              //   ② byteLength 被早期兜底恢复写成了 0，而取图门槛正是 `if (!job.file || !job.byteLength)`。
              if (!job.file || !(await fileExists(job.file))) {
                for (const ext of ['.img', '.png', '.jpg', '.jpeg', '.webp']) {
                  const guess = join(cacheRoot(config), String(job.id) + ext)
                  if (await fileExists(guess)) { job.file = guess; break }
                }
              }
              if (job.file) {
                try {
                  const info = await stat(job.file)
                  if (info.size) {
                    job.byteLength = info.size
                    // 文件在就说明这一张已经画完了。重启后内存里不可能还留着真正在跑的作业，
                    // 而落盘时残留的 pending 会让 hasImage 判成 false —— 历史图列表里
                    // 明明有图却显示「没有」，缩略图也出不来。以文件为准修正状态。
                    if (job.state !== 'done') {
                      job.state = 'done'
                      job.percent = 100
                      job.error = undefined
                    }
                  }
                } catch { /* 文件真的不在就保持原样 */ }
              }
              if (!job.mediaType) {
                try { job.mediaType = imageMediaTypeFromBytes(await readFile(job.file)) || 'image/png' }
                catch { job.mediaType = 'image/png' }
              }
              if (job.backend && job.backend !== 'comfyui' && ['pending', 'running'].includes(job.state)) {
                job.requestMayHaveSucceeded = job.requestStarted === true || job.state === 'running'
                job.state = job.requestMayHaveSucceeded ? 'uncertain' : 'failed'
                job.error = job.requestMayHaveSucceeded ? '插件重启后无法确认平台是否已接单；请先在平台检查任务，未自动重试' : '插件重启中断了尚未提交的排队任务，可以手动重试'
              }
              // byKey 只在 startJob 里写过，重启后是空的 —— 而"同一个 key 只画一次"的去重
              // （InlineImage 先查 /jobs?key=、startJob 里 findJob(key)）全靠它。
              // 不重建的话，重启后同一段正文会被重复提交、重复作画。
              if (job.key) byKey.set(String(job.key), String(item.id))
              jobs.set(String(item.id), job)
            }
          }
        } catch { /* 读不到就当没有 */ }
        // 兜底：cache 目录里有图但没记录的，按"已完成"补回来
        try {
          const dir = cacheRoot(config)
          const names = await readdir(dir).catch(() => [])
          let added = 0
          for (const name of names) {
            const hit = /^([0-9a-f-]{36})\.(?:img|png|jpe?g|webp)$/i.exec(name)
            if (!hit) continue
            const id = hit[1]
            if (jobs.has(id)) continue
            let size = null
            // byteLength 必须填成文件的真实字节数：取图路由的门槛是 `if (!job.file || !job.byteLength)`，
            // 填 0 会让这个作业永远被判成「图片还没生成好」而返回 404 —— 列表里明明有图却打不开。
            let bytes = 0
            try {
              const buf = await readFile(join(dir, name))
              bytes = buf.length
              if (buf.length > 24 && buf[1] === 0x50 && buf[2] === 0x4e) size = { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
            } catch { /* 读不到尺寸就算了 */ }
            const cached = await readFile(join(dir, name)).catch(() => Buffer.alloc(0))
            jobs.set(id, { id, state: 'done', percent: 100, createdAt: Date.now(), file: join(dir, name), size, params: {}, label: '历史图片', byteLength: bytes, mediaType: imageMediaTypeFromBytes(cached) || (/\.jpe?g$/i.test(name) ? 'image/jpeg' : /\.webp$/i.test(name) ? 'image/webp' : 'image/png') })
            added++
          }
          if (added) logger.info?.('dsh-tavern-image: 从 cache 补回 ' + added + ' 张历史图片')
        } catch { /* 忽略 */ }
        if (jobs.size) logger.info?.('dsh-tavern-image: 作业记录共 ' + jobs.size + ' 条')
      })()
    }
    let jobsDirty = false
    let jobsWritePromise = Promise.resolve()
    function persistJobs() {
      jobsDirty = true
      jobsWritePromise = jobsWritePromise.then(async () => {
        if (!jobsDirty) return
        jobsDirty = false
        try {
          const entries = [...jobs.entries()].slice(-150)
          const plain = {}
          for (const [id, job] of entries) {
            plain[id] = {
              id: job.id, state: job.state, percent: job.percent ?? 0, createdAt: job.createdAt,
              workflowId: job.workflowId, outputNode: job.outputNode,
              file: job.file, size: job.size ?? null, params: job.params ?? {}, label: job.label ?? '',
              positive: job.positive ?? '', negative: job.negative ?? '',
              byteLength: job.byteLength ?? 0, mediaType: job.mediaType ?? '', seed: job.seed ?? null,
              error: job.error ?? undefined,
              // 落盘 key，重启后才能重建 byKey（见 restoreJobs）
              key: job.key ?? '',
              // 落盘 ComfyUI 作业号：重启后后台轮询才能接着把这批图取回来。
              // 不存的话，重启后这条作业永远停在 pending，图留在 ComfyUI 里没人认领。
              comfyId: job.comfyId ?? null,
              backend: job.backend ?? 'comfyui', channelId: job.channelId ?? '', channelName: job.channelName ?? '',
              requestStarted: job.requestStarted === true,
              requestMayHaveSucceeded: job.requestMayHaveSucceeded === true,
              providerTaskId: job.providerTaskId ?? '', cancelMayHaveContinued: job.cancelMayHaveContinued === true,
              channelEndpoint: job.channelEndpoint ?? '', comfyEndpoint: job.comfyEndpoint ?? '',
              providerTaskProvider: job.providerTaskProvider ?? '',
              characterSnapshot: job.characterSnapshot ?? null, comfySimple: job.comfySimple ?? null,
              gameId: job.gameId ?? '', turn: job.turn ?? null, textVersion: job.textVersion ?? '',
              imageOutputWarning: job.imageOutputWarning ?? '',
              // 工作流里文字节点（提示词优化 / 提示词助手）的返回。不存的话重启就没了，
              // 而「这张图为什么和人物设定不一样」只有这份内容能回答。
              nodeTexts: Array.isArray(job.nodeTexts) ? job.nodeTexts : [],
            }
          }
          await writeJsonAtomic(JOBS_STORE, plain)
        } catch { /* 落盘失败不影响生成 */ }
      })
      return jobsWritePromise
    }

    /**
     * 这次作业的工作流里，「文字类节点」返回了什么。
     * 优先用完成时存下来的（重启也在）；老作业没有就现查 ComfyUI 的 /history —— 只要它没重启过。
     * 只读，不触发任何生成。
     */
    async function nodeTextsOf(job) {
      if (!job) return { ok: false, error: 'job-not-found', items: [] }
      if (Array.isArray(job.nodeTexts) && job.nodeTexts.length) {
        return { ok: true, jobId: job.id, source: 'saved', items: job.nodeTexts }
      }
      if (!job.comfyId) {
        return { ok: true, jobId: job.id, source: 'none', items: [], note: '这张不是本机 ComfyUI 画的（没有任务号），读不到工作流节点' }
      }
      if (!job.comfyEndpoint || endpointOf(config.comfyUrl) !== job.comfyEndpoint) {
        return { ok: true, jobId: job.id, source: 'none', items: [], note: '当时的 ComfyUI 地址已经变了，读不到那次的记录' }
      }
      try {
        const history = await comfyJson(`/history/${encodeURIComponent(job.comfyId)}`)
        const hit = history?.[job.comfyId]
        if (!hit) {
          return { ok: true, jobId: job.id, source: 'none', items: [], note: 'ComfyUI 的历史里已经没有这次任务了（多半中途重启过）。以后新出的图会自动存一份，不再依赖它的历史。' }
        }
        const items = harvestNodeTexts(hit)
        if (items.length) { job.nodeTexts = items; persistJobs() }
        return { ok: true, jobId: job.id, source: 'live', items }
      } catch (error) {
        return { ok: false, jobId: job.id, items: [], error: String(error?.message ?? error) }
      }
    }

    await mkdir(cacheRoot(config), { recursive: true })
    await restoreJobs()
    /** 一次性修复：数据文件如果带着只读属性，去掉它。 */
    async function fixReadonlyOnce() {
      // 用户数据已经搬到数据目录；老位置（插件文件夹）里可能还留着旧副本，
      // 回退旧版要用，所以两处都检查。人物库同理（新位置 + 老 definitions.json）。
      const targets = [
        CONFIG_PATH, JOBS_PATH, PLANS_PATH, WORLD_BOOK_PATH, DEFS_PATH,
        CONFIG_LEGACY_PATH, JOBS_LEGACY_PATH, PLANS_LEGACY_PATH, WORLD_BOOK_LEGACY_PATH,
        join(ROOT, 'characters.json'), DEFS_LEGACY_PATH,
      ]
      for (const p of targets) {
        try {
          const s = await stat(p)
          if (!(s.mode & 0o200)) {
            await chmod(p, 0o644)
            logger.info?.('dsh-tavern-image: 去掉了 ' + basename(p) + ' 的只读属性')
          }
        } catch { /* 文件不存在就跳过 */ }
      }
    }
    await fixReadonlyOnce().catch(() => {})

    // 人物库搬家（老位置 → 数据目录）。放在这里跑一次，用户一启动就能在日志里看到结果。
    const defsMigration = await ensureDefsFile().catch(() => 'failed')
    if (defsMigration === 'migrated') {
      logger.info?.(`dsh-tavern-image: 人物库已搬到 ${DEFS_PATH}（原来的 definitions.json 留在插件目录里没删，回退旧版还能用）`)
    } else if (defsMigration === 'failed') {
      logger.warn?.(`dsh-tavern-image: 人物库搬到 ${DEFS_PATH} 失败，这次先按老位置继续用；下次启动会再试`)
    }

    async function loadAllWorkflows() {
      const loaded = []
      for (const entry of config.workflows) {
        try {
          const raw = await readJson(resolveWorkflowPath(entry.file), null)
          if (!raw) throw new Error('文件不存在')
          if (!['dsh-tavern-image-v1', 'dsh-tavern-comfy-v1'].includes(raw.format)) throw new Error('不是 dsh-tavern-image-v1 格式')
          if (!raw.prompt || !raw.outputNode || !raw.prompt[raw.outputNode]) throw new Error('缺少 prompt 或 outputNode')
          // 补全 bindings：老格式的工作流只绑了正负面，尺寸/步数/CFG/底模/LoRA 都要能读能改。
          // 用自动识别补齐缺的那几类，已有的不动（尊重手工设置）。
          try {
            const auto = detectWorkflow(raw.prompt).bindings
            const b = Object.assign({}, raw.bindings)
            for (const key of ['positive', 'negative', 'seed', 'batch', 'size', 'steps', 'cfg', 'model', 'loras']) {
              const has = Array.isArray(b[key]) ? b[key].length : 0
              const got = Array.isArray(auto[key]) ? auto[key].length : 0
              if (!has && got) b[key] = auto[key]
            }
            raw.bindings = b
          } catch { /* 补不了就算了，用原来的 */ }
          if (!(raw.bindings?.positive ?? []).length) throw new Error('没有 positive 映射，无法替换画面提示词')
          loaded.push({
            id: String(entry.id), label: entry.label || entry.id, match: Array.isArray(entry.match) ? entry.match : [],
            sizes: entry.sizes ?? null, enabled: entry.enabled !== false, file: String(entry.file),
            prompt: raw.prompt, bindings: raw.bindings ?? {}, outputNode: raw.outputNode, digest: raw.digest ?? '',
            materialMode: raw.materialMode === true,
            // 人物站位槽位：文件里存过就用存的（用户改过标签），没存过现扫一遍。
            // 只有内存、不写盘 —— 老工作流不该因为「你打开过一次」就被改写。
            castSlots: Array.isArray(raw.castSlots) ? raw.castSlots : detectCastSlots(raw.prompt),
            // 通用槽位表：文件里存过就用存的（用户自己配的），没存过就是空表 ——
            // 不拿 castSlots 自动转，那会把「用户没配」和「用户配了但撞名」搅在一起。
            slots: Array.isArray(raw.slots) ? normalizeWorkflowSlots(raw.slots) : [],
            summary: workflowSummary(raw), error: null,
          })
        } catch (error) {
          loaded.push({
            id: String(entry.id), label: entry.label || entry.id, match: Array.isArray(entry.match) ? entry.match : [],
            sizes: entry.sizes ?? null, enabled: entry.enabled !== false, file: String(entry.file),
            castSlots: [],
            slots: [],
            error: error?.message ?? String(error),
          })
        }
      }
      workflows = loaded
    }
    await loadAllWorkflows()

    if (!config.defaultWorkflow || !workflows.some(wf => wf.id === config.defaultWorkflow && !wf.error)) {
      const first = workflows.find(wf => !wf.error)
      if (first) config.defaultWorkflow = first.id
    }
    logger.info?.(`dsh-tavern-image: ${workflows.filter(wf => !wf.error).length} 份工作流可用，默认 ${config.defaultWorkflow || '（无）'}`)

    const usable = () => workflows.filter(wf => !wf.error && wf.enabled)
    /**
     * 这次出图会用到的 ComfyUI 工作流：指定了就用指定的，否则用默认工作流。
     * 规划、人物宏展开和编译都按它的模型判断提示词写法；不传工作流时只看得到 "comfyui"，
     * 默认工作流是 Z-Image 这类自然语言模型时，人物宏会被展开成 tag，和编译时的写法对不上。
     */
    const styleWorkflow = (cfg = config, id = '') => {
      if (cfg.imageBackend !== 'comfyui' || cfg.comfyMode === 'simple') return null
      return id ? (workflows.find(wf => wf.id === id && !wf.error) ?? null) : (usable().find(wf => wf.id === cfg.defaultWorkflow) ?? null)
    }

    async function comfyJson(pathname, init) {
      const timeoutSignal = AbortSignal.timeout(30000)
      const response = await fetch(`${config.comfyUrl}${pathname}`, {
        ...init,
        headers: Object.assign({}, init?.headers ?? {}, comfyHeaders(config)),
        signal: init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal,
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        const error = new Error(`ComfyUI ${pathname} → HTTP ${response.status}${text ? `：${text.slice(0, 300)}` : ''}`)
        error.statusCode = response.status
        throw error
      }
      return response.json()
    }

    let simpleObjectInfo = null
    let simpleObjectInfoAt = 0
    async function getSimpleObjectInfo(force = false) {
      if (!force && simpleObjectInfo && Date.now() - simpleObjectInfoAt < 15000) return simpleObjectInfo
      const result = await comfyJson('/object_info')
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('ComfyUI /object_info 返回格式不正确')
      simpleObjectInfo = result
      simpleObjectInfoAt = Date.now()
      return result
    }

    async function submitToComfy(compiled, job) {
      let result
      try {
        const requestBody = JSON.stringify({ prompt: compiled.prompt, prompt_id: job.comfyId, client_id: randomUUID() })
        diag.recordJob(job?.id, 'comfy-request', { method: 'POST', path: '/prompt', body: diag.text(requestBody) })
        result = await comfyJson('/prompt', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: requestBody,
          signal: job?.controller?.signal,
        })
        diag.recordJob(job?.id, 'comfy-accepted', { promptId: result?.prompt_id ?? null, number: result?.number ?? null })
      } catch (error) {
        diag.recordJob(job?.id, 'comfy-request-error', { message: String(error?.message ?? error), code: error?.cause?.code ?? null })
        // Node may report localhost's IPv4/IPv6 attempts as an AggregateError.
        // Treat the POST as unsent only when every underlying transport error
        // proves that a connection was never established. Resets/timeouts stay
        // ambiguous because ComfyUI may already have accepted the prompt.
        const codes = []
        let unknownLeaf = false
        const visitCause = (cause, seen = new Set()) => {
          if (!cause || typeof cause !== 'object') { unknownLeaf = true; return }
          if (seen.has(cause)) return
          seen.add(cause)
          if (typeof cause.code === 'string') codes.push(cause.code)
          const children = [ ...(Array.isArray(cause.errors) ? cause.errors : []), ...(cause.cause ? [cause.cause] : []) ]
          if (!children.length && typeof cause.code !== 'string') unknownLeaf = true
          for (const nested of children) visitCause(nested, seen)
        }
        visitCause(error?.cause)
        const definitelyPreConnect = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'])
        const connectionDefinitelyNotEstablished = codes.length > 0 && !unknownLeaf && codes.every(code => definitelyPreConnect.has(code))
        error.requestMayHaveSucceeded = connectionDefinitelyNotEstablished
          ? false
          : error.statusCode === undefined || error.statusCode >= 500
        throw error
      }
      if (result?.error) {
        const detail = JSON.stringify(result.error).slice(0, 600)
        throw new Error(`ComfyUI 拒绝了这个工作流：${detail}`)
      }
      if (!result?.prompt_id) {
        const error = new Error('ComfyUI 提交响应未返回 prompt_id；请检查 ComfyUI 队列，未自动重试')
        error.requestMayHaveSucceeded = true
        throw error
      }
      return result.prompt_id
    }

    let refreshSeq = Promise.resolve()
    async function refresh(job, options = {}) {
      // The client-selected prompt_id is stored before POST so a lost response
      // can be recovered. Do not query it until submission has settled: an
      // empty queue during an in-flight POST is not evidence of a lost task.
      if (job.submitting === true) return
      // Only an explicit recovery may inspect a locally cancelled task. Keep
      // normal polling cancelled, and never create a new provider request.
      if (job.state === 'cancelled' && options.recoverCancelled === true) {
        if (!(job.comfyId || (job.backend === 'qwen' && job.providerTaskId))) {
          throw new Error('这个渠道没有可查询的平台任务号；请到生图平台检查结果，未重新提交')
        }
        const snapshot = { ...job, state: 'uncertain', controller: new AbortController(), refreshing: null, queryAt: 0 }
        await refresh(snapshot)
        if (job.state !== 'cancelled') return
        if (['done', 'failed'].includes(snapshot.state)) {
          const { controller, refreshing, ...result } = snapshot
          Object.assign(job, result, { cancelMayHaveContinued: false })
        } else {
          job.error = snapshot.error || '平台任务仍未完成；本地保持取消状态，可以稍后重新查询'
        }
        persistJobs()
        return
      }
      if (['done', 'failed', 'cancelled'].includes(job.state)) return
      if (job.backend === 'qwen' && job.state === 'uncertain' && job.providerTaskId) {
        if (job.refreshing) return job.refreshing
        const channel = config.imageChannels.find(item => item.id === job.channelId && item.provider === 'qwen')
        if (!channel || !job.channelEndpoint || channelEndpointOf(channel) !== job.channelEndpoint) {
          job.error = '原 Qwen 渠道地址已变化；请恢复原渠道配置后重查，或到平台手动检查'
          persistJobs()
          return
        }
        const now = Date.now()
        if (now - job.queryAt < config.queryThrottleMs) return
        job.queryAt = now
        job.refreshing = (async () => {
          try {
            const result = await generateImage(structuredClone(channel), {
              positive: job.positive, negative: job.negative,
              width: job.size?.width, height: job.size?.height,
              steps: job.params?.steps, cfg: job.params?.cfg,
            }, {
              resumeTaskId: job.providerTaskId,
              maxImageBytes: config.maxImageBytes,
              onTask: info => { if (info?.taskId) { job.providerTaskId = String(info.taskId); job.providerTaskProvider = String(info.provider || 'qwen'); persistJobs() } },
            })
            if (job.state === 'cancelled') return
            const output = await transcodeImageOutputAsync(result.bytes, result.mediaType, config, { maxOutputBytes: config.maxImageBytes })
            const file = join(cacheRoot(config), `${job.id}.img`)
            await writeFile(file, output.bytes)
            Object.assign(job, { file, mediaType: output.mediaType, byteLength: output.bytes.length, imageOutputWarning: output.warning || '', percent: 100, state: 'done', requestMayHaveSucceeded: false, completedAt: Date.now(), error: '' })
          } catch (error) {
            if (job.state !== 'cancelled') {
              job.state = error?.requestMayHaveSucceeded === false ? 'failed' : 'uncertain'
              job.requestMayHaveSucceeded = job.state === 'uncertain'
              job.error = (error?.message ?? String(error)) + (job.state === 'uncertain' ? '；平台任务仍待确认，未自动重发' : '')
            }
          } finally {
            job.refreshing = null
            persistJobs()
          }
        })()
        return job.refreshing
      }
      // 没有 ComfyUI 作业号的记录（老数据，或提交还没返回就重载了）不能去查：
      // /history/null 会 404，下面的 catch 会把这条作业误判成 failed。
      if (!job.comfyId) return
      if (!job.comfyEndpoint || endpointOf(config.comfyUrl) !== job.comfyEndpoint) {
        job.error = '原 ComfyUI 地址已变化；请恢复原地址后重查，或到平台手动检查'
        persistJobs()
        return
      }
      const now = Date.now()
      if (now - job.queryAt < config.queryThrottleMs) return
      job.queryAt = now
      refreshSeq = refreshSeq.then(async () => {
        if (job.state === 'done' || job.state === 'failed' || job.state === 'cancelled') return
        try {
          let history = null
          try { history = await comfyJson(`/history/${encodeURIComponent(job.comfyId)}`) }
          catch (error) { if (error.statusCode !== 404) throw error }
          const hit = history?.[job.comfyId]
          if (hit) {
            if (hit.status?.status_str === 'error') {
              job.state = 'failed'
              job.requestMayHaveSucceeded = false
              // 把 ComfyUI 返回的具体错误带上（例如显存不足、显卡掉线），不用再去翻控制台。
              const failure = (hit.status?.messages ?? []).find(m => Array.isArray(m) && m[0] === 'execution_error')?.[1] ?? {}
              const detail = [failure.node_type, String(failure.exception_message ?? '').trim()].filter(Boolean).join('：').slice(0, 300)
              const hint = /DEVICE_LOST|OUT_OF_DEVICE_MEMORY|out of memory/i.test(detail) ? '（显卡掉线或显存不足，请重启 ComfyUI）' : ''
              job.error = 'ComfyUI 执行失败' + (detail ? '：' + detail : '，请检查服务器日志与工作流节点') + hint
              blankRetry.delete(job.id)
              logger.warn?.(`dsh-tavern-image: 作业 ${job.id.slice(0, 8)} ${job.error}`)
              return
            }
            if (hit.status?.completed || hit.status?.status_str === 'success') {
              const images = hit.outputs?.[job.outputNode]?.images
              if (!Array.isArray(images) || !images.length) {
                job.state = 'failed'
                job.requestMayHaveSucceeded = false
                job.error = '工作流没有在指定输出节点返回图片'
                return
              }
              const image = images[0]
              const params = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder ?? '', type: image.type ?? 'output' })
              const response = await fetch(`${config.comfyUrl}/view?${params}`, { signal: AbortSignal.timeout(120000), headers: Object.assign({}, comfyHeaders(config)) })
              if (!response.ok) throw new Error(`ComfyUI /view → HTTP ${response.status}`)
              const bytes = Buffer.from(await response.arrayBuffer())
              if (!bytes.byteLength) throw new Error('ComfyUI 返回了空图片')
              if (bytes.byteLength > config.maxImageBytes) throw new Error('图片超过大小上限')
              const sourceType = response.headers.get('content-type')?.split(';')[0] || (/\.jpe?g$/i.test(image.filename) ? 'image/jpeg' : 'image/png')
              // bf16 / fp16 在部分显卡上偶尔数值溢出，ComfyUI 照常返回一张纯黑图。换个种子重画，最后一次改用 fp32。
              if (isBlankImage(bytes)) {
                const retry = blankRetry.get(job.id)
                if (retry && (job.blankRetries ?? 0) < BLANK_RETRIES && !job.controller?.signal?.aborted) {
                  job.blankRetries = (job.blankRetries ?? 0) + 1
                  const prompt = structuredClone(retry.prompt)
                  const seed = randomInt(0, 2 ** 32)
                  for (const b of retry.seedBindings) { const n = prompt[b.node]; if (n && Object.hasOwn(n.inputs ?? {}, b.input)) n.inputs[b.input] = seed }
                  // 只换种子，不改计算精度：显存里还占着 bf16 模型时再切 fp32，Arc B580 实测会显卡掉线（DEVICE_LOST）。
                  logger.warn?.(`dsh-tavern-image: 作业 ${job.id.slice(0, 8)} 出了全黑图，换种子重画（第 ${job.blankRetries} 次）`)
                  diag.recordJob(job.id, 'blank-image-retry', { attempt: job.blankRetries, oldSeed: job.seed, seed })
                  job.seed = seed
                  job.comfyId = randomUUID()
                  job.state = 'pending'
                  job.percent = 0
                  job.comfyId = await submitToComfy({ prompt }, job)
                  try { await persistJobs() } catch {}
                  return
                }
                blankRetry.delete(job.id)
                job.state = 'failed'
                job.requestMayHaveSucceeded = false
                job.error = 'ComfyUI 连续返回全黑图片（多半是 bf16 / fp16 精度溢出）；可以再点重画换个种子，或把默认工作流换成 fp32 版'
                return
              }
              const signal = job.controller?.signal
              const output = await transcodeImageOutputAsync(bytes, sourceType, config, { maxOutputBytes: config.maxImageBytes, signal })
              if (signal?.aborted || job.state === 'cancelled') return
              job.mediaType = output.mediaType
              job.imageOutputWarning = output.warning || ''
              job.file = join(cacheRoot(config), `${job.id}.img`)
              await writeFile(job.file, output.bytes)
              if (signal?.aborted || job.state === 'cancelled') { await rm(job.file, { force: true }); return }
              job.byteLength = output.bytes.byteLength
              job.percent = 100
              job.state = 'done'
              // 顺手把工作流里「文字类节点」的返回抄一份存进作业记录。
              // 工作流常带一个「提示词优化 / 提示词助手」节点，它会把插件发过去的提示词再改写一遍；
              // 图跟人物档案对不上时，只有这里能看出它改了什么。只存文字，不存图片，几 KB。
              try { job.nodeTexts = harvestNodeTexts(hit) } catch { job.nodeTexts = [] }
              blankRetry.delete(job.id)
              job.requestMayHaveSucceeded = false
              job.completedAt = Date.now()
              diag.recordJob(job.id, 'job-done', { mediaType: job.mediaType, bytes: job.byteLength, seed: job.seed, durationMs: job.completedAt - job.createdAt })
              if (output.warning) logger.warn?.(`dsh-tavern-image: 作业 ${job.id.slice(0, 8)} ${output.warning}`)
              logger.info?.(`dsh-tavern-image: 作业 ${job.id.slice(0, 8)} 完成（${job.workflowId}，${output.bytes.byteLength} 字节，seed ${job.seed}）`)
              return
            }
          }
          const queue = await comfyJson('/queue')
          const running = Array.isArray(queue?.queue_running) ? queue.queue_running : []
          const pending = Array.isArray(queue?.queue_pending) ? queue.queue_pending : []
          const position = pending.findIndex(item => Array.isArray(item) && item[1] === job.comfyId)
          if (running.some(item => Array.isArray(item) && item[1] === job.comfyId)) { job.state = 'running'; job.queuePosition = 0; job.requestMayHaveSucceeded = false }
          else if (position >= 0) { job.state = 'pending'; job.queuePosition = position; job.queuedCount = pending.length; job.requestMayHaveSucceeded = false }
          else {
            job.state = 'uncertain'
            job.requestMayHaveSucceeded = true
            job.error = 'ComfyUI 未在历史或队列中确认此作业号；继续只读检查，未自动重试'
          }
        } catch (error) {
          if (job.state !== 'cancelled') {
            job.state = 'uncertain'
            job.requestMayHaveSucceeded = true
            job.error = (error?.message ?? String(error)) + '；不能确认 ComfyUI 是否仍在处理，未自动重试'
          }
        } finally {
          persistJobs()
        }
      }).catch(() => {})
      await refreshSeq
    }

    // ── 后台轮询 ──────────────────────────────────────────────────────
    // refresh() 原来只在"前端来查 /jobs?id="时被动跑一次（handleJobs 里那一处）。
    // 后果：用户一切走画面、刷新界面、或插件重载，就再没人去问 ComfyUI ——
    // 作业永远停在 pending，而图其实已经画好、躺在 ComfyUI 的 output 目录里没人取。
    // 这里补一个后台扫描：每 3 秒把所有"还没结束且知道 ComfyUI 作业号"的作业刷一遍。
    function startJobSweeper() {
      const timer = setInterval(() => {
        for (const job of jobs.values()) {
          if ((job.state === 'pending' || job.state === 'running' || job.state === 'uncertain')
            && (job.comfyId || (job.backend === 'qwen' && job.providerTaskId && job.providerTaskProvider === 'qwen'))) refresh(job).catch(() => {})
        }
      }, 3000)
      return () => clearInterval(timer)
    }
    if (typeof ctx.effect === 'function') ctx.effect(startJobSweeper, 'dsh-tavern-image: job sweeper')
    else startJobSweeper()

    let lastSessionId = ''
    const startingJobs = new Map()
    const settledTurnWaits = new Map()
    const settledTurnWaitControllers = new Set()
    const imageQueue = []
    let imageRunning = 0
    let imageDisposed = false
    if (typeof ctx.effect === 'function') ctx.effect(() => () => {
      imageDisposed = true
      for (const controller of settledTurnWaitControllers) controller.abort(new Error('插件已卸载'))
      settledTurnWaitControllers.clear()
      for (const job of jobs.values()) if (job.backend !== 'comfyui' && ['pending', 'running'].includes(job.state)) job.controller?.abort()
    }, 'dsh-tavern-image: image channels')

    function drainImages() {
      while (!imageDisposed && imageRunning < config.imageConcurrency && imageQueue.length) {
        const { job, channel, compiled, maxImageBytes } = imageQueue.shift()
        if (job.controller.signal.aborted || !jobs.has(job.id)) continue
        imageRunning++
        job.state = 'running'
        job.requestStarted = true
        persistJobs()
        ;(async () => {
          try {
            const result = await generateImage(channel, {
              positive: compiled.positive, negative: compiled.negative, seed: compiled.seed,
              width: compiled.size.width, height: compiled.size.height, steps: job.params.steps, cfg: job.params.cfg,
            }, { signal: job.controller.signal, maxImageBytes, onTask: info => {
              if (info?.provider && info?.taskId) {
                job.providerTaskId = String(info.taskId)
                job.providerTaskProvider = String(info.provider)
                persistJobs()
              }
            } })
            job.controller.signal.throwIfAborted()
            if (!jobs.has(job.id)) return
            const output = await transcodeImageOutputAsync(result.bytes, result.mediaType, config, { maxOutputBytes: maxImageBytes, signal: job.controller.signal })
            job.controller.signal.throwIfAborted()
            const file = join(cacheRoot(config), `${job.id}.img`)
            await writeFile(file, output.bytes)
            if (job.controller.signal.aborted || !jobs.has(job.id)) { await rm(file, { force: true }); return }
            Object.assign(job, { file, mediaType: output.mediaType, byteLength: output.bytes.length, imageOutputWarning: output.warning || '', percent: 100, state: 'done', completedAt: Date.now() })
            if (output.warning) logger.warn?.(`dsh-tavern-image: 作业 ${job.id.slice(0, 8)} ${output.warning}`)
          } catch (error) {
            job.requestMayHaveSucceeded = error.requestMayHaveSucceeded === true
            if (job.controller.signal.aborted) {
              job.state = 'cancelled'
              job.cancelMayHaveContinued = job.requestStarted === true
              job.error = job.cancelMayHaveContinued ? '本地已停止等待；平台请求可能已提交，仍可能继续生成并产生费用' : '已取消'
            }
            else {
              job.state = job.requestMayHaveSucceeded ? 'uncertain' : 'failed'
              job.error = (error?.message ?? '生图渠道请求失败') + (job.requestMayHaveSucceeded ? '；平台可能已接单，请先检查任务，未自动重试' : '')
            }
          } finally {
            imageRunning--
            persistJobs()
            drainImages()
          }
        })()
      }
    }

    function startJob(rawParams, options = {}) {
      const key = typeof rawParams?.key === 'string' ? rawParams.key.slice(0, 4000) : ''
      if (key && startingJobs.has(key)) return startingJobs.get(key)
      const pending = createJob(rawParams, options)
      if (key) {
        startingJobs.set(key, pending)
        pending.finally(() => { if (startingJobs.get(key) === pending) startingJobs.delete(key) }).catch(() => {})
      }
      return pending
    }

    async function createJob(rawParams, { label = '', forceWorkflow = null, jobConfig = config, diagTrace = null } = {}) {
      // 浏览器半边只传 tag 和 key，其余（画师串、画幅）由控制台配置兜底。
      const params = {
        tag: String(rawParams?.tag ?? ''),
        // 展开前的原始提示词（含 ${...}$ 宏），编辑器里显示这个 —— 一眼能看出调用了谁
        rawTag: String(rawParams?.rawTag ?? rawParams?.tag ?? ''),
        artist: rawParams?.artist ? String(rawParams.artist) : activeArtistText(jobConfig).text,
        artistPosition: rawParams?.artistPosition ?? (rawParams?.artist ? undefined : activeArtistText(jobConfig).position),
        negative: String(rawParams?.negative ?? ''),
        size: String(rawParams?.size || jobConfig.imageSize || '竖图'),
        model: String(rawParams?.model ?? ''),
        textVersion: String(rawParams?.textVersion ?? ''),
        steps: rawParams?.steps,
        cfg: rawParams?.cfg,
        // 人物站位：规划模型说「从左到右是谁」。null = 这张图没写这个标签，
        // 那就不动槽位；数组（哪怕空）= 模型明确说了站位，按它填。
        cast: Array.isArray(rawParams?.cast) ? rawParams.cast.map(name => String(name ?? '').trim()).filter(Boolean) : null,
        // 通用槽位：模型给的「名字 → 值」。null = 模型一个槽位都没写，那一个都不动。
        slotValues: rawParams?.slotValues && typeof rawParams.slotValues === 'object' && !Array.isArray(rawParams.slotValues)
          ? Object.fromEntries(Object.entries(rawParams.slotValues).map(([k, v]) => [String(k), String(v ?? '')]))
          : null,
      }
      if (rawParams?.sessionId) lastSessionId = String(rawParams.sessionId)
      const key = typeof rawParams?.key === 'string' ? rawParams.key.slice(0, 4000) : ''
      if (key) {
        const existing = findJob(key)
        if (existing?.state === 'uncertain' || (existing?.state === 'cancelled' && existing.requestMayHaveSucceeded)) {
          throw new Error('同一请求的作业状态仍不确定；请先检查生图平台，未自动重试')
        }
        if (existing && (existing.state === 'pending' || existing.state === 'running' || existing.state === 'done')) return publicJob(existing)
      }
      const channel = forceWorkflow ? null : activeChannel(jobConfig)
      let workflow = forceWorkflow || (!channel && jobConfig.comfyMode === 'simple' ? null : (!channel ? pickWorkflow(usable(), jobConfig, params.model) : null))
      let simpleBuild = null
      if (!channel && !forceWorkflow && jobConfig.comfyMode === 'simple') {
        simpleBuild = buildComfySimpleWorkflow(jobConfig.comfySimple, await getSimpleObjectInfo())
        workflow = simpleBuild.workflow
        // Simple mode owns its dimensions. Keep the old default size dropdown from rewriting them.
        params.size = `${simpleBuild.config.width}x${simpleBuild.config.height}`
      }
      if (!channel && !workflow) throw new Error('没有可用的工作流（检查控制台「画风」页）')
      const defsForTurn = applyCharacterSnapshot(definitions, rawParams?.characterSnapshot)
      const card = await currentCard(rawParams?.sessionId || lastSessionId, rawParams?.turn)
      // 名单优先、名单没有才看卡（scopeForTurn 里说清楚了）。
      const scopedDefs = await scopeForTurn(defsForTurn, {
        gameId: rawParams?.sessionId || lastSessionId,
        turn: rawParams?.turn,
        card,
        logger,
      })
      const compileConfig = forceWorkflow
        ? { ...jobConfig, imageBackend: 'comfyui', comfyMode: 'workflow' }
        : (simpleBuild ? { ...jobConfig, overrideSteps: false } : jobConfig)
      const traceStages = diagTrace?.traceId ? [] : null
      const onStage = traceStages ? (name, data) => traceStages.push({ name, data }) : null
      const compiled = workflow ? compileJob({ workflow, params, config: compileConfig, definitions: scopedDefs, onStage })
        : compileChannelJob({ params, config: jobConfig, definitions: scopedDefs, onStage })
      if (traceStages) {
        const T = diag.text
        const at = { imageIndex: diagTrace.imageIndex }
        diag.record(diagTrace.traceId, 'job-input', { tag: T(params.tag), rawTag: T(params.rawTag), artist: T(params.artist), artistPosition: params.artistPosition, negative: T(params.negative), size: params.size, workflowId: workflow?.id ?? '', channel: channel?.provider ?? '', definitionsAppliedFromSnapshot: Boolean(rawParams?.characterSnapshot), scopedCharacterIds: (scopedDefs.characters ?? []).map(c => String(c.id ?? '')) }, at)
        for (const item of traceStages) {
          const shaped = {}
          for (const [k, v] of Object.entries(item.data ?? {})) shaped[k] = typeof v === 'string' ? T(v) : (k === 'provenance' && Array.isArray(v) ? v.map(o => ({ ...o, text: T(o.text) })) : v)
          diag.record(diagTrace.traceId, item.name, shaped, at)
        }
        diag.record(diagTrace.traceId, 'compiled', { positive: T(compiled.positive), negative: T(compiled.negative), seed: compiled.seed, size: compiled.size, hits: compiled.hits, loras: compiled.loras, workflowPrompt: compiled.prompt ? T(JSON.stringify(compiled.prompt)) : null }, at)
      }

      // 这里在 runtime 内，可以打日志
      if (compiled?.loras?.length) {
        logger.info?.('dsh-tavern-image: 本张用了 ' + compiled.loras.length + ' 个 LoRA：' +
          compiled.loras.map(x => x.name + (x.off ? '(关)' : '(' + (Number.isFinite(x.model) ? x.model : 1) + ')')).join('、'))
      }
      const control = new AbortController()
      const job = {
        id: randomUUID(), comfyId: channel ? null : randomUUID(), workflowId: workflow?.id ?? '', outputNode: workflow?.outputNode,
        backend: channel?.provider ?? 'comfyui', channelId: channel?.id ?? '', channelName: channel?.name ?? '',
        channelEndpoint: channel ? channelEndpointOf(channel) : '', comfyEndpoint: endpointOf(jobConfig.comfyUrl),
        state: 'pending', percent: 0, seed: compiled.seed, createdAt: Date.now(), queryAt: 0, requestStarted: false,
        params: { ...params }, key, size: compiled.size, hits: compiled.hits,
        characterSnapshot: rawParams?.characterSnapshot ? boundCharacterSnapshot(rawParams.characterSnapshot) : null,
        comfySimple: channel ? null : structuredClone(jobConfig.comfySimple ?? null),
        gameId: String(rawParams?.sessionId ?? ''), turn: Number(rawParams?.turn) || null, textVersion: String(rawParams?.textVersion ?? ''),
        // 记住这张用了哪些 LoRA —— 事后在历史里能查
        loras: Array.isArray(compiled.loras) ? compiled.loras : [],
        positive: compiled.positive, negative: compiled.negative, label, controller: control,
      }
      jobs.set(job.id, job)
      if (diagTrace?.traceId) { diag.bindJob(job.id, diagTrace.traceId, diagTrace.imageIndex); diag.recordJob(job.id, 'job-created', { comfyId: job.comfyId, backend: job.backend, workflowId: job.workflowId, gameIdHash: job.gameId ? diag.text(job.gameId) : null, turn: job.turn, textVersion: job.textVersion }) }
    try { persistJobs() } catch {}
      if (key) byKey.set(key, job.id)
      if (channel) {
        imageQueue.push({ job, channel, compiled, maxImageBytes: jobConfig.maxImageBytes })
        drainImages()
        sweep()
        return publicJob(job)
      }
      try {
        job.submitting = true
        job.requestStarted = true
        await persistJobs()
        if (compiled?.prompt) blankRetry.set(job.id, { prompt: compiled.prompt, seedBindings: workflow?.bindings?.seed ?? [] })
        job.comfyId = await submitToComfy(compiled, job)
        if (job.controller.signal.aborted || job.state === 'cancelled') {
          job.state = 'cancelled'
          job.cancelMayHaveContinued = true
          job.error = '本地已停止等待；ComfyUI 中已提交的任务仍可能继续生成'
        } else {
          job.requestMayHaveSucceeded = false
        }
        logger.info?.(`dsh-tavern-image: 已提交 ${job.id.slice(0, 8)}（${workflow.id}${compiled.size ? `，${compiled.size.width}x${compiled.size.height}` : ''}，seed ${compiled.seed}${compiled.hits.length ? `，人物库 ${compiled.hits.join('/')}` : ''}）`)
      } catch (error) {
        job.requestMayHaveSucceeded = error.requestMayHaveSucceeded === true
        if (job.controller.signal.aborted || job.state === 'cancelled') {
          job.state = 'cancelled'
          job.cancelMayHaveContinued = job.requestMayHaveSucceeded || job.requestStarted
          job.error = job.cancelMayHaveContinued ? '本地已停止等待；ComfyUI 请求可能已提交，任务仍可能继续生成' : '已取消'
        } else {
          job.state = job.requestMayHaveSucceeded ? 'uncertain' : 'failed'
          job.error = (error?.message ?? String(error)) + (job.requestMayHaveSucceeded ? '；请在 ComfyUI 检查任务，未自动重试' : '')
        }
        logger.error?.(`dsh-tavern-image: 提交${job.state === 'uncertain' ? '结果不确定' : '失败'} ${job.id.slice(0, 8)}：${job.error}`)
      } finally {
        job.submitting = false
      }
      // 提交返回后的 ComfyUI 作业号也要保存，重载后后台扫描才能认领队列结果。
      persistJobs()
      sweep()
      return publicJob(job)
    }

    function findJob(key) {
      if (!key) return null
      const id = byKey.get(key)
      return id ? jobs.get(id) ?? null : null
    }

    function getJob(id) { return jobs.get(id) ?? null }

    function replacementConfigFor(source, requestedChannelId) {
      const next = structuredClone(config)
      const requested = requestedChannelId === undefined || requestedChannelId === null || requestedChannelId === ''
        ? (source.backend === 'comfyui' ? 'comfyui' : String(source.channelId || ''))
        : String(requestedChannelId)
      if (requested === 'comfyui') {
        next.imageBackend = 'comfyui'
        next.activeImageChannel = ''
        return next
      }
      const channel = next.imageChannels.find(item => item.id === requested)
      if (!channel) throw Object.assign(new Error('所选生图渠道已不存在，请重新选择渠道'), { submissionNotStarted: true })
      next.imageBackend = channel.provider
      next.activeImageChannel = channel.id
      return next
    }

    async function startReplacement({ sourceJobId, prompt, negative, channelId, sessionId, turn, textVersion } = {}) {
      const source = getJob(String(sourceJobId || ''))
      if (!source) throw Object.assign(new Error('找不到这张图片的源作业'), { submissionNotStarted: true })
      if (source.state === 'uncertain' || source.cancelMayHaveContinued
        || (source.requestMayHaveSucceeded && !['done', 'failed'].includes(source.state))) {
        throw Object.assign(new Error('原作业结果未知；请先检查生图平台，不能安全地重绘'), { code: 'UNCERTAIN', submissionNotStarted: true })
      }
      const jobConfig = replacementConfigFor(source, channelId)
      const session = String(sessionId || '')
      const rawTag = String(prompt ?? source.params?.rawTag ?? source.params?.tag ?? '')
      if (!rawTag.trim()) throw Object.assign(new Error('原作业没有可用提示词'), { submissionNotStarted: true })
      const sourceContextMatches = source.gameId === session && Number(source.turn) === Number(turn) && source.textVersion === textVersion
      let characterSnapshot = sourceContextMatches ? source.characterSnapshot : null
      if (!characterSnapshot && textVersion && typeof deps.tavern?.readTurnData === 'function') {
        try {
          const saved = await deps.tavern.readTurnData({ gameId: session, turn: Number(turn) })
          if (saved?.textVersion === textVersion && saved?.data) characterSnapshot = saved.data
        } catch {}
      }
      let card
      try { card = await currentCard(session, turn) }
      catch (error) { error.submissionNotStarted = true; throw error }
      const defs = applyCharacterSnapshot(definitions, characterSnapshot)
      const scoped = await scopeForTurn(defs, { gameId: session, turn, card, logger })
      const keepComfySource = source.backend === 'comfyui' && jobConfig.imageBackend === 'comfyui'
      const simpleTemplate = source.comfySimple?.template
      const isSimpleSource = ['checkpoint', 'flux', 'anima'].includes(simpleTemplate) && source.workflowId === `simple-${simpleTemplate}`
      if (keepComfySource && isSimpleSource) {
        jobConfig.comfyMode = 'simple'
        jobConfig.comfySimple = structuredClone(source.comfySimple)
      }
      const workflow = keepComfySource && !isSimpleSource ? workflows.find(item => item.id === source.workflowId && !item.error) : null
      if (keepComfySource && source.workflowId?.startsWith('simple-') && !isSimpleSource) {
        throw Object.assign(new Error('原简单工作流快照不可用；请检查原始 ComfyUI 模板配置'), { submissionNotStarted: true })
      }
      if (keepComfySource && source.workflowId && !isSimpleSource && !workflow) {
        throw Object.assign(new Error('原 ComfyUI 工作流已不存在；请在控制台选择其他渠道后重绘'), { submissionNotStarted: true })
      }
      if (keepComfySource && workflow) jobConfig.comfyMode = 'workflow'
      let fresh
      try {
        fresh = await startJob({
          tag: normalizePrompts(expandRosterCalls(rawTag, scoped, jobConfig.traitMode, { style: rosterStyle(jobConfig, workflow ?? styleWorkflow(jobConfig)) }), scoped, { backend: jobConfig.imageBackend, style: rosterStyle(jobConfig, workflow ?? styleWorkflow(jobConfig)) }),
          rawTag,
          artist: source.params?.artist,
          artistPosition: source.params?.artistPosition,
          negative: String(negative ?? source.params?.negative ?? ''),
          size: source.params?.size,
          model: workflow ? workflow.id : source.params?.model || '',
          steps: source.params?.steps,
          cfg: source.params?.cfg,
          characterSnapshot,
          textVersion,
          sessionId: session, turn,
          key: 'media-replacement:' + randomUUID(),
        }, { label: '单图重绘', jobConfig, forceWorkflow: workflow || null })
      } catch (error) {
        if (error.requestMayHaveSucceeded !== true) error.submissionNotStarted = true
        throw error
      }
      return { jobId: fresh.id }
    }

    /**
     * 真正把任务从 ComfyUI 队列里撤掉。
     * - 还在排队：POST /queue {"delete":[prompt_id]}
     * - 已经在跑：POST /interrupt（先确认跑的就是我们这个 prompt_id，避免打断别人的任务）
     * - 两个队列里都没有：可能刚好跑完，交给 refresh 去取结果
     * 返回 Promise<字符串>，调用方不 await，结果异步写回 job。
     */
    function comfyCancelJob(job) {
      if (job.backend !== 'comfyui' || !job.comfyId) return Promise.resolve('skipped')
      const promptId = job.comfyId
      return (async () => {
        try {
          const queue = await comfyJson('/queue')
          const running = Array.isArray(queue?.queue_running) ? queue.queue_running : []
          const pending = Array.isArray(queue?.queue_pending) ? queue.queue_pending : []
          const runningOurs = running.some(item => Array.isArray(item) && item[1] === promptId)
          const pendingOurs = pending.some(item => Array.isArray(item) && item[1] === promptId)
          if (pendingOurs && !runningOurs) {
            await comfyJson('/queue', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ delete: [promptId] }),
            })
            return 'deleted'
          }
          if (runningOurs) {
            await comfyJson('/interrupt', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: '{}',
            })
            return 'interrupted'
          }
          return 'not-queued'
        } catch (error) {
          return 'failed:' + String(error?.message ?? error).slice(0, 160)
        }
      })()
    }

    function cancelJob(id) {
      const job = getJob(String(id || ''))
      if (!job) return null
      if (['done', 'failed', 'cancelled'].includes(job.state)) return publicJob(job)
      if (job.backend !== 'comfyui' && job.state === 'pending' && job.requestStarted !== true) {
        for (let i = imageQueue.length - 1; i >= 0; i--) if (imageQueue[i].job.id === job.id) imageQueue.splice(i, 1)
        job.controller?.abort(new Error('用户取消排队中的图片'))
        job.state = 'cancelled'
        job.requestMayHaveSucceeded = false
        job.error = '已取消；图片仍在本地排队中时没有提交到平台'
        persistJobs()
        return publicJob(job)
      }
      const requestStarted = job.requestStarted === true
      job.controller?.abort(new Error('用户停止此图片的本地等待'))
      job.state = 'cancelled'
      if (job.backend === 'comfyui') {
        // 先在本地停掉追踪，再去 ComfyUI 撤任务；结果异步写回 job.error，前端轮询就能看到
        job.cancelMayHaveContinued = true
        job.error = '已取消；正在撤销 ComfyUI 任务…'
        comfyCancelJob(job).then(result => {
          job.comfyCancel = result
          if (result === 'deleted') { job.cancelMayHaveContinued = false; job.error = '已从 ComfyUI 队列中删除' }
          else if (result === 'interrupted') { job.cancelMayHaveContinued = false; job.error = '已中断 ComfyUI 正在执行的任务' }
          else if (result === 'not-queued') { job.cancelMayHaveContinued = true; job.error = 'ComfyUI 队列里已找不到这个任务（可能刚好跑完）' }
          else if (result === 'skipped') { job.cancelMayHaveContinued = false; job.error = '已取消；任务还没提交到 ComfyUI' }
          else { job.cancelMayHaveContinued = true; job.error = '本地已停止追踪；撤销 ComfyUI 任务失败：' + String(result).replace(/^failed:/, '') }
          persistJobs()
        }).catch(() => {})
      } else {
        job.cancelMayHaveContinued = requestStarted
        job.error = requestStarted
          ? '本地已停止等待；平台请求可能已提交，仍可能继续生成并产生费用'
          : '已取消'
      }
      persistJobs()
      return publicJob(job)
    }

    // ---- 生图规划：agent 生图 ----
    // 规划默认跟随 Tavern 的「默认后台模型」（和 MVU 结算共用一套配置）；
    // 控制台里填了 provider/model 就用填的那个。
    //
    // 这里以前是直接读 data/tavern-settings.json 里的 defaultBackgroundModel。
    // 现在走官方接口 tavern.backgroundModel({ gameId }) —— 不碰 Tavern 的数据文件，
    // Tavern 以后调整存储结构也不会影响这里。
    async function backgroundModel(gameId) {
      const id = String(gameId ?? '').trim()
      if (!id) return null
      if (!deps.tavern || typeof deps.tavern.backgroundModel !== 'function') return null
      try {
        const picked = await deps.tavern.backgroundModel({ gameId: id })
        if (picked && picked.provider && picked.model) {
          // Tavern 3.0（插件接口第 3 版）起还会给出这局设置的后台推理强度；旧版没有这个字段。
          const effort = typeof picked.reasoningEffort === 'string' ? picked.reasoningEffort.trim() : ''
          return { provider: String(picked.provider), model: String(picked.model), ...(effort ? { reasoningEffort: effort } : {}), source: 'tavern' }
        }
      } catch { /* 拿不到就当没有，让调用方去用插件自己配的模型 */ }
      return null
    }
    /**
     * 规划用的推理强度：插件里单独设置了就用插件的；没设置、并且模型也跟随 Tavern 后台模型时，
     * 沿用这局 Tavern 设置的后台推理强度（推理强度的取值和模型绑定，换了模型就不能沿用）。
     */
    const plannerEffortFor = fallback => String(config.plannerEffort || (!config.plannerModel && fallback?.reasoningEffort) || '') || undefined

    // ---- 当前会话用的是哪张卡（角色可以按卡过滤）----
    //
    // 这里以前是遍历 data/resources/.tavern/sessions/*/context.json 去找卡。
    // 现在只用官方接口给的东西：onTurnSettled / getTurn 的回调里本来就带
    // card: { id, name }，每轮结算时顺手记下来就够了 —— 每一轮都会刷新它，
    // 所以「当前卡」总是跟着最新一轮走，不用自己去翻别人的会话目录。
    const cardCache = new Map()   // gameId → { path, name }
    const lastTurn = new Map()    // gameId → 最近一轮的轮次号
    // 最近真正跑过一轮的会话。面板从设置页打开时拿不到当前会话 id，
    // 靠这个兜底 —— 不然「变量状态」永远是「还没识别到」。
    let lastActiveGameId = ''

    /** 记住一轮的卡与轮次（tavern-bridge 在每轮结算时调用）。 */
    function rememberTurn(gameId, turn, card) {
      const id = String(gameId ?? '').trim()
      if (!id) return
      lastActiveGameId = id
      const t = Number(turn)
      if (Number.isSafeInteger(t) && t > 0) lastTurn.set(id, t)
      if (card && (card.id || card.name)) {
        cardCache.set(id, { path: String(card.id ?? ''), name: String(card.name ?? '') })
      }
      // 只留最近的会话，换卡很频繁时不会一直涨
      if (cardCache.size > 30) {
        for (const k of cardCache.keys()) { cardCache.delete(k); if (cardCache.size <= 20) break }
      }
    }
    // 挂到 deps 上再给外面用：installTavernBridge 是在 createRuntime **之外**装配的
    // （ctx.inject 的回调里），那边直接引用这个函数会是 ReferenceError，而且会被
    // bridge 的 try/catch 静默吞掉 —— 表现成「功能不工作但没有任何报错」。
    deps.rememberTurn = rememberTurn

    /** Timeline events invalidate stale card/turn observations; a supplied turn is the only safe new anchor. */
    function rememberTimeline(event) {
      const id = String(event?.gameId ?? '').trim()
      if (!id) return
      cardCache.delete(id)
      lastTurn.delete(id)
      const turn = Number(event?.turn)
      if (Number.isSafeInteger(turn) && turn > 0) lastTurn.set(id, turn)
    }
    deps.rememberTimeline = rememberTimeline

    /** 拿这一轮（不传就用最近一轮）的卡；只认官方接口，拿不到就返回 null。 */
    async function currentCard(sessionId, turn) {
      const id = String(sessionId ?? '').trim()
      if (!id) return null
      const want = Number(turn)
      const known = lastTurn.get(id)
      // 没要求换一轮时，缓存就够用（省掉一次 getTurn）
      if (!(Number.isSafeInteger(want) && want > 0 && want !== known)) {
        const cached = cardCache.get(id)
        if (cached) return cached
      }
      const target = (Number.isSafeInteger(want) && want > 0) ? want : known
      if (target && deps.tavern && typeof deps.tavern.getTurn === 'function') {
        try {
          const snapshot = await deps.tavern.getTurn({ gameId: id, turn: target })
          if (snapshot?.card && (snapshot.card.id || snapshot.card.name)) {
            const found = { path: String(snapshot.card.id ?? ''), name: String(snapshot.card.name ?? '') }
            cardCache.set(id, found)
            return found
          }
        } catch { /* 这一轮拿不到就退回缓存 */ }
      }
      return cardCache.get(id) ?? null
    }

    /**
     * 四处「按卡筛人」的统一入口（2.10.0）：名单优先，名单没有才看卡。
     *
     * 名单 = 这一层公共文件里露过面的人，跟卡无关。这是「人物库解绑卡」的关键一步：
     * 角色在哪张卡出现由剧情决定，不由 `cards` 字段决定。
     * 名单读不到（没装视觉小说 / 还没打开过这一层）就照旧按卡筛，行为退回 2.9.x。
     */
    async function scopeForTurn(defs, { gameId, turn, card, logger } = {}) {
      let names = null
      try {
        names = await stagePeopleOf(gameId, turn)
      } catch {
        names = null
      }
      // 主角一起带出来：下游要把他从「待建档」里排除（正文不写主角长相，逼模型写就是编）。
      let player = ''
      try {
        player = await stagePlayerOf(gameId, turn)
      } catch {
        player = ''
      }
      // 先把本局档案并进来，再按名单筛。**顺序不能反**：先筛再并，
      // 「本局新建、但不在全局库」的人会被筛掉 —— 那正好是这一局的主角和新面孔。
      // 合并规则是全局库优先、同名以全局库为准，绝不改用户手填的那些。
      let merged = defs
      try {
        const book = await readCastBook(DEFS_DIR, gameId)
        if (book.characters.length) merged = mergeCastBooks(defs, book, { sameName })
      } catch {
        merged = defs
      }
      const scoped = scopeByCast(merged, { card, names, logger })
      return player ? { ...scoped, player } : scoped
    }

    /**
     * 当前卡的设定 + 这一轮真正绑定的世界书条目 —— 走 Tavern 官方接口。
     *
     * 这里以前是自己读卡文件（readCardData）+ 拿正文去**猜**哪几条世界书该命中
     * （关键词包含 + 常驻标记），还要自己剥托管格式的两层包装。
     * 现在交给 tavern.getCardContext({ gameId, turn })：
     *   · description / personality / scenario 已经做过度宏投影
     *   · lore 是 Tavern 自己按这一轮算出来的绑定结果
     * 比插件手写的关键词匹配准，而且不碰用户的任何卡片文件。
     *
     * 拿不到轮次（比如刚从控制台点进来、这一局还没聊过）就返回 null。
     */
    async function cardContextRaw(sessionId, turn) {
      const id = String(sessionId ?? '').trim()
      if (!id || !deps.tavern || typeof deps.tavern.getCardContext !== 'function') return null
      const want = Number(turn)
      const target = (Number.isSafeInteger(want) && want > 0) ? want : lastTurn.get(id)
      if (!target) return null
      try { return await deps.tavern.getCardContext({ gameId: id, turn: target }) } catch { return null }
    }

    // 世界书的写操作排队执行：调试时每次按键都会触发保存，串起来就不会互相 rename 撞车
    let worldbookWriteChain = Promise.resolve()
    function queueWorldbookWrite(task) {
      const next = worldbookWriteChain.then(task, task)
      worldbookWriteChain = next.catch(() => {})
      return next
    }

    /** 读世界书文件（保留 enabled 标记），返回 { name, entries }。 */
    async function loadWorldbook() {
      let raw = await readUserJson(WORLD_BOOK_PATH, WORLD_BOOK_LEGACY_PATH, null)
      // 首次运行：worldbook.json 是使用者自己的数据，不进公开仓库。
      // 仓库另外带了一份「通用生图规则」当种子 —— 只在 worldbook.json
      // 不存在时生成一次，之后永不覆盖（用户改过的条目必须原样留住）。
      if (!raw) {
        const seed = await readJson(join(ROOT, '世界书-通用生图规则.json'), null)
        const seeded = seed ? normalizeWorldbook(seed) : null
        if (seeded && seeded.entries.length) {
          raw = seeded
          try {
            await writeJsonSafe(WORLD_BOOK_PATH, seeded, BACKUP_DIR)
            logger.info?.('dsh-tavern-image: 首次运行，已用通用规则生成默认世界书（' + seeded.entries.length + ' 条）')
          } catch (error) {
            logger.warn?.('dsh-tavern-image: 默认世界书落盘失败 ' + (error?.message ?? error))
          }
        }
      }
      const norm = raw ? normalizeWorldbook(raw) : null
      return norm ?? { name: '生图世界书', entries: [] }
    }

    // ---- 世界书库 ----
    // worldbooks/ 里并存多本世界书，worldbook.json 永远是「当前在用」的那本。
    // 切换 = 备份当前 → 把库里的文件写回 worldbook.json，所有既有读写路径都不用改。
    // 目录本身在数据目录里（1.0.0 搬的）；老位置还有书时只读兜底，写入一律去新位置。
    const WORLDBOOK_LIB_DIR = WORLD_BOOK_LIB_DIR
    /** 名字 → 安全的文件名（去路径分隔符，避免跳出目录）。 */
    function libFileName(name) {
      let base = String(name ?? '').trim().replace(/[\\/:*?"<>|\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
      if (base.toLowerCase().endsWith('.json')) base = base.slice(0, -5).trim()
      return (base || '未命名世界书') + '.json'
    }
    /** 列出书库里所有世界书，按修改时间倒序。新位置没有书时看一眼老位置（搬家失败时的兜底）。 */
    async function listWorldbookLibrary() {
      const sources = [WORLD_BOOK_LIB_DIR]
      if (WORLD_BOOK_LIB_DIR !== WORLD_BOOK_LIB_LEGACY_DIR && existsSync(WORLD_BOOK_LIB_LEGACY_DIR)) sources.push(WORLD_BOOK_LIB_LEGACY_DIR)
      const seen = new Set()
      const candidates = []
      for (const dir of sources) {
        let files = []
        try { files = await readdir(dir) } catch { continue }
        for (const file of files) {
          if (!file.toLowerCase().endsWith('.json') || seen.has(file)) continue
          seen.add(file)
          candidates.push(join(dir, file))
        }
      }
      if (!candidates.length) return []
      const items = []
      for (const full of candidates) {
        const file = basename(full)
        try {
          const raw = await readJson(full, null)
          const norm = raw ? normalizeWorldbook(raw) : null
          const info = await stat(full).catch(() => null)
          items.push({
            file,
            name: String(norm?.name || raw?.name || file.replace(/\.json$/i, '')),
            note: String(raw?.note ?? ''),
            entryCount: norm?.entries.length ?? 0,
            updatedAt: info?.mtimeMs ?? 0,
          })
        } catch { /* 坏文件跳过，不让一本坏书挡住整个列表 */ }
      }
      items.sort((a, b) => b.updatedAt - a.updatedAt)
      return items
    }

    let worldbookCache = null
    let lastPlannerContext = null
    // 最近一次真正发给规划模型的完整提示词（system + user），控制台「生图规划」里可以展开查看
    let lastPlannerPrompt = null
let lastPlannerReply = null
    async function worldbook() {
      if (!worldbookCache) {
        const wb = await loadWorldbook()
        // 统一成 worldbookEntries 的形状（index / comment / content / length）
        worldbookCache = wb.entries.map((e, index) => ({
          index, comment: e.comment, content: e.content, length: e.content.length,
          enabled: e.enabled !== false,
          ...normalizeEntryActivation(e),
        }))
      }
      return worldbookCache
    }

    const plansByMessage = new Map()
    // 计划落盘：重启 DSH 之后已经生成过的插图位置还能恢复
    try {
      const saved = await readUserJson(PLANS_PATH, PLANS_LEGACY_PATH, null)
      if (saved && typeof saved === 'object') {
        for (const [key, value] of Object.entries(saved)) plansByMessage.set(key, value)
        logger.info?.('dsh-tavern-image: 恢复了 ' + plansByMessage.size + ' 条插图计划')
      }
    } catch { /* 读不到就当没有 */ }
    // 串行写盘：写完一条再写下一条，进程退出前也能落住（之前用 setTimeout 延迟写，结果文件根本没生成）
    let plansWriteChain = Promise.resolve()
    let plansDirty = false
    function persistPlans() {
      plansDirty = true
      plansWriteChain = plansWriteChain.then(async () => {
        if (!plansDirty) return
        plansDirty = false
        try {
          const entries = [...plansByMessage.entries()]
            // 「这一轮不配图」「规划报错」也要留着：不然面板和计划查询里看不到任何痕迹，
            // 只会表现成「玩了但什么都没发生」。
            .filter(([, value]) => value && (Array.isArray(value.plans) || value.skipped || value.error || value.reason))
            .slice(-80)
          await writeJsonAtomic(PLANS_PATH, Object.fromEntries(entries))
          logger.info?.('dsh-tavern-image: 插图计划已落盘（' + entries.length + ' 条）')
        } catch (error) {
          logger.warn?.('dsh-tavern-image: 插图计划落盘失败 ' + (error?.message ?? error))
        }
      })
      return plansWriteChain
    }

    // ---- 后台任务表：让界面看得见"正在后台跑什么"，并且能取消 ----
    // 浏览器半边发回来的执行报告（诊断用：前端到底跑没跑、错在哪）
    const clientReports = []
    // 高频上报（每条消息渲染都会来一次）不写日志，只在有意义的阶段写
    const QUIET_STAGES = new Set(['renderer-takeover', 'host-plans-query', 'bundle-evaluated', 'seat-registered'])
    function addClientReport(entry) {
      const stage = String(entry?.stage ?? '')
      const isFail = /-fail$/.test(stage)
      clientReports.push(entry)
      if (clientReports.length > 80) clientReports.shift()
      // 失败类永远写日志（不受高频静音影响，也不怕被 80 条上限挤掉）
      if (isFail) {
        logger.warn?.('dsh-tavern-image: [client-fail] ' + stage + ' ' + JSON.stringify(entry.data ?? {}).slice(0, 900))
        return
      }
      if (QUIET_STAGES.has(stage)) return
      logger.info?.('dsh-tavern-image: [client] ' + stage + ' ' + JSON.stringify(entry.data ?? {}).slice(0, 400))
    }

    const tasks = new Map()
    function beginTask(kind, label) {
      const task = { id: randomUUID(), kind, label, startedAt: Date.now(), state: 'running', controller: new AbortController() }
      tasks.set(task.id, task)
      if (tasks.size > 40) {
        for (const [id, item] of tasks) {
          if (tasks.size <= 40) break
          if (item.state !== 'running') tasks.delete(id)
        }
      }
      return task
    }
    function finishTask(task, error) {
      if (task.state === 'cancelled') return
      task.state = error ? 'failed' : 'done'
      task.error = error ? String(error?.message ?? error) : ''
      task.finishedAt = Date.now()
    }
    function cancelTask(id) {
      const task = tasks.get(String(id))
      if (!task || task.state !== 'running') return false
      task.state = 'cancelled'
      task.error = '已取消'
      task.finishedAt = Date.now()
      try { task.controller.abort(new Error('用户取消')) } catch {}
      return true
    }
    function publicTasks() {
      return [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 20).map(task => ({
        id: task.id, kind: task.kind, label: task.label, state: task.state,
        startedAt: task.startedAt, finishedAt: task.finishedAt ?? null, error: task.error ?? '',
      }))
    }

    async function planMessage({ text, messageId, turn, textVersion, count, sessionId, manual, force, smartSelection, imageGeneration = true, characterUpdates = false, historySnapshot, signal, onPlan, reusePlan, cardVars }) {
      signal?.throwIfAborted()
      if (config.plannerEnabled === false && !manual && !characterUpdates) throw new Error('生图规划没打开（控制台 → 高级设置）')
      if (!deps.llm) throw new Error('当前 DSH 没有 llm 服务，无法做生图规划')
      const fallback = await backgroundModel(sessionId)
      const provider = config.plannerProvider || fallback?.provider || ''
      const model = config.plannerModel || fallback?.model || ''
      const plannerEffort = plannerEffortFor(fallback)
      if (!provider || !model) throw new Error('规划用的模型没定：Tavern 设置里的「默认后台模型」是空的，或者在本插件设置里单独指定一个')
      const body = String(text ?? '').trim()
      if (!body) {
        // 区分两种「没正文」：① 这一轮确实没写东西；② 宿主给的轮次号在存档里根本不存在。
        // ② 是酒馆宿主的轮次映射问题 —— 有回退历史的对话里，宿主在没有 regeneratedDshTurns
        // 映射时会直接把 DSH 轮次当成酒馆轮次（message-frame.js tavernStoryTurnForDshTurn），
        // 于是界面上的层号和存档里的轮次对不上。报「正文是空的」会把人误导到正文上去。
        const target = Number(turn)
        if (Number.isSafeInteger(target) && target > 0 && sessionId
          && deps.tavern && typeof deps.tavern.getTurn === 'function') {
          let snapshot = null
          try { snapshot = await deps.tavern.getTurn({ gameId: String(sessionId), turn: target }) } catch { snapshot = null }
          if (!snapshot) {
            throw new Error(
              '第 ' + target + ' 层在存档里不存在，所以取不到正文。'
              + '这一局有回退过的历史，酒馆的层号已经和存档里的轮次对不上'
              + '（宿主把 DSH 轮次当成了酒馆轮次），界面显示的数字不能直接拿去查。'
              + '建议新开一局；或先在「变量状态」里看当前真实轮次。'
            )
          }
        }
        throw new Error('正文是空的')
      }
      // 变量（MVU 结算后的状态）：调用方没给就自己补一次。
      // 自动配图和手动配图都直接传进来，工具与控制台预览走这条路补。
      if (!cardVars && deps.tavern && typeof deps.tavern.getTurn === 'function' && sessionId) {
        const target = Number(turn)
        if (Number.isSafeInteger(target) && target > 0) {
          try {
            const snapshot = await deps.tavern.getTurn({ gameId: String(sessionId), turn: target })
            if (snapshot?.variables) cardVars = snapshot.variables
          } catch { /* 拿不到就当没有变量，规划照旧 */ }
        }
      }

      // 同一段正文只规划一次：宿主的 onTurnSettled 桥和前端的兜底规划可能对同一轮各来一次，
      // 不去重就会出两批图。手动生图（manual/force）和角色更新不参与去重。
      if (!manual && !force && !characterUpdates && String(sessionId ?? '')) {
        const hash = textHash(body)
        for (const value of plansByMessage.values()) {
          if (!value || value.error || value.textHash !== hash) continue
          if (String(value.sessionId ?? '') !== String(sessionId ?? '')) continue
          if (!(value.plans ?? []).length) continue
          logger.info?.('dsh-tavern-image: 这段正文已经规划过，直接复用（' + String(value.origin ?? '?') + '）')
          return Object.assign({}, value, { reused: true })
        }
      }

      const entries = await worldbook()
      const card = await currentCard(sessionId, turn)
      const timelineDefinitions = applyCharacterSnapshot(definitions, historySnapshot)
      let visualSnapshot = historySnapshot ?? emptyCharacterSnapshot()
      const scoped = await scopeForTurn(timelineDefinitions, { gameId: sessionId, turn, card, logger })
      // 世界书条目的 backends 里可以写 tags / natural / mixed，按默认工作流的写法只给规划看对应的规则。
      const plannerWorkflow = styleWorkflow()
      const plannerMode = resolvePromptMode(config, promptBackendContext(config, plannerWorkflow))
      const plannerContext = selectPlannerContext({
        entries, selected: config.plannerEntries, text: body, definitions: scoped,
        backend: config.imageBackend, promptMode: plannerMode, characterUpdates,
      })
      const roster = characterRoster(plannerContext.definitions, { fullTraits: characterUpdates, text: body })
      const want = imageGeneration ? Math.max(1, Math.min(8, Number(count) || config.plannerCount || 3)) : 0
      const smart = Boolean(imageGeneration && smartSelection && !force)
      // 生图只依赖两样：正文本身，和「生成图片的世界书」+ 人物库。
      // 卡片自己的世界书是给叙事用的（NPC生成/宗门生成那类规则），掺进画面提示词只会带偏。
      const guidanceWorkflow = config.imageBackend === 'comfyui' && config.comfyMode !== 'simple'
        ? usable().find(item => item.id === config.defaultWorkflow)
        : null
      const guidanceBackend = promptBackendContext(config, guidanceWorkflow)
      const guidance = getPromptGuidance(config, guidanceBackend)
      // 告诉规划模型「这张图到底会按什么尺寸出」：它写的 <size> 会被 applySize 拿去改工作流，
      // 两边不一致的话，规划里显示 512x768、实际工作流却是 832x1216（或者反过来把工作流改小）。
      const sizeHint = (() => {
        const own = config.sizes?.[config.imageSize] ?? workflowSizeOf(plannerWorkflow || guidanceWorkflow)
        if (own && own.width && own.height) {
          return `画面分辨率：这条工作流出 ${own.width}x${own.height}，<size> 就写 ${own.width}x${own.height}，不要自己另挑尺寸。`
        }
        const table = Object.entries(config.sizes ?? {}).map(([k, v]) => `${k}=${v.width}x${v.height}`).join('、')
        return table ? `画面分辨率可选：${table}；<size> 从这里挑一个。` : ''
      })()
      // 本轮变量状态（谁在场、穿什么、在哪儿）。变量是这一轮结算后的，
      // 正好对应「正文写完那一刻」的状态，配图要的就是这个。
      // 认不出结构的卡会退回全量截断，不会报错；也可以在设置里关掉。
      const stateBase = config.cardStateEnabled === false
        ? ''
        : buildCardState(cardVars?.stat_data ?? cardVars, { maxChars: config.cardStateMaxChars })
      // 这一层「第几句有谁」：视觉小说算好放在 data/cast-turns/ 的公共名单。
      // 读不到就是空串（没装视觉小说、还没打开过这一层），行为完全同以前。
      const stageText = config.cardStateEnabled === false ? '' : await stageBrief(sessionId, turn)
      const cardState = [stateBase, stageText].filter(Boolean).join('\n\n')
      const system = buildPlannerSystem({
        rules: plannerContext.staticRules, dynamicRules: plannerContext.dynamicRules,
        roster, rosterIndex: plannerContext.rosterIndex, count: want,
        extra: [config.plannerExtra, sizeHint, guidance].filter(Boolean).join('\n\n'),
        cardState,
        smartSelection: smart, characterUpdates, force: Boolean(force || manual),
        // 设置里那张「槽位 → 值」的表，交给提示词；没配就一个字不提。
        slots: (config.customSlots ?? []),
      })
      const contextBoundary = system.indexOf('\n\n<本轮上下文>\n')
      lastPlannerPrompt = {
        at: Date.now(),
        turn: Number(turn) || null,
        messageId: String(messageId ?? ''),
        provider, model,
        count: want,
        smartSelection: smart,
        characterUpdates: Boolean(characterUpdates),
        user: body,
        system,
      }
      lastPlannerContext = {
        ...plannerContext.diagnostics, at: Date.now(), turn: Number(turn) || null,
        messageId: String(messageId ?? ''), backend: config.imageBackend,
        staticChars: contextBoundary < 0 ? system.length : contextBoundary,
        dynamicChars: contextBoundary < 0 ? 0 : system.length - contextBoundary,
        bodyChars: body.length,
      }
      const traceId = imageGeneration ? diag.begin({ kind: 'planMessage', messageId: String(messageId ?? ''), turn: Number(turn) || null, textVersion: String(textVersion ?? ''), manual: Boolean(manual), force: Boolean(force), smart, characterUpdates: Boolean(characterUpdates), reusePlan: Boolean(reusePlan) }) : null
      let traceImageIndex = 0
      if (traceId) {
        const T = diag.text
        diag.record(traceId, 'planner-input', { body: T(body), card: card?.name ?? null, historySnapshotTurn: historySnapshot?.turn ?? null, config: { promptMode: config.promptMode, traitMode: config.traitMode, negativeMode: config.negativeMode, injectWeight: config.injectWeight, weightMode: config.weightMode, imageBackend: config.imageBackend, comfyMode: config.comfyMode, defaultWorkflow: config.defaultWorkflow, imageSize: config.imageSize, sizes: config.sizes, activePromptPreset: config.activePromptPreset, artistPosition: config.artistPosition } })
        diag.record(traceId, 'planner-context', { diagnostics: plannerContext.diagnostics, scopedCharacterIds: scoped.characters.map(c => String(c.id ?? '')), roster: T(roster), rosterIndex: T(plannerContext.rosterIndex) })
        diag.record(traceId, 'planner-request', { layer: 'llm.stream arguments (not provider HTTP body)', provider, model, reasoningEffort: plannerEffort ?? null, temperature: Number(config.plannerTemperature) || 1, maxTokens: 12000, system: T(system), user: T(body) })
      }

      const task = beginTask('规划', imageGeneration ? '正文配图 · 最多 ' + want + ' 张' : '角色视觉历史更新')
      const abort = () => task.controller.abort(signal.reason)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      const started = Date.now()
      logger.info?.('dsh-tavern-image: 开始规划（' + provider + '/' + model + (config.plannerProvider ? '，插件指定' : '，跟随 Tavern 后台模型') + '，固定上下文 ' + lastPlannerContext.staticChars + ' 字，动态上下文 ' + lastPlannerContext.dynamicChars + ' 字）')
      const plans = []
      const manualBatch = manual ? randomUUID() : ''
      const seen = new Set()
      const seenPrompts = new Set()
      let newFacesSaved = false
      /**
       * 把规划顺手给出的新面孔外貌写进**本局档案**。
       *
       * 只写 `data/cast-profiles/<局号>.json`，**一个字都不碰全局人物库** ——
       * 否则 A 卡跑出来的路人会污染 B 卡。
       * 写盘失败、JSON 坏掉、模型没输出这一段：都只影响「这个人下次长得一样」，
       * 绝不影响这一轮出图，所以全程不抛错。
       */
      const applyNewFacesBlock = source => {
        if (newFacesSaved) return
        const parsedFaces = parseNewFaces(source)
        if (!parsedFaces.present) return
        newFacesSaved = true
        if (!parsedFaces.valid) {
          logger.info?.('dsh-tavern-image: 新面孔建档块不是合法 JSON，这一轮他们按正文画')
          return
        }
        if (!parsedFaces.faces.length) return
        void (async () => {
          try {
            const book = await readCastBook(DEFS_DIR, sessionId)
            const result = applyNewFaces(book, parsedFaces.faces, {
              turn, card: card?.path || '', sameName,
            })
            if (!result.added.length && !result.updated.length) return
            const saved = await writeCastBook(DEFS_DIR, sessionId, result.book)
            if (!saved.ok) {
              logger.info?.('dsh-tavern-image: 本局档案写不进去（' + saved.error + '），这一轮照正文画')
              return
            }
            const bits = []
            if (result.added.length) bits.push('新建 ' + result.added.join('、'))
            if (result.updated.length) bits.push('按正文改了 ' + result.updated.join('、'))
            logger.info?.('dsh-tavern-image: 本局档案已更新（' + bits.join('；') + '）')
          } catch (error) {
            logger.info?.('dsh-tavern-image: 本局建档失败（' + String(error?.message ?? error) + '），不影响出图')
          }
        })()
      }

      let submitChain = Promise.resolve()
      let submitError = null
      let streamed = ''
      let streamDecision = ''
      let decisionFrozen = false
      let streamConflict = null
      let submissionStopped = false
      let historyWarning = ''
      let storyApplied = !characterUpdates
      const applyStoryBlock = source => {
        const parsedStory = parsePlannerDecision(source)
        if (!parsedStory.characterUpdatesPresent) return false
        storyApplied = true
        if (!parsedStory.characterUpdatesValid) {
          historyWarning = '角色更新 JSON 无法解析；本轮沿用之前的外貌快照'
          visualSnapshot = { ...visualSnapshot, warning: historyWarning }
        } else {
          try {
            const merged = mergeCharacterUpdates(visualSnapshot, scoped, parsedStory.characterUpdates, { turn, textVersion, at: Date.now() })
            visualSnapshot = boundCharacterSnapshot({ ...merged.snapshot, gameId: String(sessionId ?? ''), turn: Number(turn) || 0, textVersion: String(textVersion ?? '') })
          } catch (error) {
            historyWarning = String(error?.message ?? error)
            visualSnapshot = { ...visualSnapshot, warning: historyWarning }
            try { visualSnapshot = boundCharacterSnapshot({ ...visualSnapshot, gameId: String(sessionId ?? ''), turn: Number(turn) || 0, textVersion: String(textVersion ?? '') }) } catch {}
          }
          const updated = applyCharacterSnapshot(definitions, visualSnapshot)
          scoped.characters = updated.characters.filter(character => usableOnCard(character, card))
        }
        return true
      }
      // 规划解析要知道「这一轮允许哪些槽位名」：设置里的通用槽位 + 工作流槽位表的并集。
      // 只用来从模型输出里认名字，认不出的名字一律丢掉（模型爱把「画师: xxx」也写成一行）。
      const slotNamesForPlan = () => {
        const names = new Set()
        for (const item of config.customSlots ?? []) {
          if (item?.enabled === false) continue
          const name = String(item?.name ?? '').trim()
          if (name) names.add(name)
        }
        for (const wf of workflows ?? []) {
          for (const slot of wf?.slots ?? []) {
            const name = String(slot?.slot ?? '').trim()
            if (name) names.add(name)
          }
        }
        return [...names]
      }
      const streamImagesReadyForHistory = () => {
        if (!characterUpdates) return parseImagePlan(streamed, plannerSlotNames)
        const historyEnd = streamed.toLowerCase().indexOf('</character_updates>')
        if (historyEnd < 0) return []
        return [...streamed.matchAll(/<image\b[^>]*>[\s\S]*?<\/image>/gi)]
          .filter(match => match.index > historyEnd)
          .flatMap(match => parseImagePlan(match[0], plannerSlotNames))
      }
      // 只提交已经闭合的 <image> 块；提交仍排队，ComfyUI 保持自己的 GPU 执行队列。
      // 第一张可以在模型继续规划后续画面时开画，无需等整份规划结束。
      const submitImages = images => {
        for (const image of images) {
          if (!imageGeneration || submissionStopped) continue
          if (smart && (streamDecision !== 'draw' || !decisionFrozen || streamConflict)) continue
          if (!image.mount || !body.includes(image.mount) || !String(image.prompts ?? '').trim()) continue
          const identity = JSON.stringify([image.mount, image.prompts])
          const promptIdentity = String(image.prompts).replace(/\s+/g, ' ').trim().toLowerCase()
          if (seen.has(identity) || seenPrompts.has(promptIdentity) || seen.size >= want) continue
          seen.add(identity)
          seenPrompts.add(promptIdentity)
          submitChain = submitChain.then(async () => {
            task.controller.signal.throwIfAborted()
            if (submissionStopped || !imageGeneration || (smart && (!decisionFrozen || streamDecision !== 'draw' || streamConflict))) return
            const key = ('plan|' + (manualBatch ? 'manual:' + manualBatch + '|' : '') + (messageId ?? '') + '|' + image.mount + '|' + image.prompts).slice(0, 3800)
            const imageIndex = ++traceImageIndex
            const macros = traceId ? [] : null
            const expanded = expandRosterCalls(image.prompts, scoped, config.traitMode, { style: rosterStyle(config, plannerWorkflow), onMacro: macros ? entry => macros.push(entry) : null })
            const normalizedTag = normalizePrompts(expanded, scoped, { backend: config.imageBackend, style: rosterStyle(config, plannerWorkflow) })
            if (traceId) {
              const T = diag.text
              diag.record(traceId, 'image-adopted', { mount: T(image.mount), size: image.size ?? null, prompts: T(image.prompts), adoptedAtStreamChars: streamed.length }, { imageIndex })
              diag.record(traceId, 'macro-expansion', { macros: macros.map(m => ({ ...m, origins: (m.origins ?? []).map(o => ({ ...o, text: T(o.text) })) })), expanded: T(expanded), normalized: T(normalizedTag) }, { imageIndex })
            }
            const job = await startJob({
              tag: normalizedTag,
              rawTag: image.prompts, size: image.size, key, sessionId, turn, textVersion, characterSnapshot: visualSnapshot,
              // 站位跟着这一张图走：同一条消息里两张图可能有不同的人，
              // 所以不能挂在消息级别，必须挂到单张。
              cast: image.cast,
              // 通用槽位同理：同一轮里两张图的槽位值可以完全不同。
              slotValues: image.slotValues,
            }, { label: 'agent 规划', diagTrace: traceId ? { traceId, imageIndex } : null })
            if (traceId) diag.record(traceId, 'image-job', { jobId: job.id, status: job.status }, { imageIndex })
            // startJob 返回的是 publicJob，size 已经是 "896x1152" 这样的文字。
            const item = { ...image, jobId: job.id, status: job.status, sizeText: sizeLabel(job.size) }
            plans.push(item)
            onPlan?.(item)
            task.controller.signal.throwIfAborted()
          }).catch(error => { submitError ||= error })
        }
      }
      // 名单取一次就够：这一轮的自定义槽位和工作流槽位表不会中途变。
      // 必须在 runPlanner 之前声明：流式回调里会用到它，声明在后面会撞暂时性死区（模型一吐字就抛 reference error）。
      const plannerSlotNames = slotNamesForPlan()
      let result = { text: '', usage: null, failure: null }
      let failure = null
      try {
        const cached = reusePlan && !smart && !characterUpdates && messageId ? plansByMessage.get(String(messageId)) : null
        if (cached?.plans?.length && !cached.error) {
          submitImages(cached.plans)
        } else result = await runPlanner(deps.llm, {
          provider,
          model,
          reasoningEffort: plannerEffort,
          system,
          text: body,
          temperature: Number(config.plannerTemperature) || 1,
          signal: task.controller.signal,
          onDelta: delta => {
            streamed += delta
            if (characterUpdates && !storyApplied && /<\/character_updates>/i.test(streamed)) applyStoryBlock(streamed)
            if (smart) {
              const starts = [...streamed.matchAll(/<decision\b/gi)]
              const decisions = [...streamed.matchAll(/<decision\b[^>]*>([\s\S]*?)<\/decision>/gi)]
              const reasonStarts = [...streamed.matchAll(/<reason\b/gi)]
              const reasons = [...streamed.matchAll(/<reason\b[^>]*>[\s\S]*?<\/reason>/gi)]
              const updateStarts = [...streamed.matchAll(/<character_updates\b/gi)]
              const updates = [...streamed.matchAll(/<character_updates\b[^>]*>[\s\S]*?<\/character_updates>/gi)]
              const current = parsePlannerDecision(streamed)
              if (starts.length > 1 || reasonStarts.length > 1 || updateStarts.length > 1) {
                streamConflict ||= new Error('智能配图出现重复或矛盾的决定；已停止后续提交')
                submissionStopped = true
              }
              const firstImage = /<image\b/i.exec(streamed)
              const choiceIndex = decisions[0]?.index ?? -1
              const choiceEnd = decisions[0] ? decisions[0].index + decisions[0][0].length : -1
              const reasonIndex = reasons[0]?.index ?? -1
              const reasonEnd = reasons[0] ? reasons[0].index + reasons[0][0].length : -1
              const updateEnd = updates[0] ? updates[0].index + updates[0][0].length : -1
              if (!decisionFrozen && !streamConflict && decisions.length === 1 && reasons.length === 1 && current.decision && current.reason
                && (!characterUpdates || (updates.length === 1 && storyApplied && updateEnd <= choiceIndex))
                && choiceEnd <= reasonIndex
                && (!firstImage || reasonEnd <= firstImage.index)) {
                decisionFrozen = true
                streamDecision = current.decision
              }
              if (decisionFrozen && !streamConflict && streamDecision === 'draw') submitImages(streamImagesReadyForHistory())
            } else if ((!characterUpdates || storyApplied)) submitImages(parseImagePlan(streamed, plannerSlotNames))
          },
        })
      } catch (error) {
        failure = error
        submissionStopped = true
      }
      const plannerOutput = result.text || streamed
      if (traceId) diag.record(traceId, 'planner-response', { raw: diag.text(plannerOutput), streamedChars: streamed.length, resultTextChars: String(result.text ?? '').length, usage: result.usage ?? null, failure: result.failure ?? null, error: failure ? String(failure?.message ?? failure) : null, complete: !failure && !result.failure })
      const parsed = parsePlannerDecision(plannerOutput)
      if (characterUpdates && !storyApplied) {
        if (parsed.characterUpdatesPresent) applyStoryBlock(result.text || streamed)
        else {
          storyApplied = true
          historyWarning = '规划结果缺少角色更新块；本轮沿用之前的外貌快照'
          visualSnapshot = { ...visualSnapshot, warning: historyWarning }
        }
      }
      let skipped = false
      if (smart && !['draw', 'skip'].includes(parsed.decision)) failure ||= new Error('规划结果缺少明确的 draw/skip 决定')
      const plannedImages = parseImagePlan(plannerOutput, plannerSlotNames)
      if (smart) {
        const output = String(plannerOutput ?? '')
        const decisions = [...output.matchAll(/<decision\b[^>]*>[\s\S]*?<\/decision>/gi)]
        const reasons = [...output.matchAll(/<reason\b[^>]*>[\s\S]*?<\/reason>/gi)]
        const updates = [...output.matchAll(/<character_updates\b[^>]*>[\s\S]*?<\/character_updates>/gi)]
        const imageStarts = [...output.matchAll(/<image\b/gi)]
        const imageBlocks = [...output.matchAll(/<image\b[^>]*>[\s\S]*?<\/image>/gi)]
        const decisionEnd = decisions[0] ? decisions[0].index + decisions[0][0].length : -1
        const reasonEnd = reasons[0] ? reasons[0].index + reasons[0][0].length : -1
        if (decisions.length !== 1 || reasons.length !== 1 || (characterUpdates && updates.length !== 1)
          || decisions[0]?.index >= reasons[0]?.index
          || (characterUpdates && updates[0]?.index + updates[0]?.[0].length > decisions[0]?.index)
          || (imageStarts.length !== imageBlocks.length)
          || imageStarts.some(match => match.index < reasonEnd)) {
          failure ||= new Error('智能配图输出标签顺序或完整性无效；没有提交违反协议的新图片')
          submissionStopped = true
        }
      }
      if (smart && !parsed.reason) failure ||= new Error('智能配图决定必须说明原因')
      if (smart && parsed.decision === 'skip' && plannedImages.length) failure ||= new Error('skip 决定与 image 块冲突，未提交图片')
      if (smart && parsed.decision === 'draw' && !plannedImages.length) failure ||= new Error(truncationReason(plannerOutput, '选择配图后没有返回可用的 <image> 块'))
      if (smart) {
        failure ||= streamConflict
        if (failure || result.failure) submissionStopped = true
        if (!decisionFrozen && !failure && !result.failure && parsed.decision && parsed.reason && (!characterUpdates || storyApplied)) {
          decisionFrozen = true
          streamDecision = parsed.decision
        }
        if (parsed.decision === 'skip' && !failure && !result.failure && !plannedImages.length) skipped = true
        if (parsed.decision === 'draw' && decisionFrozen && !streamConflict) submitImages(plannedImages)
      } else if (imageGeneration) submitImages(plannedImages)
      await submitChain
      signal?.removeEventListener('abort', abort)
      failure ||= submitError || (result.failure ? new Error(result.failure) : null)
      if (task.controller.signal.aborted) {
        const error = task.controller.signal.reason || new Error('规划被取消')
        finishTask(task, error)
        throw error
      }
      if (imageGeneration && !skipped && !plans.length) failure ||= new Error(truncationReason(plannerOutput, '模型没有返回可用的 <image> 块'))
      if (smart && parsed.decision === 'draw' && !plans.length) failure ||= new Error(truncationReason(plannerOutput, '选择配图后没有返回可用的 <image> 块'))
      finishTask(task, failure)
      if (traceId) diag.record(traceId, 'planner-finished', { plans: plans.map(p => ({ jobId: p.jobId, status: p.status })), skipped, error: failure ? String(failure?.message ?? failure) : null })
      logger.info?.('dsh-tavern-image: 规划用了 ' + ((Date.now() - started) / 1000).toFixed(1) + 's，已提交 ' + plans.length + ' 张'
        + (result.usage ? '（token ' + result.usage.inputTokens + '+' + result.usage.outputTokens + '）' : ''))

      lastPlannerReply = {
        at: Date.now(),
        turn: Number(turn) || null,
        messageId: String(messageId ?? ''),
        sessionId: String(sessionId ?? ''),
        provider, model,
        chars: String(plannerOutput ?? '').length,
        decision: parsed.decision ?? null,
        reason: parsed.reason ?? null,
        skipped: Boolean(skipped),
        planCount: plans.length,
        error: failure ? String(failure?.message ?? failure) : null,
        // 排查用：模型这次到底写完了没有（开块数 vs 闭块数就是截断的指纹）
        streamedChars: streamed.length,
        resultTextChars: String(result.text ?? '').length,
        usage: result.usage ?? null,
        complete: !failure && !result.failure,
        resultFailure: result.failure ? String(result.failure?.message ?? result.failure).slice(0, 200) : null,
        imageOpen: (String(plannerOutput ?? '').match(/<image\b/gi) || []).length,
        imageClosed: (String(plannerOutput ?? '').match(/<\/image>/gi) || []).length,
        text: String(plannerOutput ?? ''),
      }
      const characterSnapshot = characterUpdates ? visualSnapshot : null
      const origin = manual ? 'manual' : (String(messageId ?? '').startsWith('turn-') ? 'bridge' : 'client')
      const plan = { messageId: String(messageId ?? ''), turn, at: Date.now(), plans, skipped, reason: parsed.reason, characterSnapshot, historyWarning, raw: String(result.text || streamed).slice(0, 4000), card: card?.name ?? null, sessionId: String(sessionId ?? ''), textHash: textHash(body), origin }
      if (failure) plan.error = String(failure?.message ?? failure)
      if (messageId) plansByMessage.set(String(messageId), plan)
        persistPlans()
      try { addClientReport({ at: Date.now(), stage: 'host-plans-store', data: { id: String(messageId).slice(0, 14), plans: plan.plans ? plan.plans.length : 0, mapSize: plansByMessage.size } }) } catch {}
      return plan
    }

    // 这里以前有个 ensureInlineRegex()：每次规划都往「用户正在玩的那张卡」的
    // regex_scripts 里塞一条把 [[img:key]] 换成 <img> 的显示正则。
    //
    // 现在整块删掉了，原因有两个：
    //   1. 图由 Tavern 官方的 tavern.attach 渲染（宿主侧按 anchor 挂、跟正文版本绑定），
    //      插件这边不再需要任何显示正则；
    //   2. 直接改用户的卡文件会绕过 Tavern 的卡片管理与备份 —— 那是别人的数据，
    //      插件没有理由去写它。

    /** 从会话里读某条消息的正文（不传 messageId 就取最后一条助手消息）。 */
    function messageTextFrom(sessionId, messageId) {
      try {
        const session = deps.sessions?.get?.(sessionId)
        if (!session || typeof session.deriveMessages !== 'function') return ''
        const messages = session.deriveMessages() ?? []
        let target = null
        if (messageId) target = messages.find(item => String(item?.id) === String(messageId)) ?? null
        if (!target) {
          const assistants = messages.filter(item => item?.role === 'assistant')
          target = assistants[assistants.length - 1] ?? messages[messages.length - 1] ?? null
        }
        if (!target) return ''
        return (target.content ?? [])
          .filter(block => block && block.type === 'text')
          .map(block => String(block.text ?? ''))
          .join('')
      } catch (error) {
        logger.warn?.('dsh-tavern-image: 读消息正文失败 ' + (error?.message ?? error))
        return ''
      }
    }

    /** 用「角色与服装设计规范」让 agent 产出 <人物> / <服装>。 */
    async function designCharacters({ brief, sessionId, useCard, photo, current }) {
      if (!deps.llm) throw new Error('当前 DSH 没有 llm 服务')
      const rules = await readFile(join(ROOT, 'design-rules.md'), 'utf8').catch(() => '')
      if (!rules) throw new Error('读不到 design-rules.md')
      const fallback = await backgroundModel(sessionId)
      const provider = config.plannerProvider || fallback?.provider || ''
      const model = config.plannerModel || fallback?.model || ''
      const plannerEffort = plannerEffortFor(fallback)
      if (!provider || !model) throw new Error('没定用哪个模型（Tavern 后台模型是空的，就来本插件设置里指定一个）')

      let context = ''
      if (useCard !== false) {
        const card = await currentCard(sessionId)
        // 卡设定走官方接口（已做宏投影），不再自己读卡文件
        const data = await cardContextRaw(sessionId)
        if (data) {
          context = [
            '【当前卡】' + (card?.name ?? ''),
            String(data.description ?? '').slice(0, 4000),
            String(data.personality ?? '').slice(0, 1200),
            String(data.scenario ?? '').slice(0, 1500),
          ].filter(Boolean).join('\n')
        }
      }

      // 有参考图就先让视觉模型描述它，作为设计依据
      let photoNote = ''
      if (photo?.data) {
        try {
          const seen = await describePhoto({ data: photo.data, mediaType: photo.mediaType, name: photo.name, sessionId })
          // describePhoto 返回的是 { ok, raw, traits, size } —— traits 是分块的 tag，不是一整段文字。
          // 之前这里写成 seen.description / seen.text（不存在的字段），所以参考图描述永远是空的。
          const blocks = seen?.traits && typeof seen.traits === 'object' ? seen.traits : null
          const desc = blocks
            ? [
                blocks.face ? '正面：' + blocks.face : '',
                blocks.faceBack ? '背面：' + blocks.faceBack : '',
                blocks.bodySFW ? '上半身（穿衣）：' + blocks.bodySFW : '',
                blocks.fullSFW ? '全身（穿衣）：' + blocks.fullSFW : '',
                blocks.bodyNSFW ? '上半身（赤裸）：' + blocks.bodyNSFW : '',
                blocks.fullNSFW ? '全身（赤裸）：' + blocks.fullNSFW : '',
                blocks.negative ? '不应出现：' + blocks.negative : '',
              ].filter(Boolean).join('\n')
            : String(seen?.raw ?? '').slice(0, 2000)
          if (desc) {
            photoNote = [
              '【参考图（最高优先级）】',
              '用户上传了一张参考图，下面是这张图的实际内容（由视觉模型读出来的）：',
              desc.slice(0, 2500),
              '硬性要求：角色的外貌、发型、瞳色、体型、服装样式必须以上面这份描述为准。',
              '卡片设定只用来补年代背景和世界观，绝不能覆盖参考图里的外貌特征。',
            ].join('\n')
          }
          logger.info?.('dsh-tavern-image: 参考图描述 ' + desc.length + ' 字')
        } catch (error) {
          logger.warn?.('dsh-tavern-image: 参考图描述失败 ' + (error?.message ?? error))
          photoNote = '（参考图读取失败，请检查设置页的看图模型：' + String(error?.message ?? error).slice(0, 80) + '）'
        }
      }

      // 改进模式：带上现有角色，要求保持中英文名不变、只改要改的部分
      let improveNote = ''
      if (current && typeof current === 'object' && current.name) {
        const slim = {
          name: current.name,
          match: current.match ?? '',
          note: current.note ?? '',
          traits: current.traits ?? {},
          outfits: (current.outfits ?? []).map(o => ({
            name: o.name ?? '', upper: o.upper ?? '', lower: o.lower ?? '', shoes: o.shoes ?? '',
            accessory: o.accessory ?? '', full: o.full ?? '', back: o.back ?? '', negative: o.negative ?? '',
          })),
        }
        improveNote = [
          '【这是改进任务，不是新建】',
          '下面是已有的角色设定，请在它基础上按用户要求修改：',
          JSON.stringify(slim, null, 1),
          '硬性要求：',
          '1. 中文名称与英文名称必须和上面完全一致，一个字都不能改；',
          '2. 只输出这一个人物（以及他的全部服装），不要输出别的角色；',
          '3. 用户没提到要改的字段，原样保留原值，不要自行"优化"；',
          '4. 负面字段依然绝对不能出现年龄、体型、身高类词。',
        ].join('\n')
      }

      const ask = [
        // 有参考图时它排第一：模型对靠前的内容权重更高
        photoNote,
        improveNote,
        brief ? '用户的要求：' + brief : '',
        photoNote
          ? '（上面的参考图描述是外貌与服装的唯一依据；下面这段卡片设定只用来看年代背景和世界观）'
          : '',
        context ? (photoNote ? '以下是背景资料（当前卡片的设定）：\n' + context : '以下是参考资料（当前卡片的设定，请从这里提取角色外貌与年代背景）：\n' + context) : '',
        !brief && !photoNote ? '用户没有额外要求，请按参考资料的设定设计主要角色（2-3 位）以及每人 2-3 套服装。' : '',
        '严格按规范输出 <人物> 块，每个 <人物> 里可以嵌若干 <服装>。只输出这些块。',
      ].filter(Boolean).join('\n\n')

      const task = beginTask('设计', '角色与服装设计')
      logger.info?.('dsh-tavern-image: 开始设计角色（' + provider + '/' + model + '，规范 ' + rules.length + ' 字）')
      let result
      try {
        result = await runPlanner(deps.llm, { provider, model, reasoningEffort: plannerEffort, system: rules, text: ask, temperature: 0.85, maxTokens: 12000, signal: task.controller.signal })
        finishTask(task)
      } catch (error) {
        finishTask(task, error)
        throw error
      }
      const people = parseDesign(result.text)
      logger.info?.('dsh-tavern-image: 设计完成，解析出 ' + people.length + ' 个人物')
      return { people, raw: people.length ? '' : String(result.text ?? '').slice(0, 4000) }
    }

    /** 上传的照片 → 按可见块拆好的 tag。 */
    async function describePhoto({ data, mediaType, name, sessionId }) {
      if (!deps.attachments?.saveImage) throw new Error('当前 DSH 没有 attachments 服务，收不了图片')
      if (!deps.llm) throw new Error('当前 DSH 没有 llm 服务')
      const bytes = Buffer.from(String(data ?? '').replace(/^data:[^,]+,/, ''), 'base64')
      if (!bytes.byteLength) throw new Error('图片是空的')
      const kind = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(String(mediaType)) ? String(mediaType) : 'image/png'
      const ref = await deps.attachments.saveImage({ data: new Uint8Array(bytes), mediaType: kind, name: String(name || 'photo') })

      const fallback = await backgroundModel(sessionId)
      const provider = config.visionProvider || config.plannerProvider || fallback?.provider || ''
      const model = config.visionModel || config.plannerModel || fallback?.model || ''
      if (!provider || !model) throw new Error('没定看图用哪个模型（Tavern 后台模型是空的，就来本插件设置里指定一个）')


      const task = beginTask('看图', '照片 → tag')
      logger.info?.('dsh-tavern-image: 看图写 tag（看图模型=' + provider + '/' + model + '，附件 ' + ref.width + 'x' + ref.height + '，attachmentId=' + String(ref.attachmentId ?? ref.id ?? '无').slice(0, 12) + '）')
      let result
      try {
        result = await runPlanner(deps.llm, {
        signal: task.controller.signal,
        provider, model, system: VISION_SYSTEM,
        reasoningEffort: config.visionEffort,
        text: '把这张图里的人物写成 tag，按约定返回 JSON。',
        images: [ref],
        temperature: 0.4,
        maxTokens: 2000,
        })
        finishTask(task)
      } catch (error) {
        finishTask(task, error)
        throw error
      }
      try {
        globalThis.__rphubLastVision = {
          at: Date.now(),
          provider, model,
          imageCount: 1,
          raw: String(result.text ?? '').slice(0, 1500),
        }
      } catch {}
      const raw = String(result.text ?? '').trim()
      const cleaned = raw.replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim()
      let parsed = null
      const start = cleaned.indexOf('{')
      const end = cleaned.lastIndexOf('}')
      if (start >= 0 && end > start) {
        try { parsed = JSON.parse(cleaned.slice(start, end + 1)) } catch { parsed = null }
      }
      if (!parsed) return { ok: true, raw, traits: null }
      const traits = {}
      for (const key of ['face', 'faceBack', 'bodySFW', 'fullSFW', 'bodyNSFW', 'fullNSFW', 'negative']) {
        traits[key] = typeof parsed[key] === 'string' ? parsed[key].trim() : ''
      }
      return { ok: true, raw, traits, size: ref.width + 'x' + ref.height }
    }

    let lastPlan = null
    /** 正文指纹：工具那条路没有消息 id，用它跟正文对上。 */
    function hashText(value) {
      let a = 2166136261
      const source = String(value ?? '')
      for (let i = 0; i < source.length; i++) a = Math.imul(a ^ source.charCodeAt(i), 16777619)
      return (a >>> 0).toString(36)
    }

    function plansFor(messageId) {
      return messageId ? plansByMessage.get(String(messageId)) ?? null : null
    }
    // 官方桥存的 key 是 turn-<gameId>-<turn>|<textVersion>，前端渲染器只有自己的 messageId，
    // 两边对不上；给一条「按这一局这一轮回查」的路，前端才能在动手前先问一句。
    function plansForTurn(sessionId, turn) {
      const sid = String(sessionId ?? '')
      const t = Number(turn)
      if (!sid || !Number.isFinite(t) || t <= 0) return null
      const prefix = 'turn-' + sid + '-' + t + '|'
      for (const [key, value] of plansByMessage) {
        if (String(key).startsWith(prefix) && (value?.plans ?? []).length) return value
      }
      return null
    }
    /**
     * 解析不到图时给一句能对症的话。
     * 最常见的两种：① 模型压根没写 <image>；② 写了开头但没闭合 —— 输出中途被切断。
     * 第 ② 种以前一律报「没有返回可用的 <image> 块」，看起来像插件坏了，
     * 实际多半是模型/渠道在生成露骨内容时被内容审核掐断，或输出长度受限。
     */
    function truncationReason(output, fallback) {
      const s = String(output ?? '')
      const open = (s.match(/<image\b/gi) || []).length
      const closed = (s.match(/<\/image>/gi) || []).length
      if (open > closed) {
        return `模型输出被截断：写了 ${open} 个 <image> 开头、只有 ${closed} 个闭合（共 ${s.length} 字）。`
          + '这通常是模型或渠道在生成中途被内容审核切断，或输出长度到了上限 —— 换一个不设内容审核的规划模型再试。'
      }
      return fallback
    }
    /** 正文指纹：同一段正文只规划一次。 */
    function textHash(value) {
      const s = String(value ?? '')
      let h = 5381
      for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) | 0
      return (h >>> 0).toString(16) + ':' + s.length
    }

    /**
     * 前台模型调用工具时走这条路：它在 agent 链里，能拿到发起者身份，
     * 所以这里的规划是"带着卡片上下文"跑的，和后台自动规划共用同一套规划逻辑。
     */
    async function planFromTool({ text, count, sessionId }) {
      try {
        const plan = await planMessage({
          text,
          messageId: 'tool-' + Date.now(),
          turn: 0,
          count,
          sessionId,
          manual: true,
        })
        if (!plan || !plan.plans || !plan.plans.length) {
          return { ok: false, generated: 0, note: '配图没产出：' + (plan?.error || '模型没有返回可用的 <image> 块') }
        }
        lastPlan = plan
        lastPlan.textHash = hashText(text)
        const marks = plan.plans.map(item => {
          const key = String(item.jobId ?? '').slice(0, 8)
          const where = String(item.mount ?? '').replace(/\s+/g, ' ').slice(0, 42)
          const what = String(item.title ?? '').slice(0, 20)
          return '- 在「' + where + '」这一句之后插入 [[img:' + key + ']]' + (what ? '（' + what + '）' : '')
        }).join('\n')
        return {
          ok: true,
          generated: plan.plans.length,
          note: '已提交 ' + plan.plans.length + ' 张插图，正在后台绘制。\n'
            + '现在请输出这一轮的正文，并在下面这些位置原样插入标记（标记不要改动、不要解释）：\n' + marks,
        }
      } catch (error) {
        return { ok: false, generated: 0, note: '配图失败：' + (error?.message ?? String(error)) }
      }
    }

    function sweep() {
      if (jobs.size <= 200) return
      const ordered = [...jobs.values()].filter(job => !['pending', 'running'].includes(job.state)).sort((a, b) => a.createdAt - b.createdAt)
      for (const job of ordered.slice(0, jobs.size - 200)) {
        jobs.delete(job.id)
        if (job.key) byKey.delete(job.key)
      }
    }

    function publicJob(job) {
      return {
        id: job.id, status: job.state, state: job.state, percent: job.percent ?? 0,
        comfyId: job.comfyId || '',
        queuePosition: job.queuePosition ?? 0, queuedCount: job.queuedCount ?? 0,
        seed: job.seed, workflow: job.workflowId, error: job.error ?? undefined, createdAt: job.createdAt,
        backend: job.backend ?? 'comfyui', channelName: job.channelName ?? '',
        mediaType: job.mediaType ?? '', imageOutputWarning: job.imageOutputWarning ?? '',
        requestStarted: job.requestStarted === true,
        requestMayHaveSucceeded: job.requestMayHaveSucceeded === true,
        providerTaskId: job.providerTaskId || undefined,
        cancelMayHaveContinued: job.cancelMayHaveContinued === true,
        size: job.size ? job.size.width + 'x' + job.size.height : '',
      }
    }

    function consoleJob(job) {
      return {
      workflowId: job.workflowId ?? '', workflowLabel: job.workflowLabel ?? '', loras: Array.isArray(job.loras) ? job.loras : [],
        ...publicJob(job),
        prompt: job.positive ?? '', negative: job.negative ?? '', tag: job.params?.tag ?? '',
        rawPrompt: job.params?.rawTag || job.params?.tag || job.positive || '',
        artist: job.params?.artist ?? '', size: job.size ? `${job.size.width}x${job.size.height}` : '',
        hits: job.hits ?? [], hasImage: job.state === 'done' && Boolean(job.byteLength), label: job.label ?? '',
        byteLength: job.byteLength ?? 0, mediaType: job.mediaType ?? '', completedAt: job.completedAt ?? null,
        imageOutputWarning: job.imageOutputWarning ?? '',
      }
    }

    function sendImage(response, job, rangeHeader) {
      const total = job.byteLength
      if (!job.file || !total) { sendJson(response, 404, { ok: false, error: '图片还没生成好' }); return }
      const type = job.mediaType || 'image/png'
      const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader ?? '').trim())
      if (match) {
        let start = match[1] === '' ? null : Number(match[1])
        let end = match[2] === '' ? null : Number(match[2])
        if (start === null && end !== null) { start = Math.max(0, total - end); end = total - 1 }
        else { start = start ?? 0; end = end === null ? total - 1 : Math.min(end, total - 1) }
        if (!Number.isFinite(start) || start > end || start >= total) {
          response.writeHead(416, { 'content-range': `bytes */${total}` })
          response.end()
          return
        }
        response.writeHead(206, {
          'content-type': type, 'content-length': end - start + 1,
          'content-range': `bytes ${start}-${end}/${total}`, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=1800',
        })
        createReadStream(job.file, { start, end }).pipe(response)
        return
      }
      response.writeHead(200, { 'content-type': type, 'content-length': total, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=1800' })
      createReadStream(job.file).pipe(response)
    }

    async function readBody(request, limit = 4 * 1024 * 1024) {
      const chunks = []
      let size = 0
      for await (const chunk of request) {
        size += chunk.length
        if (size > limit) throw new Error('请求过大')
        chunks.push(chunk)
      }
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return {}
      if (String(request.headers['content-type'] ?? '').includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(text))
      try { return JSON.parse(text) } catch { throw new Error('请求体不是有效 JSON') }
    }

    let consoleCache = null
    async function consoleHtml() {
      const info = await stat(CONSOLE_PATH).catch(() => null)
      if (!info) return null
      if (!consoleCache || consoleCache.mtime !== info.mtimeMs) consoleCache = { mtime: info.mtimeMs, html: await readFile(CONSOLE_PATH, 'utf8') }
      return consoleCache.html
    }

    /** 诊断用：记录最近的模型调用，只留最近 60 条（不清理会一直涨）。 */
    function pushLlmDiag(entry) {
      try {
        const list = globalThis.__rphubLlmCalls ?? (globalThis.__rphubLlmCalls = [])
        list.push(entry)
        if (list.length > 60) list.splice(0, list.length - 60)
      } catch {}
    }

    /** 一次性诊断：DSH 到底认不认这个包、客户端模块表里有没有它。 */
    async function diagnose() {
      const out = { name: 'dsh-tavern-image' }
      try {
        const loader = typeof ctx.get === 'function' ? ctx.get('loader') : undefined
        if (loader && typeof loader.entries === 'function') {
          const names = []
          for (const entry of loader.entries()) names.push(String(entry?.options?.name ?? entry?.name ?? '?'))
          out.loaderCount = names.length
          out.loaderHit = names.filter(n => /rphub|wrongbook|tavern-plugin/i.test(n))
        } else {
          out.loaderError = '拿不到 loader'
        }
      } catch (error) { out.loaderError = String(error?.message ?? error) }
      try {
        const registry = typeof ctx.get === 'function' ? (ctx.get('clientModules') ?? ctx.get('client-module-registry')) : undefined
        if (registry && registry.table && typeof registry.table.keys === 'function') {
          out.clientTable = [...registry.table.keys()]
          // 已登记的 bundle URL 清单（含修订号）——这才是浏览器真正会去取的东西
          try {
            if (registry.responses && typeof registry.responses.keys === 'function') {
              out.responseCount = registry.responses.size
              const keys = [...registry.responses.keys()]
              out.responseKeys = keys.filter(u => /rphub|wrongbook|slots|tavern-plugin/i.test(u)).slice(0, 20)
              out.responseSample = keys.slice(0, 3)
              out.myBundle = keys.filter(u => /rphub/i.test(u))
            }
          } catch (error) { out.responseError = String(error?.message ?? error) }
          // 我自己的 entry 在表里长什么样
          try {
            const record = registry.table.get('dsh-tavern-image')
            if (record) {
              out.myRecord = {
                id: record.entry?.id,
                rev: record.entry?.rev ?? record.rev ?? null,
                url: record.entry?.url ?? null,
                clientPath: record.meta?.clientPath ?? null,
                hasBundle: Boolean(record.bundle),
                inject: record.meta?.inject ?? null,
                baseline: record.baseline ? 'yes' : 'no',
              }
            } else out.myRecord = 'not-in-table'
          } catch (error) { out.myRecordError = String(error?.message ?? error) }
          const mine = out.clientTable.filter(n => /rphub/i.test(String(n)))
          out.clientHasMine = mine
          out.clientError = registry.sources ? null : null
          try {
            registry.resolveMeta && (out.meta = null)
          } catch {}
        } else {
          out.clientTable = 'no-registry'
        }
      } catch (error) { out.clientError = String(error?.message ?? error) }

      // 顺手复刻一次扫描判定。
      // 直接读自己目录的 package.json：插件作为酒馆用户插件装在 data/plugins 下时，
      // node_modules 里不会有它的链接（有的话反而会被加载器当成重名挡掉），
      // 老写法 resolve('dsh-tavern-comfy/package.json') 在搬家后就断了。
      try {
        const pkgPath = join(ROOT, 'package.json')
        const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
        out.scan = {
          resolved: pkgPath.replace(/\\/g, '/'),
          platform: pkg.dsh?.client?.platform ?? null,
          clientExport: pkg.exports?.['./client'] ?? null,
          inject: pkg.dsh?.client?.inject ?? null,
        }
      } catch (error) { out.scanError = String(error?.message ?? error) }
      return out
    }

    async function comfyHealth() {
      try {
        const response = await fetch(`${config.comfyUrl}/system_stats`, { signal: AbortSignal.timeout(4000), headers: Object.assign({}, comfyHeaders(config)) })
        if (!response.ok) return { ok: false, error: `HTTP ${response.status}` }
        const data = await response.json().catch(() => ({}))
        return { ok: true, version: data?.system?.comfyui_version ?? '' }
      } catch (error) { return { ok: false, error: error?.message ?? String(error) } }
    }

    async function consoleState() {
    const worldbookList = await worldbook().catch(() => [])
      return {
        ok: true,
        base: BASE,
        imageProviders: IMAGE_PROVIDERS,
        // 条目要带 enabled 和 content —— 前台要靠它们显示开关与编辑框
        worldbook: worldbookList.map(entry => ({
          index: entry.index,
          comment: entry.comment,
          length: entry.length,
          enabled: entry.enabled !== false,
          content: String(entry.content ?? ''),
          ...normalizeEntryActivation(entry),
        })),
        // 顺手把当前世界书的名字也带上
        worldbookName: String((await loadWorldbook().catch(() => ({ name: '' }))).name ?? ''),
        // 世界书库：worldbooks/ 里存着的其他世界书，控制台可一键切换
        worldbookLibrary: await listWorldbookLibrary().catch(() => []),
        // 启用条数：生图规划 tab 用它显示"几条第几条在生效"
        worldbookEnabledCount: worldbookList.filter(e => e.enabled !== false && String(e.content ?? '').trim()).length,
        plannerContext: lastPlannerContext,
        plannerPrompt: lastPlannerPrompt,
        plannerReply: lastPlannerReply,
        bridgeDiag: await readBridgeDiag(),
        pluginDownloads: { ...PLUGIN_DOWNLOADS, local: `${BASE}/plugin-download` },
        config: {
          imageBackend: config.imageBackend,
          activeImageChannel: config.activeImageChannel,
          imageChannels: publicChannels(config.imageChannels),
          imageConcurrency: config.imageConcurrency,
          comfyUrl: config.comfyUrl,
          comfyMode: config.comfyMode === 'simple' ? 'simple' : 'workflow',
          comfySimple: normalizeComfySimpleConfig(config.comfySimple),
          comfyAuthMode: String(config.comfyAuthMode ?? 'none'),
          comfyHasAuthToken: Boolean(config.comfyAuthToken),
          comfyAuthUser: String(config.comfyAuthUser ?? ''),
          comfyHasAuthPass: Boolean(config.comfyAuthPass),
          defaultWorkflow: config.defaultWorkflow, lockWorkflow: config.lockWorkflow,
          autoImageGen: config.autoImageGen, imageGenCount: config.imageGenCount,
          smartImageSelection: config.smartImageSelection !== false,
          characterAutoUpdate: config.characterAutoUpdate !== false,
          styleArtists: config.styleArtists ?? '', imageSize: config.imageSize ?? '竖图',
          // 正文插图统一显示宽度（0 = 默认）：前端启动时读一次，之后每张图都不再问服务端。
          imageDisplayWidth: normalizeImageDisplayWidth(config.imageDisplayWidth),
          stylePresets: Array.isArray(config.stylePresets) ? config.stylePresets : [],
          activePreset: String(config.activePreset ?? ''),
          styleNegative: String(config.styleNegative ?? ''),
          promptPresets: normalizePromptPresets(config.promptPresets),
          promptPresetLibrary: BUILTIN_PROMPT_PRESETS,
          activePromptPreset: String(config.activePromptPreset ?? ''),
          promptMode: ['auto', 'tags', 'natural', 'mixed'].includes(config.promptMode) ? config.promptMode : 'auto',
          promptEffectiveFormat: resolvePromptMode(config, config.imageBackend),
          promptEffectiveName: effectivePromptPreset(config)?.name ?? '',
          promptPreviewPositive: composePresetText(String(config.promptManualPositive ?? ''), config, config.imageBackend),
          promptPreviewNegative: [activeArtistText(config).negative, promptPresetNegative(config), String(config.promptManualNegative ?? '')].filter(Boolean).join(', '),
          promptManualPositive: String(config.promptManualPositive ?? ''),
          promptManualNegative: String(config.promptManualNegative ?? ''),
          jpegOutput: config.jpegOutput === true,
          jpegQuality: Math.max(50, Math.min(100, Number(config.jpegQuality) || 88)),
          jpegBackground: String(config.jpegBackground ?? '#ffffff'),
          artistSets: Array.isArray(config.artistSets) ? config.artistSets : [],
          activeArtistSet: String(config.activeArtistSet ?? ''),
          artistPosition: config.artistPosition, weightMode: config.weightMode, negativeMode: config.negativeMode,
          overrideSteps: config.overrideSteps, injectWeight: config.injectWeight, cacheDir: config.cacheDir,
          traitMode: config.traitMode ?? 'auto',
          // 变量喂给规划：开关、长度上限、界面上选的那一局（关掉面板再打开要还是它）
          cardStateEnabled: config.cardStateEnabled !== false,
          cardStateMaxChars: Math.max(200, Math.min(20000, Math.trunc(Number(config.cardStateMaxChars)) || 3000)),
          cardStateSession: String(config.cardStateSession ?? ''),
          diag: await diagnose().catch(error => ({ error: String(error?.message ?? error) })),
          indexTap: deps.indexTap ?? null,
          // Tavern 官方接口桥的自检：装了没、Tavern 给了哪些能力
          tavernBridge: deps.bridge ? { installed: true, exports: Object.keys(deps.bridge) } : { installed: false },
          tavernApi: deps.tavern ? { apiVersion: deps.tavern.apiVersion, hasAttach: typeof deps.tavern.attach === 'function', hasPromptSection: typeof deps.tavern.promptSection === 'function', hasGetTurn: typeof deps.tavern.getTurn === 'function', hasOnTurnSettled: typeof deps.tavern.onTurnSettled === 'function', hasTurnData: typeof deps.tavern.readTurnData === 'function' } : null,
          toolName: TOOL_NAME,
          toolsDiag: (() => { try { return globalThis.__rphubToolsDiag ?? null } catch { return null } })(),
          plannerEnabled: config.plannerEnabled !== false, plannerProvider: config.plannerProvider ?? '',
          visionProvider: config.visionProvider ?? '',
          plannerEffort: String(config.plannerEffort ?? ''),
          visionEffort: String(config.visionEffort ?? ''), visionModel: config.visionModel ?? '',
          llmDiag: (() => { try { return globalThis.__rphubLastLlmCall ?? null } catch { return null } })(),
          llmDiagList: (() => { try { return (globalThis.__rphubLlmCalls ?? []).slice(-60) } catch { return [] } })(),
          visionDiag: (() => { try { return globalThis.__rphubLastVision ?? null } catch { return null } })(),
          plannerModel: config.plannerModel ?? '', plannerCount: config.plannerCount ?? 3,
          // 规划字段开关。这里必须回传，否则面板每次重开都退回出厂值，
          // 用户勾的东西看起来「点了没反应」。
          planFields: { ...PLAN_FIELD_DEFAULTS, ...config.planFields },
          customSlots: (config.customSlots ?? []).map(item => ({ name: item.name, hint: item.hint, enabled: item.enabled })),
          plannerTemperature: config.plannerTemperature ?? 1, plannerExtra: config.plannerExtra ?? '',
          plannerEntries: Array.isArray(config.plannerEntries) ? config.plannerEntries : [],
          plannerEffective: await backgroundModel(lastSessionId).then(fb => ({
            provider: config.plannerProvider || fb?.provider || '',
            model: config.plannerModel || fb?.model || '',
            fromTavern: !config.plannerProvider && Boolean(fb),
          })).catch(() => ({ provider: config.plannerProvider || '', model: config.plannerModel || '', fromTavern: false })),
        },
        sizes: config.sizes ?? {},
        workflows: workflows.map(wf => ({
          id: wf.id, label: wf.label, file: wf.file, match: wf.match, sizes: wf.sizes, nodeSize: workflowSizeOf(wf), enabled: wf.enabled,
          error: wf.error, digest: wf.digest ?? '', summary: wf.summary ?? null, current: wf.id === config.defaultWorkflow,
          // 人物站位槽位：只给界面要用的四个字段，强度参数和文件名是后端自己的事。
          castSlots: (wf.castSlots ?? []).map(slot => ({ node: slot.node, param: slot.param, label: slot.label, order: slot.order, file: slot.file })),
          // 通用槽位表：界面那张「槽位 → 节点.字段」的表直接用这个渲染。
          slots: (wf.slots ?? []).map(slot => ({ slot: slot.slot, node: slot.node, param: slot.param, fallback: slot.fallback, enabled: slot.enabled })),
        })),
        definitions,
        outfits: definitions.outfits ?? [],
        kinds: DEFINITION_KINDS,
        jobs: [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 60).map(consoleJob),
        tasks: publicTasks(),
        clientReports: clientReports.slice(-40),
      }
    }

    let graphWrite = Promise.resolve()
    async function handleConsole(action, request, response, _url) {
      if (action === 'character-history') {
        const tavern = deps.tavern
        const api2 = Number(tavern?.apiVersion) >= 2 && typeof tavern?.readTurnData === 'function'
        if (!api2) { sendJson(response, 200, { ok: true, available: false, reason: '当前 Tavern 插件接口为 v1，角色历史需要 v2' }); return }
        try {
          if (action === 'open-data-dir') {
        if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
        const origin = request.headers.origin
        if ((origin && origin !== _url.origin) || !String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
          sendJson(response, 403, { ok: false, error: '请从插件面板操作。' }); return
        }
        try {
          await readBody(request, 4096)
          await mkdir(DATA_DIR, { recursive: true })
          // 路径写死成数据目录，不接受请求里的任何路径 —— 不能变成一个万能文件浏览器。
          // Windows 的 explorer 打开目录即使成功也可能返回非 0，所以不看退出码。
          const opener = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
          execFile(opener, [DATA_DIR], () => {})
          sendJson(response, 200, { ok: true, dir: DATA_DIR })
        } catch (error) { sendJson(response, 400, { ok: false, error: String(error?.message ?? error) }) }
        return
      }
      // 这张图的工作流里，「提示词优化 / 提示词助手」那些节点到底返回了什么。
      // 只读：优先用完成时存下的（job.nodeTexts），老作业现查 ComfyUI 的历史。
      //
      // ⚠️ 这一块**必须放在下面那个 `if (request.method === 'GET')` 之前**。
      // 那个 GET 块是按动作白名单逐条 `if (action === …) return` 写的，块尾无条件
      // `sendJson(405, 'method-not-allowed')` —— 任何写在它后面的 GET 分支都永远进不去，
      // 界面上就是「读不到工作流返回：method-not-allowed」（1.1.4 第一版就这么写的，
      // 路径对、方法也对，是自己把自己的 GET 吞掉了）。以后再加只读接口，一律加在这里。
      if (action === 'node-text') {
        const jobId = String(_url?.searchParams?.get('jobId') ?? '').trim()
        const job = jobId ? getJob(jobId) : null
        if (!job) { sendJson(response, 404, { ok: false, error: '没有这个作业' }); return }
        sendJson(response, 200, await nodeTextsOf(job))
        return
      }

      if (request.method === 'GET') {
            const gameId = String(_url?.searchParams?.get('gameId') ?? '')
            if (!gameId) throw new Error('需要当前 gameId')
            const requestedTurn = Number(_url?.searchParams?.get('turn'))
            const seenTurn = Number(lastTurn.get(gameId))
            const turn = Number.isSafeInteger(requestedTurn) && requestedTurn > 0
              ? requestedTurn
              : Number.isSafeInteger(seenTurn) && seenTurn > 0 ? seenTurn : Number.MAX_SAFE_INTEGER
            const saved = await tavern.readTurnData({ gameId, turn })
            sendJson(response, 200, { ok: true, available: true, turn: saved?.turn ?? null, currentTurn: lastTurn.get(gameId) ?? null, textVersion: saved?.textVersion ?? null, snapshot: saved?.data ?? emptyCharacterSnapshot() })
            return
          }
          if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
          const origin = request.headers.origin
          if ((origin && origin !== _url.origin) || !String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
            sendJson(response, 403, { ok: false, error: '请从 DSH Tavern 插件面板操作角色历史。' }); return
          }
          const body = await readBody(request, 12 * 1024)
          const gameId = String(body?.gameId ?? '')
          const changeIndex = Number(body?.changeIndex)
          if (!gameId || !Number.isSafeInteger(changeIndex) || changeIndex < 0) throw new Error('需要有效的 gameId 和历史记录编号')
          const currentTurn = Number(lastTurn.get(gameId))
          if (!Number.isSafeInteger(currentTurn) || currentTurn < 1) throw new Error('还没有获得当前轮次信息；请先等一轮结算或从消息下方打开生图按钮，再刷新角色历史')
          const assertCurrentTurn = () => {
            if (Number(lastTurn.get(gameId)) !== currentTurn) throw new Error('恢复期间当前轮次已变化，请刷新后重试')
          }
          const restore = async () => {
            // The request may have waited behind another same-game planner in the history lock.
            assertCurrentTurn()
            const latest = await tavern.readTurnData({ gameId, turn: currentTurn })
            assertCurrentTurn()
            const changes = Array.isArray(latest?.data?.changes) ? latest.data.changes : []
            const change = changes[changeIndex]
            if (!latest || !change) throw new Error('这条角色历史已不在当前剧情线上，请刷新后重试')
            const expected = body?.expectedChange
            const identityFields = ['id', 'field', 'turn', 'textVersion', 'at', 'before', 'after']
            if (!expected || typeof expected !== 'object' || identityFields.some(key =>
              !Object.prototype.hasOwnProperty.call(expected, key) || String(expected[key] ?? '') !== String(change[key] ?? '')
            )) throw new Error('角色历史记录已变化，请刷新后重试')
            const current = await tavern.getTurn?.({ gameId, turn: currentTurn })
            if (!current) throw new Error('当前轮次正文不可用，请等结算完成后重试')
            const character = definitions.characters.find(item => String(item?.id) === String(change.id))
            if (!character || !String(change.field ?? '')) throw new Error('角色已删除或历史字段无效')
            const snapshot = structuredClone(latest.data)
            snapshot.characters ||= {}
            const overlay = snapshot.characters[String(character.id)] ||= { traits: {} }
            overlay.traits ||= {}
            const before = String(overlay.traits[change.field] ?? character.traits?.[change.field] ?? '')
            const after = String(change.before ?? '')
            if (after) overlay.traits[change.field] = after
            else delete overlay.traits[change.field]
            snapshot.turn = currentTurn
            snapshot.textVersion = current.textVersion
            snapshot.changes.push({ id: String(character.id), name: String(character.name ?? ''), field: String(change.field), before, after, reason: '玩家从角色历史手动恢复', turn: currentTurn, textVersion: current.textVersion, at: Date.now() })
            snapshot.changes = snapshot.changes.slice(-120)
            const bounded = boundCharacterSnapshot(snapshot)
            const verify = await tavern.getTurn?.({ gameId, turn: currentTurn })
            assertCurrentTurn()
            if (!verify || verify.textVersion !== current.textVersion) throw new Error('恢复期间正文已变化，请刷新后重试')
            await tavern.saveTurnData({ gameId, turn: currentTurn, textVersion: current.textVersion, data: bounded })
          }
          if (typeof deps.bridge?.withHistoryLock === 'function') await deps.bridge.withHistoryLock(gameId, restore)
          else await restore()
          sendJson(response, 200, { ok: true, available: true, turn: currentTurn })
          return
        } catch (error) { sendJson(response, 400, { ok: false, error: String(error?.message ?? error) }); return }
      }
      if (['workflow-graph', 'image-channel-test'].includes(action)) {
        if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
        const origin = request.headers.origin
        if ((origin && origin !== _url.origin) || !String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
          sendJson(response, 403, { ok: false, error: '请从 DSH Tavern 插件面板操作' }); return
        }
        try {
          const body = await readBody(request)
          if (action === 'image-channel-test') {
            const channel = config.imageChannels.find(item => item.id === body?.id)
            if (!channel) throw new Error('请先保存渠道配置')
            const result = await testImageChannel(structuredClone(channel))
            sendJson(response, 200, result.ok ? result : { ...result, error: result.message || '渠道连接失败' })
          } else {
            const file = String(body?.file ?? '').replace(/^workflows[\\/]/, '')
            if (!file || /[\\/]/.test(file) || !/\.json$/i.test(file) || file.includes('..')) throw new Error('工作流文件名不正确')
            const operation = graphWrite.then(async () => {
              const path = join(WORKFLOW_DIR, file)
              let raw = await readJson(path, null)
              if (!raw?.prompt) throw new Error('找不到可编辑的 API 工作流')
              if (body.patch !== undefined) {
                raw = patchWorkflowGraph(raw, body.patch, body.revision)
                await writeJsonSafe(path, raw, BACKUP_DIR)
                config.workflows = await scanWorkflows(config)
                await loadAllWorkflows()
              }
              return { ok: true, workflow: raw, revision: workflowRevision(raw) }
            })
            graphWrite = operation.catch(() => {})
            sendJson(response, 200, await operation)
          }
        } catch (error) { sendJson(response, 400, { ok: false, error: error.message }) }
        return
      }
      if (action.startsWith('plugin-update')) {
        const method = action === 'plugin-update' ? 'GET' : 'POST'
        if (request.method !== method) { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
        if (method === 'POST') {
          const origin = request.headers.origin
          if ((origin && origin !== _url.origin) || !String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
            sendJson(response, 403, { ok: false, error: '请从 DSH Tavern 插件面板操作更新。' }); return
          }
        }
        try {
          // 「你的数据存在哪」那张卡要的 `data.dir` / `data.items` 由 updater 带回来
          // （见 lib/updater.js 的 readDataInfo）。这里不再自己算一份，避免两处真源。
          if (action === 'plugin-update') sendJson(response, 200, { ...(await updater.status()), about: await aboutPayload() })
          else if (action === 'plugin-update-check') { await readBody(request, 4096); sendJson(response, 200, await updater.check()) }
          else { const body = await readBody(request, 4096); sendJson(response, 200, await updater.apply(body?.target)) }
        } catch (error) { sendJson(response, 400, { ok: false, error: error.message }) }
        return
      }
      if (action === 'open-data-dir') {
        if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
        const origin = request.headers.origin
        if ((origin && origin !== _url.origin) || !String(request.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
          sendJson(response, 403, { ok: false, error: '请从插件面板操作。' }); return
        }
        try {
          await readBody(request, 4096)
          await mkdir(DATA_DIR, { recursive: true })
          // 路径写死成数据目录，不接受请求里的任何路径 —— 不能变成一个万能文件浏览器。
          // Windows 的 explorer 打开目录即使成功也可能返回非 0，所以不看退出码。
          const opener = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
          execFile(opener, [DATA_DIR], () => {})
          sendJson(response, 200, { ok: true, dir: DATA_DIR })
        } catch (error) { sendJson(response, 400, { ok: false, error: String(error?.message ?? error) }) }
        return
      }

      // 这张图的工作流里，「提示词优化 / 提示词助手」那些节点到底返回了什么。
      // 只读：优先用完成时存下的（job.nodeTexts），老作业现查 ComfyUI 的历史。
      //
      // ⚠️ 分支本身写在上面那个 GET 白名单块**之前**（搜 node-text 就能看到），
      // 这里不再重复一份 —— 拼接代码时同一段被贴了三次，后两份永远走不到，
      // 只会让下次改这里的人以为改的是生效的那一份。

      if (request.method === 'GET') {
        if (action === 'plugin-download') {
          try {
            const archive = await createDownloadPackage(ROOT)
            response.writeHead(200, {
              'Content-Type': 'application/zip',
              'Content-Disposition': 'attachment; filename="dsh-tavern-image-local.zip"',
              'Content-Length': archive.length,
              'Cache-Control': 'no-store',
            })
            response.end(archive)
          } catch (error) { sendJson(response, 400, { ok: false, error: String(error?.message ?? error) }) }
          return
        }
        if (action === 'worldbook-export') {
          try { sendJson(response, 200, { ok: true, worldbook: await loadWorldbook() }) }
          catch (error) { sendJson(response, 400, { ok: false, error: String(error?.message ?? error) }) }
          return
        }
        if (action === 'state') {
          const health = config.imageBackend === 'comfyui' ? await comfyHealth() : null
          sendJson(response, 200, { ...(await consoleState()), comfy: health })
          return
        }
        if (action === 'history') {
          sendJson(response, 200, { ok: true, jobs: [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 60).map(consoleJob) })
          return
        }
        if (action === 'plans') {
          const messageId = String(_url?.searchParams?.get('messageId') ?? '')
          let plan = plansFor(messageId)
          if (!(plan?.plans ?? []).length) {
            const byTurn = plansForTurn(_url?.searchParams?.get('sessionId'), _url?.searchParams?.get('turn'))
            if (byTurn) plan = byTurn
          }
          try {
            addClientReport({
              at: Date.now(),
              stage: 'host-plans-query',
              data: { ask: messageId.slice(0, 14) || '(空)', hit: plan ? (plan.plans ? plan.plans.length : 0) : 0, mapSize: plansByMessage.size, keys: [...plansByMessage.keys()].map(k => String(k).slice(0, 10)).slice(0, 6), fallback: String(_url?.searchParams?.get('fallback') ?? '') },
            })
          } catch {}
          // 工具那条路是模型主动调的，对不上消息 id；正文里如果出现了那次的挂载句，就用最近一次
          if (!plan && lastPlan && _url?.searchParams?.get('fallback') === '1') {
            const wanted = String(_url?.searchParams?.get('hash') ?? '')
            if (wanted && lastPlan.textHash === wanted) plan = lastPlan
          }
          // 顺手告诉前端「宿主认为这一局现在是第几轮」，前端据此判断要不要自动补规划
          const askedGame = String(_url?.searchParams?.get('sessionId') ?? '')
          sendJson(response, 200, { ok: true, plan, plans: plan ? plan.plans : null, currentTurn: askedGame ? (lastTurn.get(askedGame) ?? null) : null })
          return
        }
        // GET 版：卡片列表（前端用 GET 取，避免 method 不匹配）
        // 注意：这里不能用局部变量 tavern —— 它只在 character-history 那个分支里声明。
        if (action === 'cards') {
          try {
            const cards = await listCardEntries(deps.tavern)
            sendJson(response, 200, { ok: true, cards, source: typeof deps.tavern?.listCards === 'function' ? 'tavern-api' : 'directory' })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }
        // GET 版：所有可以生图的对话（局）列表 —— 变量按局存，得让用户选
        if (action === 'chats') {
          try {
            const { chats, skipped } = await listChatEntries(deps.tavern)
            sendJson(response, 200, {
              ok: true, chats, skipped,
              // 界面上次选的那一局，存进 config 了；前端拿它做默认值
              savedSession: String(config.cardStateSession ?? ''),
              source: typeof deps.tavern?.getCard === 'function' ? 'tavern-api' : 'directory',
            })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }
        // GET 版：当前卡的变量状态（人物库页「变量状态」那一块用）
        // 返回的是「规划模型实际会看到的那段原文」，方便对照变量到底读到了什么。
        if (action === 'card-state') {
          try {
            const askedSession = String(_url?.searchParams?.get('sessionId') ?? '').trim()
            const asked = Number(_url?.searchParams?.get('turn') ?? 0)
            // 优先用界面上选的那一局（会存进 config，关掉面板再打开还是它）；
            // 没选过才退到「最近跑过一轮的会话」。同一张卡可能有好几个对话，
            // 变量属于「局」而不是「卡」，所以必须选对，不能瞎猜最新的。
            const saved = String(config.cardStateSession ?? '').trim()
            const gameId = askedSession || saved || lastActiveGameId || [...cardCache.keys()].pop() || ''

            // 卡名直接问 getCard —— 不依赖有没有跑过轮次，选哪一局就能显示哪一局的卡
            let card = null
            if (gameId && typeof deps.tavern?.getCard === 'function') {
              try {
                const full = await deps.tavern.getCard({ gameId })
                if (full && full.name) card = { path: '', name: String(full.name) }
              } catch { /* 工作台对话会抛，正常 */ }
            }
            if (!card) card = await currentCard(gameId, asked)

            // 轮次：界面指定的 > 这一局现在的轮次 > 本进程记下的
            let turnState = null
            if (gameId && typeof deps.tavern?.getTurnState === 'function') {
              try { turnState = await deps.tavern.getTurnState({ gameId }) } catch { /* 没有就算了 */ }
            }
            const turnNo = Number.isSafeInteger(asked) && asked > 0
              ? asked
              : (Number.isSafeInteger(turnState?.turn) && turnState.turn > 0
                ? turnState.turn
                : (lastTurn.get(gameId) ?? null))

            let variables = null
            let readError = ''
            let usedTurn = turnNo
            let fellBackTurn = false
            if (gameId && turnNo && typeof deps.tavern?.getTurn === 'function') {
              const readOne = async value => {
                try { return await deps.tavern.getTurn({ gameId, turn: value }) }
                catch (error) { readError = String(error?.message ?? error); return null }
              }
              let snapshot = await readOne(turnNo)
              if (!snapshot && turnNo > 1) {
                // 最新一轮还没结算完 / 还在生成：退回上一轮。
                // 至少能看到「上一个确定的状态」，生图本来也是按它来的。
                snapshot = await readOne(turnNo - 1)
                if (snapshot) { usedTurn = turnNo - 1; fellBackTurn = true }
              }
              if (snapshot) variables = snapshot.variables ?? null
              else if (!readError) readError = '这一轮读不到正文（可能还在生成，或这一局没有这一轮）'
            }

            const statData = variables?.stat_data ?? null
            const enabled = config.cardStateEnabled !== false
            const stateText = enabled ? buildCardState(statData, { maxChars: config.cardStateMaxChars }) : ''
            const npc = statData && typeof statData.NPC === 'object' && statData.NPC ? statData.NPC : null
            // 本局档案、公共名单要**先**算出来：下面这排小圆点现在只列「这一轮真的有关的人」，
            // 判据就是三处 —— 变量里有他 / 公共名单里有他 / 本局档案里有他。
            //
            // 以前直接遍历整个全局人物库，于是别的卡绑的 6 个人也挤在这一局的面板上，
            // 还全标成「变量里没有」，看着像这一轮要画他们（2026-11-20 用户指出：
            // 「这里的还要显示在这里，不太符合，而且也不是这个卡的」）。
            const book = await readCastBook(DEFS_DIR, gameId).catch(() => null)
            const stageNames = gameId && usedTurn ? await stagePeopleOf(gameId, usedTurn).catch(() => null) : null
            // 名单本身还带着「说话人是拿哪份标注算的」。这个必须显示出来 ——
            // 11-19 那次配音标的 15 句全是艾米，名单里却只有主角，就是这份名单走了猜测路径，
            // 而界面上完全看不出来，只能靠人去翻文件。
            const stageRaw = gameId && usedTurn ? await stageBrief(gameId, usedTurn).catch(() => '') : ''
            const stageMeta = await stageAnnotationOf(gameId, usedTurn).catch(() => '')
            // 主角单列：他跟「待建档」是两件事（见 stagePlayerOf 的说明）。
            const stagePlayer = gameId && usedTurn ? await stagePlayerOf(gameId, usedTurn).catch(() => '') : ''
            const knownEverything = mergeCastBooks(definitions, book, { sameName })
            const stageMissing = stageNames ? missingPeople(knownEverything, [...stageNames], { sameName }) : []
            const stageList = stageNames ? [...stageNames] : []

            const npcKeys = npc ? Object.keys(npc).filter(key => key && !key.startsWith('$')) : []
            const localNames = (book?.characters ?? []).map(item => String(item?.name ?? '')).filter(Boolean)
            // 名字写法不统一（小艾 / 小艾·示例）也要认成同一个人，否则「变量里明明有他，
            // 面板却写变量里没有」—— 这行小圆点本来就是为了让人核对这件事。
            const relatedTo = (name) => [npcKeys, stageList, localNames]
              .some(list => list.some(other => sameName(other, name)))
            const characters = (definitions.characters ?? [])
              .filter(character => relatedTo(String(character?.name ?? '')))
              .map(character => {
                const key = npcKeys.find(item => sameName(item, character.name)) || null
                const node = key ? npc[key] : null
                return {
                  id: character.id,
                  name: character.name,
                  hasVars: Boolean(node),
                  present: node ? isPresent(node['在场']) : null,
                }
              })
            // 收起来的那些人：按「绑的是哪张卡」归个类，界面上要能说清为什么没列他们
            const hiddenCharacters = (definitions.characters ?? [])
              .filter(character => !relatedTo(String(character?.name ?? '')))
            const hiddenCards = []
            for (const character of hiddenCharacters) {
              const path = String((Array.isArray(character.cards) ? character.cards[0] : '') || '')
              const label = path ? path.replace(/^.*[\\/]/, '').replace(/\.json$/i, '') : ''
              if (label && hiddenCards.indexOf(label) < 0) hiddenCards.push(label)
            }
            // 变量里有、人物库里没有的人。
            // buildCardState 是遍历 /NPC/ 的，所以这些人**会被喂给规划模型**；
            // 但人物库那排小圆点遍历的是 definitions，于是他们在界面上完全看不见。
            // 补一组出来，否则「变量状态」这块就没如实反映规划模型看到的东西。
            const knownNames = new Set((definitions.characters ?? []).map(item => String(item.name)))
            const extra = []
            if (npc) {
              for (const [name, node] of Object.entries(npc)) {
                if (name.startsWith('$') || !node || typeof node !== 'object') continue
                if (knownNames.has(name)) continue
                const outfit = node['穿搭']
                extra.push({
                  name,
                  present: isPresent(node['在场']),
                  // 有没有可用的外貌描述：没有的话模型只能从正文里猜，容易换脸
                  hasLook: Boolean(String(node['外貌'] ?? '').trim()),
                  hasOutfit: Boolean(outfit && typeof outfit === 'object' && Object.keys(outfit).length),
                })
              }
              extra.sort((a, b) => Number(b.present) - Number(a.present) || a.name.localeCompare(b.name, 'zh'))
            }
            sendJson(response, 200, {
              ok: true, card, turn: usedTurn, hasVariables: Boolean(statData), enabled, stateText, characters,
              extra,
              sessionId: gameId,
              // 没拿到前端传的会话 id、用了兜底：界面上要说明，免得以为是当前这一局
              fallbackSession: Boolean(gameId) && !askedSession && !saved,
              greeting: turnState?.greeting === true,
              settled: turnState?.settled === true,
              busy: turnState?.busy === true,
              readError,
              // 最新一轮读不到、退回了上一轮
              fellBackTurn,
              latestTurn: turnNo,
            })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }
        // GET 版：单张图的详情（提示词）
        if (action === 'job-detail') {
          const job = getJob(String(_url?.searchParams?.get('id') ?? ''))
          if (!job) { sendJson(response, 404, { ok: false, error: '没有这个作业' }); return }
          sendJson(response, 200, { ok: true, job: consoleJob(job) })
          return
        }
        // GET 版：卡片显示正则用的插图。
        // 浏览器 <img src> 只会发 GET，所以这条**必须**在 GET 分支里有（2026-10-07 修：
        // 之前只挂在 POST 分支下，导致卡里 [[img:xxx]] 渲染出来的图永远 405 取不到）。
        if (action === 'img') {
          try {
            const key = String(_url?.searchParams?.get('key') ?? '').toLowerCase()
            let hit = null
            for (const job of jobs.values()) {
              if (String(job.id).toLowerCase().startsWith(key) && key.length >= 6) { hit = job; break }
            }
            if (!hit) { sendJson(response, 404, { ok: false, error: '没有这个插图' }); return }
            if (hit.state !== 'done' || !hit.byteLength) { sendJson(response, 404, { ok: false, error: '这张还没画好' }); return }
            sendImage(response, hit, request.headers.range)
          } catch (error) {
            sendJson(response, 404, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
        return
      }
      if (action === 'media-action') {
        if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method-not-allowed' }); return }
        const origin = request.headers.origin
        if ((origin && origin !== _url?.origin) || !String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
          sendJson(response, 403, { ok: false, error: '请从 DSH Tavern 插件面板操作单图任务' }); return
        }
        try {
          const input = await readBody(request, 64 * 1024)
          if (!deps.mediaActions) throw new Error('Tavern 单图操作接口尚未就绪')
          sendJson(response, 200, await deps.mediaActions.handle(input))
        } catch (error) {
          sendJson(response, 400, { ok: false, error: String(error?.message ?? error), code: error?.code, submissionNotStarted: error?.submissionNotStarted === true })
        }
        return
      }
      const body = await readBody(request)

        // ---- 列出可用的 LLM provider / model（给设置页做下拉框，不用手打）----
        if (action === 'llm-models') {
          try {
            const llm = deps?.llm ?? deps?.ctx?.get?.('llm')
            if (!llm || typeof llm.listProviders !== 'function') {
              sendJson(response, 200, { ok: true, providers: [], models: [], error: '当前 DSH 没有可用的 llm 服务' })
              return
            }
            const providers = (llm.listProviders() ?? []).map(p => ({ id: String(p.id), name: String(p.name ?? p.id) }))
            const wantProvider = String(body?.provider ?? '')
            if (!wantProvider) {
              sendJson(response, 200, { ok: true, providers, models: [] })
              return
            }
            const models = []
            try {
              const list = await llm.listModels(wantProvider)
              for (const m of (list ?? [])) {
                const mods = Array.isArray(m.inputModalities) ? m.inputModalities.map(String) : []
                models.push({
                  id: String(m.id),
                  name: String(m.name ?? m.id),
                  description: String(m.description ?? ''),
                  // 能看图 = inputModalities 里有 image
                  vision: mods.includes('image'),
                })
              }
            } catch (error) {
              sendJson(response, 200, { ok: true, providers, models: [], error: '列模型失败：' + String(error?.message ?? error) })
              return
            }
            // 如果指定了具体模型，顺便把它的推理等级也带上
            let reasoning = null
            const wantModel = String(body?.model ?? '')
            if (wantModel) {
              try {
                const info = await llm.resolveModelInfo(wantProvider, wantModel)
                if (info?.reasoning?.efforts?.length) {
                  reasoning = {
                    efforts: info.reasoning.efforts.map(e => ({ id: String(e.id), name: String(e.name ?? e.id) })),
                    defaultEffort: info.reasoning.defaultEffort ? String(info.reasoning.defaultEffort) : '',
                  }
                }
              } catch { /* 拿不到就算了 */ }
            }
            sendJson(response, 200, { ok: true, providers, models, reasoning })
          } catch (error) {
            sendJson(response, 200, { ok: true, providers: [], models: [], error: String(error?.message ?? error) })
          }
          return
        }

        // ---- 测 ComfyUI 连接（返回在线状态与版本）----
        if (action === 'comfy-test') {
          const base = String(body?.url || config.comfyUrl || DEFAULTS.comfyUrl).replace(/\/+$/, '')
          const started = Date.now()
          try {
            const headers = comfyHeaders({ comfyAuthMode: body?.authMode ?? config.comfyAuthMode, comfyAuthToken: body?.authToken ?? config.comfyAuthToken, comfyAuthUser: body?.authUser ?? config.comfyAuthUser, comfyAuthPass: body?.authPass ?? config.comfyAuthPass })
            let info = null
            let status = 0
            try {
              const res = await fetch(base + '/system_stats', { headers, signal: AbortSignal.timeout(8000) })
              status = res.status
              if (res.ok) info = await res.json()
            } catch (error) {
              sendJson(response, 200, { ok: false, url: base, ms: Date.now() - started, error: '连不上：' + String(error?.message ?? error).slice(0, 120) })
              return
            }
            const ok = Boolean(info)
            const version = String(info?.system?.comfyui_version ?? info?.system?.comfy_version ?? '')
            sendJson(response, 200, {
              ok, url: base, ms: Date.now() - started, version,
              device: String(info?.devices?.[0]?.name ?? ''),
              vram: info?.devices?.[0]?.vram_total ? Math.round(info.devices[0].vram_total / 1024 / 1024 / 1024) + 'GB' : '',
              status,
              error: ok ? '' : (status === 401 || status === 403 ? '鉴权失败（HTTP ' + status + '）—— 检查服务鉴权设置' : '连不上（ComfyUI 没开，或地址不对）HTTP ' + status),
            })
          } catch (error) {
            sendJson(response, 200, { ok: false, url: base, ms: Date.now() - started, error: String(error?.message ?? error) })
          }
          return
        }

        // ---- Read-only model/node inventory for the built-in simple mode ----
        if (action === 'comfy-simple-info') {
          try {
            const objectInfo = await getSimpleObjectInfo(true)
            sendJson(response, 200, { ok: true, ...inspectComfySimple(objectInfo) })
          } catch (error) {
            sendJson(response, 200, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        // ---- 简单编辑：直接读/写工作流里的参数值（正面/负面/宽高/步数/CFG/底模）----
        if (action === 'workflow-values') {
          try {
            const file = String(body?.file ?? '').replace(/^.*[\\\\/]/, '')
            if (!file) { sendJson(response, 400, { ok: false, error: '缺少文件名' }); return }
            const path = resolveWorkflowPath(file)
            const raw = await readJson(path, null)
            if (!raw) { sendJson(response, 404, { ok: false, error: '找不到这张工作流' }); return }
            const prompt = raw.prompt ?? {}
            const b = raw.bindings ?? {}
            const nodeOf = (key) => { const it = (b[key] ?? [])[0]; return it ? prompt[it.node] : null }
            const inputOf = (key, fallback) => { const it = (b[key] ?? [])[0]; return it ? it.input : fallback }

            const readValue = (key, fallbackInput) => {
              const n = nodeOf(key)
              if (!n || !n.inputs) return undefined
              return n.inputs[inputOf(key, fallbackInput)]
            }
            // 尺寸：宽高分别取
            const sizeNode = nodeOf('size')
            const values = {
              positive: String(readValue('positive', 'text') ?? ''),
              negative: String(readValue('negative', 'text') ?? ''),
              width: sizeNode?.inputs?.width,
              height: sizeNode?.inputs?.height,
              steps: readValue('steps', 'steps'),
              cfg: readValue('cfg', 'cfg') ?? readValue('guidance', 'guidance'),
              model: String(readValue('model', 'ckpt_name') ?? ''),
            }

            if (body?.values && typeof body.values === 'object') {
              const v = body.values
              const setIn = (key, fallbackInput, value) => {
                const it = (b[key] ?? [])[0]
                if (!it) return false
                const n = prompt[it.node]
                if (!n || !n.inputs) return false
                const input = it.input || fallbackInput
                if (!Object.hasOwn(n.inputs, input)) return false
                n.inputs[input] = value
                return true
              }
              const done = []
              if (typeof v.positive === 'string') { setIn('positive', 'text', v.positive); done.push('正面') }
              if (typeof v.negative === 'string') { setIn('negative', 'text', v.negative); done.push('负面') }
              if (Number.isFinite(Number(v.width)) || Number.isFinite(Number(v.height))) {
                const n = nodeOf('size')
                if (n && n.inputs) {
                  if (Number.isFinite(Number(v.width))) n.inputs.width = Math.round(Number(v.width))
                  if (Number.isFinite(Number(v.height))) n.inputs.height = Math.round(Number(v.height))
                  done.push('尺寸')
                }
              }
              if (Number.isFinite(Number(v.steps))) { if (setIn('steps', 'steps', Math.round(Number(v.steps)))) done.push('步数') }
              if (Number.isFinite(Number(v.cfg))) {
                if (setIn('cfg', 'cfg', Number(v.cfg)) || setIn('guidance', 'guidance', Number(v.cfg))) done.push('CFG')
              }
              if (typeof v.model === 'string' && v.model.trim()) { if (setIn('model', 'ckpt_name', v.model)) done.push('底模') }
              await writeJsonSafe(path, raw, BACKUP_DIR)
              logger.info?.('dsh-tavern-image: 改了工作流《' + (raw.name ?? file) + '》的 ' + done.join('、'))
              config.workflows = await scanWorkflows(config)
              await loadAllWorkflows()
              sendJson(response, 200, { ok: true, changed: done, values })
              return
            }
            sendJson(response, 200, { ok: true, values })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        // ---- 试跑一张：用指定的工作流生成一张测试图，确认它能用 ----
        if (action === 'workflow-test') {
          try {
            const file = String(body?.file ?? '')
            const id = String(body?.id ?? '')
            const wf = workflows.find(w => (file && String(w.file).endsWith(file)) || (id && String(w.id) === id))
            if (!wf) { sendJson(response, 404, { ok: false, error: '找不到这张工作流' }); return }
            if (wf.error) { sendJson(response, 400, { ok: false, error: '这张工作流不可用：' + wf.error }); return }
            const prompt = String(body?.prompt ?? '').trim() ||
              '1girl, solo, upper body, simple background, looking at viewer, best quality'
            const job = await startJob({
              tag: prompt,
              rawTag: prompt,
              size: String(body?.size || '方图'),
              model: String(wf.id),      // pickWorkflow 按 id 匹配 → 就用这张
            }, { label: '试跑：' + (wf.label || wf.id), forceWorkflow: wf })
            logger.info?.('dsh-tavern-image: 试跑《' + (wf.label || wf.id) + '》→ ' + job.id.slice(0, 8))
            sendJson(response, 200, { ok: true, jobId: job.id, job: consoleJob(getJob(job.id)), workflow: String(wf.label || wf.id) })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error).slice(0, 400) })
          }
          return
        }

        // ---- 导入工作流（ComfyUI API JSON 或已带 bindings 的格式）----
        if (action === 'workflow-import') {
          try {
            let src = body?.workflow
            if (typeof src === 'string') {
              try { src = JSON.parse(src) } catch { sendJson(response, 400, { ok: false, error: '不是合法的 JSON' }); return }
            }
            const norm = normalizeWorkflow(src, String(body?.name ?? '').trim() || undefined)
            if (!norm) { sendJson(response, 400, { ok: false, error: '没找到 ComfyUI 节点（需要 API 格式的 JSON）' }); return }
            const safe = String(norm.name).replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'imported'
            // 同名已存在就加序号，绝不覆盖已有工作流：
            // 之前每次导入都用默认名，第二次导入把第一次那份整份顶掉，Krea2 就是这样丢的。
            let finalName = safe
            // 1.0.0 起用户数据（含工作流）住在 DATA_DIR/workflows；ROOT/workflows 只在老版本存在。
            // 之前这里还在写 ROOT/workflows，而安装后的插件目录里并没有 workflows/ 这个文件夹，
            // 结果「导入工作流」必崩 ENOENT（2026-12-21 用户撞到）。写之前再 mkdir 一次兜底。
            let file = join(WORKFLOW_DIR, finalName + '.tavern-comfy-v1.json')
            for (let n = 2; (await readJson(file, null)) !== null; n += 1) {
              finalName = safe + ' (' + n + ')'
              file = join(WORKFLOW_DIR, finalName + '.tavern-comfy-v1.json')
            }
            await mkdir(WORKFLOW_DIR, { recursive: true })
            norm.name = finalName
            await writeJsonAtomic(file, norm)
            config.workflows = await scanWorkflows(config)
            await loadAllWorkflows()
            logger.info?.('dsh-tavern-image: 已导入工作流《' + norm.name + '》节点 ' + Object.keys(norm.prompt).length + ' 个')
            sendJson(response, 200, {
              ok: true, name: norm.name, file: finalName + '.tavern-comfy-v1.json',
              nodes: Object.keys(norm.prompt).length,
              bindings: {
                positive: norm.bindings.positive.length, negative: norm.bindings.negative.length,
                seed: norm.bindings.seed.length, size: norm.bindings.size.length,
                steps: norm.bindings.steps.length, cfg: norm.bindings.cfg.length,
                model: norm.bindings.model.length, loras: norm.bindings.loras.length,
              },
            })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        // ---- 读/改某张工作流的 bindings 与 LoRA ----
        if (action === 'workflow-bindings') {
          try {
            const file = String(body?.file ?? '')
            if (!file) { sendJson(response, 400, { ok: false, error: '缺少文件名' }); return }
            // 同样走 resolveWorkflowPath：新位置（DATA_DIR/workflows）优先、老位置兜底。
            // 这里以前也是 join(ROOT, 'workflows', …)，导致「编辑 / LoRA」读不到数据目录里的工作流 → 404。
            const path = resolveWorkflowPath(file)
            let raw = await readJson(path, null)
            if (!raw) { sendJson(response, 404, { ok: false, error: '找不到这张工作流' }); return }
            if (body?.patch && typeof body.patch === 'object') {
              // 改 LoRA 的启用与权重（按节点 id）
              // 改各类绑定：{ positive: [{node,input}], negative: [...], size/steps/cfg/model/seed 同理 }
              const patchBindings = body.patch.bindings && typeof body.patch.bindings === 'object' ? body.patch.bindings : null
              if (patchBindings) {
                for (const key of ['positive', 'negative', 'seed', 'batch', 'size', 'steps', 'cfg', 'guidance', 'model']) {
                  if (!Array.isArray(patchBindings[key])) continue
                  raw.bindings = raw.bindings ?? {}
                  raw.bindings[key] = patchBindings[key]
                    .filter(x => x && x.node !== undefined)
                    .map(x => ({ node: String(x.node), input: String(x.input ?? 'text') }))
                }
              }
              const patchLoras = Array.isArray(body.patch.loras) ? body.patch.loras : null
              if (patchLoras) {
                const map = new Map(patchLoras.map(x => [String(x.node), x]))
                for (const lora of raw.bindings?.loras ?? []) {
                  const p = map.get(String(lora.node))
                  if (!p) continue
                  if (typeof p.enabled === 'boolean') lora.enabled = p.enabled
                  if (typeof p.name === 'string') lora.name = p.name
                  if (Number.isFinite(Number(p.strengthModel))) lora.strengthModel = Number(p.strengthModel)
                  if (Number.isFinite(Number(p.strengthClip))) lora.strengthClip = Number(p.strengthClip)
                }
              }
              // 人物站位槽位：只让界面改「标签」和「参数名」，节点、顺序、强度参数
              // 一律以扫描结果为准 —— 那三样是物理事实，改了只会让填充对不上节点。
              if (Array.isArray(body.patch.castSlots)) {
                const byNode = new Map(body.patch.castSlots.filter(x => x && x.node !== undefined).map(x => [String(x.node), x]))
                raw.castSlots = detectCastSlots(raw.prompt).map(slot => {
                  const p = byNode.get(slot.node)
                  if (!p) return slot
                  return {
                    ...slot,
                    label: String(p.label ?? slot.label).trim().slice(0, 40) || slot.label,
                    param: String(p.param ?? slot.param).trim().slice(0, 40) || slot.param,
                  }
                })
              }
              // 通用槽位表：这一段完全由用户说了算 —— 名字、节点、参数、没用到时写什么。
              // 只有一处校验：节点和参数必须真的存在于这个工作流里，否则写进去也是白写，
              // 而且会让人以为「明明配了却没生效」。
              if (Array.isArray(body.patch.slots)) {
                const prompt = raw.prompt ?? {}
                raw.slots = normalizeWorkflowSlots(body.patch.slots).filter(slot => {
                  const inputs = prompt[slot.node]?.inputs
                  return Boolean(inputs) && Object.hasOwn(inputs, slot.param) && !Array.isArray(inputs[slot.param])
                })
              }
              // 取图节点：一张工作流里常有草稿 / 中间预览 / 成品好几个保存节点，
              // 之前界面看得到「输出节点 10」却改不了，只能拿自动认的第一个（往往是草稿）。
              if (body.patch.outputNode !== undefined) {
                raw = patchWorkflowGraph(raw, { outputNode: body.patch.outputNode }, workflowRevision(raw))
                config.workflows = await scanWorkflows(config)
              }
              await writeJsonSafe(path, raw, BACKUP_DIR)
              // 改完立刻重载内存里的工作流：不然界面点保存了，这次运行还拿旧绑定 / 旧取图节点。
              await loadAllWorkflows()
            }
            // 回给前端时补一份槽位：文件里没存过就现扫（不写盘）。
            // 界面要能立刻看到「这张工作流认出了几个位置」，而不是等用户先保存一次。
            const castSlots = Array.isArray(raw.castSlots) ? raw.castSlots : detectCastSlots(raw.prompt)
            // 顺带把「这条工作流里所有能填的字」列出来：界面加槽位时用两级下拉选，
            // 不用人去翻 JSON 数节点号。只给这一张工作流，几十节点几百个参数，一次传完不心疼。
            sendJson(response, 200, {
              ok: true,
              workflow: { ...raw, castSlots, slots: normalizeWorkflowSlots(raw.slots), outputCandidates: outputNodeCandidates(raw.prompt, raw.nodeSchemas) },
              params: workflowParams(raw.prompt),
            })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        // ---- ComfyUI 里有哪些 LoRA（给导入时选名字用）----
        if (action === 'loras-available') {
          try {
            const base = String(config.comfyUrl || DEFAULTS.comfyUrl).replace(/\/+$/, '')
            const r = await fetch(base + '/object_info/LoraLoader', { headers: comfyHeaders(config) }).then(x => x.json()).catch(() => null)
            const names = r?.LoraLoader?.input?.required?.lora_name?.[0] ?? []
            sendJson(response, 200, { ok: true, loras: Array.isArray(names) ? names : [] })
          } catch (error) {
            sendJson(response, 200, { ok: true, loras: [], error: String(error?.message ?? error) })
          }
          return
        }

        // ---- 删除一张历史图 ----
        if (action === 'delete-job') {
          try {
            const id = String(body?.jobId ?? '')
            if (!id) { sendJson(response, 400, { ok: false, error: '缺少 jobId' }); return }
            const job = jobs.get(id)
            job?.controller?.abort()
            if (job?.file) await rm(job.file, { force: true }).catch(() => {})
            // 接住返回值：不存在的话就是 0，别报假成功
            const existed = jobs.delete(id) ? 1 : 0
            persistJobs()
            // 从所有计划里摘掉这个 jobId（重画版本链也要清）
            let touched = 0
            for (const [key, plan] of plansByMessage) {
              const list = plan?.plans
              if (!Array.isArray(list)) continue
              const kept = list.filter(item => String(item.jobId) !== id)
              if (kept.length !== list.length) { plansByMessage.set(key, Object.assign({}, plan, { plans: kept })); touched++ }
            }
            if (touched) persistPlans()
            logger.info?.('dsh-tavern-image: 已删除历史图 ' + id.slice(0, 8))
            sendJson(response, 200, { ok: true, removed: existed, existed: Boolean(existed) })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        // ---- 导入世界书（接受 ST 格式 / 本插件格式 / 数组 / 纯文本）----
        if (action === 'worldbook-import') {
          try {
            let src = body?.worldbook
            if (typeof src === 'string') {
              try { src = JSON.parse(src) } catch { /* 当纯文本处理 */ }
            }
            const norm = normalizeWorldbook(src)
            if (!norm || !norm.entries.length) { sendJson(response, 400, { ok: false, error: '没能从这份内容里读出任何条目' }); return }
            // 导入前备份旧的
            try {
              const old = await readJson(WORLD_BOOK_PATH, null)
              if (old) {
                const dir = BACKUP_DIR; await mkdir(dir, { recursive: true })
                await copyFile(WORLD_BOOK_PATH, join(dir, 'worldbook-' + Date.now() + '.json'))
              }
            } catch {}
            await queueWorldbookWrite(() => writeJsonSafe(WORLD_BOOK_PATH, norm, BACKUP_DIR))
            worldbookCache = null
            logger.info?.('dsh-tavern-image: 已导入世界书《' + norm.name + '》' + norm.entries.length + ' 条')
            sendJson(response, 200, { ok: true, name: norm.name, count: norm.entries.length })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        // ---- 改一条世界书条目（开关 / 改标题 / 改内容 / 删除）----
        if (action === 'worldbook-entry') {
          try {
            const index = Number(body?.index)
            const patch = body?.patch && typeof body.patch === 'object' ? body.patch : {}
            if (patch.activation !== undefined && !['always', 'keywords'].includes(patch.activation)) throw new Error('注入方式只能选常驻或关键词触发')
            if (patch.keywords !== undefined && (!Array.isArray(patch.keywords) || patch.keywords.length > 64 || patch.keywords.some(key => typeof key !== 'string' || key.length > 200))) throw new Error('关键词最多 64 个，每个最多 200 字')
            const backendIds = new Set(['comfyui', ...IMAGE_PROVIDERS.map(item => item.id)])
            if (patch.backends !== undefined && (!Array.isArray(patch.backends) || patch.backends.some(id => !backendIds.has(id)))) throw new Error('请选择支持的生图渠道类型')
            const count = await queueWorldbookWrite(async () => {
              const wb = await loadWorldbook()
              if (!Number.isInteger(index) || index < 0 || index >= wb.entries.length) throw new Error('条目不存在')
              if (body?.remove === true) wb.entries.splice(index, 1)
              else {
                const e = wb.entries[index]
                if (typeof patch.comment === 'string') e.comment = patch.comment
                if (typeof patch.content === 'string') e.content = patch.content
                if (typeof patch.enabled === 'boolean') e.enabled = patch.enabled
                Object.assign(e, normalizeEntryActivation({ ...e, ...patch }))
              }
              await writeJsonSafe(WORLD_BOOK_PATH, wb, BACKUP_DIR)
              worldbookCache = null
              return wb.entries.length
            })
            sendJson(response, 200, { ok: true, count })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        // ---- 新增一条空条目 ----
        if (action === 'worldbook-add') {
          try {
            const count = await queueWorldbookWrite(async () => {
              const wb = await loadWorldbook()
              wb.entries.push({ comment: String(body?.comment ?? '新条目'), content: String(body?.content ?? ''), enabled: true, ...normalizeEntryActivation({}) })
              await writeJsonSafe(WORLD_BOOK_PATH, wb, BACKUP_DIR)
              worldbookCache = null
              return wb.entries.length
            })
            sendJson(response, 200, { ok: true, count, index: count - 1 })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        // ---- 导出当前世界书 ----
        if (action === 'worldbook-export') {
          try {
            const wb = await loadWorldbook()
            sendJson(response, 200, { ok: true, worldbook: wb })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

        // ---- 世界书库：存 / 载入 / 删 / 改名 ----
        if (action === 'worldbook-library') {
          try {
            const op = String(body?.action ?? 'list')
            await mkdir(WORLDBOOK_LIB_DIR, { recursive: true })

            if (op === 'list') {
              sendJson(response, 200, { ok: true, items: await listWorldbookLibrary() })
              return
            }

            // 把当前正在用的这本存进书库
            if (op === 'save') {
              const name = String(body?.name ?? '').trim()
              if (!name) throw new Error('先给这本世界书起个名字')
              const file = libFileName(name)
              const target = join(WORLDBOOK_LIB_DIR, file)
              if (body?.overwrite !== true) {
                const exists = await readJson(target, null).catch(() => null)
                if (exists) throw new Error('书库里已经有《' + name + '》了，换个名字，或点「覆盖同名」')
              }
              // 读原始文件再写，保住 name 之外的自定义字段
              const raw = await readJson(WORLD_BOOK_PATH, null)
              const norm = raw ? normalizeWorldbook(raw) : null
              const entries = norm?.entries ?? []
              const out = { ...(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}), name, entries }
              if (body?.note !== undefined) out.note = String(body.note)
              await writeJsonSafe(target, out, BACKUP_DIR)
              logger.info?.('dsh-tavern-image: 已存进世界书库《' + name + '》' + entries.length + ' 条 → worldbooks/' + file)
              sendJson(response, 200, { ok: true, file, name, count: entries.length })
              return
            }

            // 把书库里的一本切换成当前世界书
            if (op === 'load') {
              const file = libFileName(String(body?.file ?? ''))
              const src = await readJson(join(WORLDBOOK_LIB_DIR, file), null)
              if (!src) throw new Error('书库里没有这本：' + file)
              const norm = normalizeWorldbook(src)
              if (!norm) throw new Error('这本世界书读不出条目：' + file)
              // 换书前把当前这本整本备份，切错了还能捞回来
              try {
                const cur = await readJson(WORLD_BOOK_PATH, null)
                if (cur) {
                  const dir = BACKUP_DIR; await mkdir(dir, { recursive: true })
                  await copyFile(WORLD_BOOK_PATH, join(dir, 'worldbook-before-switch-' + Date.now() + '.json'))
                }
              } catch { /* 备份失败不挡切换 */ }
              await queueWorldbookWrite(() => writeJsonSafe(WORLD_BOOK_PATH, { ...src, entries: norm.entries }, BACKUP_DIR))
              worldbookCache = null
              logger.info?.('dsh-tavern-image: 已切换到世界书《' + norm.name + '》' + norm.entries.length + ' 条')
              sendJson(response, 200, { ok: true, name: norm.name, count: norm.entries.length })
              return
            }

            // 从空白起一本新的：在书库里建一个空条目世界书，并切成当前
            if (op === 'blank') {
              const name = String(body?.name ?? '').trim() || '新世界书'
              const file = libFileName(name)
              if (await readJson(join(WORLDBOOK_LIB_DIR, file), null)) throw new Error('书库里已经有《' + name + '》了')
              try {
                const cur = await readJson(WORLD_BOOK_PATH, null)
                if (cur) {
                  const dir = BACKUP_DIR; await mkdir(dir, { recursive: true })
                  await copyFile(WORLD_BOOK_PATH, join(dir, 'worldbook-before-blank-' + Date.now() + '.json'))
                }
              } catch { /* 备份失败不挡新建 */ }
              const fresh = { name, entries: [] }
              await writeJsonSafe(join(WORLDBOOK_LIB_DIR, file), fresh, BACKUP_DIR)
              await queueWorldbookWrite(() => writeJsonSafe(WORLD_BOOK_PATH, fresh, BACKUP_DIR))
              worldbookCache = null
              logger.info?.('dsh-tavern-image: 已新建空白世界书《' + name + '》')
              sendJson(response, 200, { ok: true, file, name, count: 0 })
              return
            }

            if (op === 'delete') {              const file = libFileName(String(body?.file ?? ''))
              const target = join(WORLDBOOK_LIB_DIR, file)
              const cur = await readJson(target, null)
              if (!cur) throw new Error('书库里没有这本：' + file)
              const dir = BACKUP_DIR; await mkdir(dir, { recursive: true })
              await copyFile(target, join(dir, 'worldbook-library-' + Date.now() + '.json'))
              await rm(target, { force: true })
              logger.info?.('dsh-tavern-image: 已从书库删除 ' + file + '（backups 里留了一份）')
              sendJson(response, 200, { ok: true })
              return
            }

            if (op === 'rename') {
              const from = libFileName(String(body?.file ?? ''))
              const name = String(body?.name ?? '').trim()
              if (!name) throw new Error('新名字不能为空')
              const to = libFileName(name)
              const target = join(WORLDBOOK_LIB_DIR, from)
              const wb = await readJson(target, null)
              if (!wb) throw new Error('书库里没有这本：' + from)
              if (from === to) { sendJson(response, 200, { ok: true, file: to, name }); return }
              if (await readJson(join(WORLDBOOK_LIB_DIR, to), null)) throw new Error('书库里已经有《' + name + '》了')
              await writeJsonSafe(join(WORLDBOOK_LIB_DIR, to), { ...wb, name }, BACKUP_DIR)
              await rm(target, { force: true })
              sendJson(response, 200, { ok: true, file: to, name })
              return
            }

            throw new Error('未知操作：' + op)
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
          }
          return
        }

      if (action === 'config') {
        const patch = body?.config ?? body ?? {}
        try { Object.assign(config, channelConfigPatch(config, patch)) }
        catch (error) { sendJson(response, 400, { ok: false, error: error.message }); return }
        if (patch.imageConcurrency !== undefined) config.imageConcurrency = Math.max(1, Math.min(4, Math.trunc(Number(patch.imageConcurrency)) || 2))
        for (const key of ['comfyUrl', 'defaultWorkflow', 'artistPosition', 'weightMode', 'negativeMode', 'styleArtists', 'imageSize', 'plannerProvider', 'plannerModel', 'plannerExtra', 'traitMode', 'visionProvider', 'visionModel', 'plannerEffort', 'visionEffort', 'comfyAuthMode', 'comfyAuthUser', 'promptManualPositive', 'promptManualNegative']) {
          if (typeof patch[key] === 'string') config[key] = key === 'comfyUrl' ? patch[key].replace(/\/+$/, '') : patch[key]
        }
        // 正文图片显示大小：0 / 空 = 默认（保持原来的显示效果）；数字夹进 160–1200。
        // 非法输入（NaN、负数、乱填的字符串）一律退回默认，绝不让它进配置。
        if (patch.imageDisplayWidth !== undefined) config.imageDisplayWidth = normalizeImageDisplayWidth(patch.imageDisplayWidth)
        // Saved service credentials never round-trip through /state. Blank input
        // means retain the existing value; only an explicit clear flag deletes it.
        if (typeof patch.comfyAuthToken === 'string' && patch.comfyAuthToken !== '') config.comfyAuthToken = patch.comfyAuthToken
        if (typeof patch.comfyAuthPass === 'string' && patch.comfyAuthPass !== '') config.comfyAuthPass = patch.comfyAuthPass
        if (patch.clearComfyAuthToken === true) config.comfyAuthToken = ''
        if (patch.clearComfyAuthPass === true) config.comfyAuthPass = ''
        for (const key of ['lockWorkflow', 'overrideSteps', 'autoImageGen', 'plannerEnabled', 'jpegOutput', 'smartImageSelection', 'characterAutoUpdate']) if (typeof patch[key] === 'boolean') config[key] = patch[key]
        if (typeof patch.promptMode === 'string' && ['auto', 'tags', 'natural', 'mixed'].includes(patch.promptMode)) config.promptMode = patch.promptMode
        if (typeof patch.activePromptPreset === 'string') config.activePromptPreset = patch.activePromptPreset.slice(0, 80)
        if (Array.isArray(patch.promptPresets)) config.promptPresets = normalizePromptPresets(patch.promptPresets)
        config.activePromptPreset = validPromptPresetId(config)
        if (patch.jpegQuality !== undefined) config.jpegQuality = Math.max(50, Math.min(100, Math.round(Number(patch.jpegQuality) || 88)))
        if (typeof patch.jpegBackground === 'string') config.jpegBackground = /^#?[0-9a-f]{6}$/i.test(patch.jpegBackground.trim()) ? (patch.jpegBackground.trim().startsWith('#') ? patch.jpegBackground.trim() : '#' + patch.jpegBackground.trim()) : '#ffffff'
        for (const key of ['promptManualPositive', 'promptManualNegative']) if (typeof patch[key] === 'string') config[key] = patch[key].slice(0, 4000)
        if (patch.comfyMode === 'simple' || patch.comfyMode === 'workflow') config.comfyMode = patch.comfyMode
        if (patch.comfySimple && typeof patch.comfySimple === 'object' && !Array.isArray(patch.comfySimple)) config.comfySimple = normalizeComfySimpleConfig({ ...config.comfySimple, ...patch.comfySimple })
        if (typeof patch.traitMode === 'string' && ['auto', 'sfw', 'all'].includes(patch.traitMode)) config.traitMode = patch.traitMode
        // 变量喂给规划：以前只读不写，所以面板上那个勾选框点了等于没点
        if (typeof patch.cardStateEnabled === 'boolean') config.cardStateEnabled = patch.cardStateEnabled
        if (patch.cardStateMaxChars !== undefined) config.cardStateMaxChars = Math.max(200, Math.min(20000, Math.trunc(Number(patch.cardStateMaxChars)) || 3000))
        if (typeof patch.cardStateSession === 'string') config.cardStateSession = patch.cardStateSession.slice(0, 120)
        // 兼容旧字段名（画师串多套）
        if (Array.isArray(patch.artistSets)) {
          config.artistSets = patch.artistSets.filter(x => x && typeof x === 'object').slice(0, 60).map((x, i) => ({
            id: String(x.id ?? ('set' + i)), name: String(x.name ?? ('画师串 ' + (i + 1))).slice(0, 60),
            text: String(x.text ?? '').slice(0, 4000),
            position: x.position === 'suffix' ? 'suffix' : 'prefix',
            enabled: x.enabled !== false,
          }))
        }
        if (typeof patch.activeArtistSet === 'string') config.activeArtistSet = patch.activeArtistSet.slice(0, 60)
        if (Array.isArray(patch.styleArtists)) config.styleArtists = String(patch.styleArtists[0] ?? '')
        if (patch.plannerCount !== undefined) config.plannerCount = Math.max(1, Math.min(8, Number(patch.plannerCount) || 3))
        // 规划字段开关：只认已知的键、只收 true / false。现有值先摊开再合并，
        // 这样一次只勾一个字段时，不会把其余几项顺手重置成出厂值。
        if (patch.planFields && typeof patch.planFields === 'object' && !Array.isArray(patch.planFields)) {
          config.planFields = normalizePlanFields({ ...config.planFields, ...patch.planFields })
        }
        // 自定义槽位名：整张表一起换（加一行、删一行、改名字都走这里）。
        // 传空数组就是清空；不传就一个字不动。
        if (Array.isArray(patch.customSlots)) config.customSlots = normalizeCustomSlots(patch.customSlots)
        if (patch.plannerTemperature !== undefined) config.plannerTemperature = Number(patch.plannerTemperature) || 1
        if (Array.isArray(patch.plannerEntries)) config.plannerEntries = patch.plannerEntries.map(Number)
        // 画风预设（数组，要单独处理 —— 上面的 string/boolean 白名单收不了）
        if (Array.isArray(patch.stylePresets)) {
          config.stylePresets = patch.stylePresets
            .filter(x => x && typeof x === 'object')
            .slice(0, 60)
            .map((x, i) => ({
              id: String(x.id ?? ('preset' + i)),
              name: String(x.name ?? ('画风 ' + (i + 1))).slice(0, 60),
              artist: String(x.artist ?? '').slice(0, 4000),
              negative: String(x.negative ?? '').slice(0, 2000),
              position: x.position === 'suffix' ? 'suffix' : 'prefix',
              enabled: x.enabled !== false,
            }))
        }
        if (typeof patch.activePreset === 'string') config.activePreset = patch.activePreset.slice(0, 60)
        if (typeof patch.styleNegative === 'string') config.styleNegative = patch.styleNegative.slice(0, 2000)
        if (patch.imageGenCount !== undefined) config.imageGenCount = Math.max(1, Math.min(6, Number(patch.imageGenCount) || 2))
        if (patch.injectWeight !== undefined) config.injectWeight = Number(patch.injectWeight) || 0
        if (patch.sizes && typeof patch.sizes === 'object') config.sizes = patch.sizes
        await saveConfig(config)
        sendJson(response, 200, { ok: true, state: await consoleState() })
        return
      }

      if (action === 'workflow') {
        const id = String(body?.id ?? '')
        const target = config.workflows.find(item => String(item.id) === id)
        if (!target) { sendJson(response, 404, { ok: false, error: '没有这个工作流条目' }); return }
        if (body.label !== undefined) target.label = String(body.label)
        if (body.match !== undefined) target.match = Array.isArray(body.match) ? body.match.map(String) : splitTags(String(body.match))
        if (body.sizes !== undefined) target.sizes = body.sizes && typeof body.sizes === 'object' ? body.sizes : null
        if (body.enabled !== undefined) target.enabled = Boolean(body.enabled)
        if (body.remove === true) {
          config.workflows = config.workflows.filter(item => String(item.id) !== id)
          // 光从配置里删不算数：scanWorkflows 会按目录把文件重新登记回来，所以连文件一起删。
          // 只允许删 workflows 目录里那一层，防止 file 字段被写成 ../ 之类。
          const rel = String(target.file ?? '').replace(/\\/g, '/')
          const base = rel.split('/').pop() ?? ''
          if (base && base === rel.replace(/^workflows\//, '') && /\.json$/i.test(base)) {
            await rm(join(WORKFLOW_DIR, base), { force: true }).catch(() => {})
          }
        }
        await saveConfig(config)
        await loadAllWorkflows()
        sendJson(response, 200, { ok: true, state: await consoleState() })
        return
      }

      if (action === 'reload') {
        // 世界书有内存缓存：外部改了 worldbook.json 之后点「重载」也要能生效
        worldbookCache = null
        config.workflows = await scanWorkflows(config)
        await loadAllWorkflows()
        definitions = await loadDefinitions()
        sendJson(response, 200, { ok: true, state: await consoleState() })
        return
      }

      if (action === 'definitions') {
        const next = body?.definitions ?? {}
        // ⚠ 防护（2026-10-07）：曾经有一次前端/脚本带着空数组调用这个接口，
        //   把用户辛苦建的角色一次性清光。现在：新数据为空而现有数据非空时直接拒绝。
        const curChars = Array.isArray(definitions?.characters) ? definitions.characters : []
        const curOutfits = Array.isArray(definitions?.outfits) ? definitions.outfits : []
        // 缺省字段保留旧库；只有显式数组才替换，兼容只编辑人物的客户端。
        const nextChars = Array.isArray(next.characters) ? next.characters : curChars
        const nextOutfits = Array.isArray(next.outfits) ? next.outfits : curOutfits
        if (nextChars.length === 0 && curChars.length > 0) {
          sendJson(response, 200, {
            ok: false,
            error: '拒绝把 ' + curChars.length + ' 个角色清空（提交里 characters 为空）。若确实要清空，请先删到只剩 1 个。',
            refused: 'would-empty-characters',
          })
          return
        }
        if (nextOutfits.length === 0 && curOutfits.length > 0 && nextChars.length === 0) {
          sendJson(response, 200, {
            ok: false,
            error: '拒绝清空服装库（提交里 outfits 为空且没有携带角色数据）。',
            refused: 'would-empty-outfits',
          })
          return
        }
        definitions = {
          version: 3,
          characters: nextChars.map((item, i) => normalizeDefinition('characters', item, i)),
          settings: (Array.isArray(next.settings) ? next.settings : definitions.settings).map((item, i) => normalizeDefinition('settings', item, i)),
          props: (Array.isArray(next.props) ? next.props : definitions.props).map((item, i) => normalizeDefinition('props', item, i)),
          outfits: nextOutfits.map((item, i) => normalizeOutfit(item, i)),
        }
        await saveDefinitions(definitions)
        sendJson(response, 200, { ok: true, state: await consoleState() })
        return
      }

      // ---- 本局档案：这一局新冒出来的人（data/cast-profiles/<局号>.json） ----
      //
      // 以前这块只给一行摘要，想改外貌只能自己去翻 json 文件 —— 用户原话
      // 「用户怎么会改文件，我也不会改」。所以读 / 改 / 删 / 收进全局库，四件事都在界面上做。
      // 边界不变：**默认改的永远是局档**，只有点「收进全局库」才写 library.json。
      //
      // 路由是独立的 `/cast-book`，**不能打 `/console`**：那条路径是控制台 HTML 页面，
      // 只接受 GET，POST 过去固定回 405 method-not-allowed（1.1.2 踩过，
      // 界面上的表现就是「读不到本局档案: method-not-allowed」）。
      if (action === 'cast-book') {
        const sub = String(body?.action ?? '').trim()
        const gameId = String(body?.gameId ?? '').trim()
        if (!gameId) {
          sendJson(response, 200, { ok: false, error: '还没读到局号：先在「看哪一局」里选一局，或跑一轮正文再刷新' })
          return
        }
        const bookFile = bookFileOf(DEFS_DIR, gameId)
        const bookNow = await readCastBook(DEFS_DIR, gameId)
        const bookExists = existsSync(bookFile)

        if (sub === 'cast-book-read') {
          sendJson(response, 200, {
            ok: true, gameId, file: bookFile, exists: bookExists,
            characters: localBookRows(bookNow),
          })
          return
        }

        if (sub === 'cast-book-save') {
          const incoming = Array.isArray(body?.characters) ? body.characters : null
          if (!incoming) {
            sendJson(response, 200, { ok: false, error: '提交里没有 characters 字段' })
            return
          }
          const next = mergeBookEdits(bookNow, incoming)
          const result = await writeCastBook(DEFS_DIR, gameId, { ...bookNow, characters: next })
          if (!result.ok) {
            sendJson(response, 200, { ok: false, error: '写文件失败：' + String(result.error || '原因不明') })
            return
          }
          const blank = next.filter(row => !Object.keys(row.traits || {}).length).map(row => row.name)
          sendJson(response, 200, {
            ok: true, gameId, file: String(result.file || bookFile), exists: true,
            characters: localBookRows({ characters: next }),
            note: blank.length
              ? '已保存。注意：' + blank.join('、') + ' 一个字外貌都没填，出图时等于没建档。'
              : '已保存。',
          })
          return
        }

        if (sub === 'cast-book-remove') {
          const target = bookNow.characters.find(c => String(c.id) === String(body?.id ?? ''))
            || bookNow.characters.find(c => sameName(c.name, String(body?.name ?? '')))
          if (!target) {
            sendJson(response, 200, { ok: false, error: '局档里找不到这个人，先点「刷新」' })
            return
          }
          const left = bookNow.characters.filter(c => c !== target)
          const result = await writeCastBook(DEFS_DIR, gameId, { ...bookNow, characters: left })
          if (!result.ok) {
            sendJson(response, 200, { ok: false, error: '写文件失败：' + String(result.error || '原因不明') })
            return
          }
          sendJson(response, 200, {
            ok: true, removed: target.name, gameId, file: bookFile, exists: true,
            characters: localBookRows({ characters: left }),
          })
          return
        }

        // 收进全局库：从局档复制一份进 library.json，然后从局档删掉。
        // 不删的话合并时也会因为同名被丢弃，但界面上会重复显示两次，看着像建了两个。
        if (sub === 'cast-book-adopt') {
          const target = bookNow.characters.find(c => String(c.id) === String(body?.id ?? ''))
            || bookNow.characters.find(c => sameName(c.name, String(body?.name ?? '')))
          if (!target) {
            sendJson(response, 200, { ok: false, error: '局档里找不到这个人，先点「刷新」' })
            return
          }
          const traits = pickLocalTraits(target.traits)
          if (!Object.keys(traits).length) {
            sendJson(response, 200, {
              ok: false,
              error: '「' + target.name + '」一个字外貌都没填，收进人物库也是个空壳。先点「编辑」填两句再收。',
            })
            return
          }
          const list = Array.isArray(definitions?.characters) ? definitions.characters : []
          const clash = list.find(c => sameName(c.name, target.name))
          if (clash) {
            sendJson(response, 200, {
              ok: false,
              error: '人物库里已经有「' + clash.name + '」了，没有重复加。要改他就用上面的人物设计。',
            })
            return
          }
          const adopted = normalizeDefinition('characters', {
            id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
            enabled: true,
            name: target.name,
            match: String(target.match || target.name),
            continuity: String(target.continuity || ''),
            // 收进全局库 = 以后哪张卡都能用，所以不绑卡（cards 空 = 所有卡可用）
            note: '从第 ' + (Number(target.firstTurn) || 0) + ' 层的那一局收进人物库',
            cards: [],
            traits,
            outfits: [],
          }, list.length)
          definitions = { ...definitions, characters: list.concat([adopted]) }
          // 写入可能被「防清空闸门」拒绝（返回 false），也可能直接抛错（磁盘权限）。
          // 两种情况都要说清「什么都没改」，别让用户以为收进去了。
          let savedOk = true
          try {
            savedOk = (await saveDefinitions(definitions)) !== false
          } catch (error) {
            savedOk = false
          }
          if (!savedOk) {
            definitions = await loadDefinitions()
            sendJson(response, 200, { ok: false, error: '写人物库被拒绝或失败，什么都没改（局档也没删）。' })
            return
          }
          const left = bookNow.characters.filter(c => c !== target)
          await writeCastBook(DEFS_DIR, gameId, { ...bookNow, characters: left })
          sendJson(response, 200, {
            ok: true, adopted: target.name, gameId, file: bookFile, exists: true,
            characters: localBookRows({ characters: left }),
            state: await consoleState(),
          })
          return
        }

        // 认不出的子动作照实说，别静默成功 —— 前端拼错 action 时最难查的就是「什么都没发生」。
        sendJson(response, 400, {
          ok: false,
          error: '本局档案不认识的子动作：' + (sub || '（空）'),
        })
        return
      }

      // 这张图的工作流里，「提示词优化 / 提示词助手」那些节点到底返回了什么。
      // 只读。分支写在上面那个 GET 白名单块之前，这里不再重复一份（见那里的注释）。

      if (action === 'img') {
        // 给卡里的显示正则用：/img?key=<jobId 前 8 位>
        try {
          const key = String(_url?.searchParams?.get('key') ?? '').toLowerCase()
          let hit = null
          for (const job of jobs.values()) {
            if (String(job.id).toLowerCase().startsWith(key) && key.length >= 6) { hit = job; break }
          }
          if (!hit) { sendJson(response, 404, { ok: false, error: '没有这个插图' }); return }
          if (hit.state !== 'done' || !hit.byteLength) { sendJson(response, 404, { ok: false, error: '这张还没画好' }); return }
          sendImage(response, hit, request.headers.range)
        } catch (error) {
          sendJson(response, 404, { ok: false, error: String(error?.message ?? error) })
        }
        return
      }

      if (action === 'cards') {
        try {
          const cards = await listCardEntries(deps.tavern)
          sendJson(response, 200, { ok: true, cards, source: typeof deps.tavern?.listCards === 'function' ? 'tavern-api' : 'directory' })
        } catch (error) {
          sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
        }
        return
      }

      if (action === 'job-detail') {
        const job = getJob(String(_url?.searchParams?.get('id') ?? ''))
        if (!job) { sendJson(response, 404, { ok: false, error: '没有这个作业' }); return }
        sendJson(response, 200, { ok: true, job: consoleJob(job) })
        return
      }

      if (action === 'redraw') {
        try {
          const src = getJob(String(body?.jobId ?? ''))
          if (!src) { sendJson(response, 404, { ok: false, error: '找不到原图' }); return }
          const sessionId = String(body?.sessionId ?? lastSessionId ?? '')
          const card = await currentCard(sessionId)
          const defs = await scopeForTurn(definitions, { gameId: sessionId, card, logger })
          const askedRaw = String(body?.prompt ?? src.params?.rawTag ?? src.params?.tag ?? '')
          const fresh = await startJob({
            tag: normalizePrompts(expandRosterCalls(askedRaw, defs, config.traitMode, { style: rosterStyle(config, styleWorkflow(config, src.workflowId)) }), defs, { backend: config.imageBackend, style: rosterStyle(config, styleWorkflow(config, src.workflowId)) }),
            rawTag: askedRaw,
            artist: src.params?.artist,
            negative: String(body?.negative ?? src.params?.negative ?? ''),
            model: src.workflowId,
          }, { label: '重画' })
          logger.info?.('dsh-tavern-image: 重画 ' + src.id.slice(0, 8) + ' → ' + fresh.id.slice(0, 8))
          sendJson(response, 200, { ok: true, jobId: fresh.id, job: consoleJob(fresh) })
        } catch (error) {
          sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
        }
        return
      }

      if (action === 'improve-prompt') {
        try {
          const src = getJob(String(body?.jobId ?? ''))
          const current = String(body?.prompt ?? src?.positive ?? '')
          const instruction = String(body?.instruction ?? '')
          // 和 planMessage 一样：没单独指定就跟随 Tavern 的默认后台模型
          const fallback = await backgroundModel(body?.sessionId ?? lastSessionId)
          const provider = String(config.plannerProvider || fallback?.provider || '')
          const model = String(config.plannerModel || fallback?.model || '')
          if (!provider || !model) { sendJson(response, 400, { ok: false, error: '还没选规划用的模型，且 Tavern 设置里也没有「默认后台模型」（设置页 → 规划）' }); return }
          const system = [
            '你是绘图提示词编辑。',
            '只输出修改后的英文 Tag 串，一行，不要解释、不要加引号、不要换行。',
            '保留原有的人物身份与画风 Tag，只按用户要求增删调整。',
          ].join('\n')
          const ask = [
            '现有提示词：',
            current,
            '',
            '用户要求：' + (instruction || '让画面更贴合剧情、细节更丰富'),
            '',
            '只输出修改后的提示词。',
          ].join('\n')
          const out = await runPlanner(deps.llm, { provider, model, reasoningEffort: plannerEffortFor(fallback), system, text: ask, maxTokens: 1200, temperature: 0.7 })
          const next = String(out?.text ?? '').split('\n').map(l => l.trim()).filter(Boolean)[0] ?? ''
          if (!next) { sendJson(response, 400, { ok: false, error: '模型没返回内容' }); return }
          sendJson(response, 200, { ok: true, prompt: next })
        } catch (error) {
          sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
        }
        return
      }

      if (action === 'diag') {
        // 排查用：把浏览器侧量到的样式事实落盘，重启后也能看到（内存里的报告读不到）。
        try {
          const line = JSON.stringify({ at: new Date().toISOString(), body }) + '\n'
          await writeFile(join(ROOT, 'client-diag.jsonl'), line, { flag: 'a' })
        } catch { /* 诊断写盘失败不影响前端 */ }
        sendJson(response, 200, { ok: true })
        return
      }

      if (action === 'report') {
        const entry = { at: Date.now(), stage: String(body?.stage ?? 'unknown').slice(0, 80), data: body?.data ?? null }
        try { addClientReport(entry) } catch { /* 报告失败不影响前端 */ }
        // 同时落盘。原来只进内存，重启就没了 —— 而排查问题几乎总是发生在重启之后，
        // 所以 /report 来的东西一条都看不到（2026-10-25 因此误判过一轮）。
        try {
          await writeFile(join(ROOT, 'client-diag.jsonl'), JSON.stringify({ at: new Date().toISOString(), body }) + '\n', { flag: 'a' })
        } catch { /* 写盘失败不影响前端 */ }
        sendJson(response, 200, { ok: true })
        return
      }

      if (action === 'cancel') {
        const id = String(body?.id ?? '')
        if (getJob(id)) sendJson(response, 200, { ok: true, job: cancelJob(id) })
        else sendJson(response, 200, { ok: cancelTask(id) })
        return
      }

      if (action === 'design') {
        try {
          try { addClientReport({ at: Date.now(), stage: 'design-received', data: { hasCurrent: Boolean(body?.current), name: String(body?.current?.name ?? ''), briefLen: String(body?.brief ?? '').length } }) } catch {}
          const designed = await designCharacters({
            brief: String(body?.brief ?? ''),
            sessionId: String(body?.sessionId ?? lastSessionId ?? ''),
            useCard: body?.useCard !== false,
            photo: body?.data ? { data: body.data, mediaType: body.mediaType, name: body.name } : null,
            current: body?.current && typeof body.current === 'object' ? body.current : null,
          })
          sendJson(response, 200, { ok: true, people: designed.people, raw: designed.raw })
        } catch (error) {
          sendJson(response, 400, { ok: false, error: error?.message ?? String(error) })
        }
        return
      }

      if (action === 'vision') {
        try {
          const described = await describePhoto({
            data: body?.data, mediaType: body?.mediaType, name: body?.name, sessionId: body?.sessionId,
          })
          sendJson(response, 200, described)
        } catch (error) {
          sendJson(response, 400, { ok: false, error: error?.message ?? String(error) })
        }
        return
      }

      if (action === 'plan') {
        // 会话 id 的三级兜底。
        // 前端「给最新一条回复生图」发的是模块级的 lastSessionId，那个值只有从游玩页
        // 打开设置面板时才会被填上；从桌面设置直接进来时它是空字符串。
        // 空字符串会被 ?? 当成有效值，于是正文取不到、规划直接报「正文是空的」，
        // 界面上看起来就是点了没反应。所以这里要按「真的非空」来判断。
        const askedSession = String(body?.sessionId ?? '').trim()
        const sessionId = askedSession
          || String(config.cardStateSession ?? '').trim()
          || String(lastSessionId ?? '').trim()
          || String(lastActiveGameId ?? '').trim()
        if (!String(body?.text ?? '').trim() && sessionId) {
          const fromSession = messageTextFrom(sessionId, String(body?.messageId ?? ''))
          if (fromSession) body.text = fromSession
        }
        // 连哪一局都不知道，就别往下走了：给一句能照着做的提示，而不是含糊的失败。
        if (!sessionId && !String(body?.text ?? '').trim()) {
          void appendBridgeDiag('plan-error', { asked: askedSession, error: '不知道是哪一局' })
          sendJson(response, 400, {
            ok: false,
            error: '不知道要给哪一局生图：先在酒馆里打开那一局的对话，或者在「变量状态」里选一局（选过会记住）。',
          })
          return
        }
        try {
          const plan = await planMessage({
            text: String(body?.text ?? ''),
            messageId: String(body?.messageId ?? ''),
            turn: body?.turn,
            count: body?.count,
            sessionId,
            manual: body?.manual === true,
          })
          void appendBridgeDiag('plan-result', {
            turn: plan?.turn, plans: (plan?.plans ?? []).length, skipped: Boolean(plan?.skipped),
            reason: String(plan?.reason ?? '').slice(0, 160), error: String(plan?.error ?? ''),
            origin: 'console', sessionId,
          })
          sendJson(response, 200, { ok: true, plan, plans: plan.plans, raw: plan.raw ?? '', error: plan.error ?? null })
        } catch (error) {
          // 手动生图以前失败得静悄悄：控制台上只闪一行小字，日志里什么都没有。
          // 记一行，下次直接看 bridge-diag.jsonl 就知道卡在哪一步。
          void appendBridgeDiag('plan-error', {
            asked: askedSession, used: sessionId, manual: body?.manual === true,
            error: String(error?.message ?? error),
          })
          sendJson(response, 400, { ok: false, error: error?.message ?? String(error) })
        }
        return
      }

      if (action === 'generate') {
        try {
          const job = await startJob({
            tag: String(body?.tag ?? ''), artist: String(body?.artist ?? ''), negative: String(body?.negative ?? ''),
            size: String(body?.size ?? '竖图'), model: String(body?.workflow ?? ''),
          }, { label: '控制台试画' })
          sendJson(response, 200, { ok: true, jobId: job.id, job })
        } catch (error) {
          sendJson(response, 400, { ok: false, error: error?.message ?? String(error) })
        }
        return
      }

      sendJson(response, 404, { ok: false, error: 'not-found' })
    }



    return {
      consoleHtml, consoleState, handleConsole, readBody, sendImage,
      startJob, startReplacement, cancelJob, refresh, getJob: id => (id ? getJob(id) : null), findJob, publicJob,
      planFromTool, planMessage,
      currentConfig: () => config,
      // 手动配图：读这一轮的 textVersion 与正文，再交给官方桥 attach
      attachTurn: async ({ gameId, turn }) => {
        // 桥是异步装配的（要等 runtime 起来），用户手快时它可能还没就绪 —— 最多等 20 秒
        for (let waited = 0; !deps.bridge?.attachTurn && waited < 20000; waited += 200) {
          await new Promise(resolve => setTimeout(resolve, 200))
        }
        if (!deps.bridge?.attachTurn) return { attached: 0, error: 'Tavern 官方接口桥未安装（当前 Tavern 可能没有插件接口）' }
        if (!deps.tavern || typeof deps.tavern.getTurn !== 'function') return { attached: 0, error: '当前 Tavern 没有 tavern.getTurn' }
        const key = JSON.stringify([String(gameId), Number(turn)])
        let wait = settledTurnWaits.get(key)
        let settled
        let waited = Boolean(wait)
        if (wait) settled = await wait
        else {
          settled = await deps.tavern.getTurn({ gameId, turn })
          if (!settled) {
            wait = settledTurnWaits.get(key)
            if (wait) {
              waited = true
              settled = await wait
            }
          }
          if (!settled && !wait) {
            waited = true
            const controller = new AbortController()
            settledTurnWaitControllers.add(controller)
            const pending = (async () => {
              const deadline = Date.now() + 120000
              while (!controller.signal.aborted && !imageDisposed && Date.now() < deadline) {
                await new Promise((resolve, reject) => {
                  const timer = setTimeout(done, 1000)
                  function done() { cleanup(); resolve() }
                  function abort() { cleanup(); reject(controller.signal.reason || new Error('等待正文时插件已卸载')) }
                  function cleanup() { clearTimeout(timer); controller.signal.removeEventListener('abort', abort) }
                  controller.signal.addEventListener('abort', abort, { once: true })
                  if (controller.signal.aborted) abort()
                }).catch(() => {})
                if (controller.signal.aborted || imageDisposed) break
                try { settled = await deps.tavern.getTurn({ gameId, turn }) }
                catch { settled = null }
                if (settled) break
              }
              return settled || null
            })()
            settledTurnWaits.set(key, pending)
            wait = pending
            try { settled = await pending }
            finally {
              settledTurnWaitControllers.delete(controller)
              if (settledTurnWaits.get(key) === pending) settledTurnWaits.delete(key)
            }
          }
        }
        if (imageDisposed) return { attached: 0, error: '插件已卸载，停止等待正文' }
        if (!settled) return { attached: 0, error: '读不到这一轮（可能还没结算完，或轮次号不对）' }
        // 手动这条路也把「哪张卡」记下来（和自动那条共用一个缓存）
        rememberTurn(gameId, turn, settled.card)
        // 调试留档：把这一轮的原始正文原样落一份盘。
        // 用途是排查「界面上显示的和真正喂给规划的是不是同一份」——正文被正则吃掉一段、
        // 或者图片锚点句根本没出现在渲染结果里，只看界面是分不出来的。
        // 只覆盖 last-turn-text.txt 这一个文件，随时可以删。
        try {
          await writeFile(join(ROOT, 'last-turn-text.txt'), [
            'gameId=' + gameId,
            'turn=' + turn,
            'textVersion=' + settled.textVersion,
            'length=' + String(settled.text ?? '').length,
            'card=' + String(settled.card?.name ?? ''),
            '==================================================',
            String(settled.text ?? ''),
          ].join('\n'), 'utf8')
        } catch { /* 写不下来不影响生图 */ }
        return deps.bridge.attachTurn({ gameId, turn, textVersion: settled.textVersion, text: settled.text, manual: !waited || config.plannerEnabled === false, variables: settled.variables })
      },
    }
  })()
}

// =====================================================================
// 配置 / 工作流库 / 人物库
// =====================================================================

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw new Error(`${path} 读取失败：${error.message}`)
  }
}

async function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, path)
}

/**
 * 出图缓存放哪儿。
 *
 * 只认**目录名**：老配置里可能存着绝对路径（`...\data\tools\dsh-tavern-image\cache`），
 * 那份配置是插件住在插件文件夹时写的，照搬会把缓存又带回插件目录（插件一更新就没了）。
 * 所以一律取最后一段目录名，拼到数据目录下 —— 数据目录是唯一入口。
 */
export function cacheRoot(config) {
  const raw = String(config?.cacheDir ?? DEFAULTS.cacheDir ?? 'cache').trim() || 'cache'
  const name = basename(raw.replace(/\\/g, '/')) || 'cache'
  return join(DATA_DIR, name)
}

/**
 * 第一次用到人物库时，把老位置的 `definitions.json` 搬进数据目录。
 *
 * 幂等：新位置已经有文件就直接返回，绝不覆盖。老文件留在原地不动 ——
 * 万一回退到旧版插件，它照样能读到人设。
 * 返回 'present' / 'migrated' / 'none' / 'failed'，调用方可以据此打日志。
 */
let defsMigrationPromise = null
export function ensureDefsFile() {
  if (!defsMigrationPromise) {
    defsMigrationPromise = (async () => {
      try {
        if (existsSync(DEFS_PATH)) return 'present'
        const legacy = await readJson(DEFS_LEGACY_PATH, null)
        if (!legacy || typeof legacy !== 'object') return 'none'
        await mkdir(DEFS_DIR, { recursive: true })
        await writeJsonAtomic(DEFS_PATH, legacy)
        return 'migrated'
      } catch {
        // 搬不动也不能挡住出图：调用方继续用空库 + 老位置
        return 'failed'
      }
    })()
  }
  return defsMigrationPromise
}

function imageMediaTypeFromBytes(bytes) {
  if (!bytes || bytes.length < 4) return ''
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) return 'image/gif'
  return ''
}

/** 按配置生成 ComfyUI 的鉴权头。 */
function comfyHeaders(config) {
  const mode = String(config?.comfyAuthMode ?? 'none')
  if (mode === 'bearer' && config?.comfyAuthToken) return { authorization: 'Bearer ' + String(config.comfyAuthToken) }
  if (mode === 'basic' && config?.comfyAuthUser) {
    const raw = String(config.comfyAuthUser) + ':' + String(config.comfyAuthPass ?? '')
    return { authorization: 'Basic ' + Buffer.from(raw, 'utf8').toString('base64') }
  }
  return {}
}

/**
 * 取当前启用的画师串。多套里选一套（activeArtistSet 指向它），
 * 没选就用默认的 styleArtists；每套自己带 position（放最前 / 放最后）。
 */
function activeArtistText(config) {
  const fallback = { text: String(config?.styleArtists ?? ''), position: 'prefix', name: '默认', negative: String(config?.styleNegative ?? '') }
  const id = String(config?.activePreset ?? config?.activeArtistSet ?? '')
  if (!id) return fallback
  // 新版：画风预设
  const presets = Array.isArray(config?.stylePresets) ? config.stylePresets : []
  const p = presets.find(s => s && String(s.id) === id && s.enabled !== false)
  if (p && String(p.artist ?? '').trim()) {
    return { text: String(p.artist), position: p.position === 'suffix' ? 'suffix' : 'prefix', name: String(p.name ?? ''), negative: String(p.negative ?? '') }
  }
  // 兼容旧版：画师串多套
  const sets = Array.isArray(config?.artistSets) ? config.artistSets : []
  const hit = sets.find(s => s && String(s.id) === id && s.enabled !== false)
  if (hit && String(hit.text ?? '').trim()) {
    return { text: String(hit.text), position: hit.position === 'suffix' ? 'suffix' : 'prefix', name: String(hit.name ?? ''), negative: String(config?.styleNegative ?? '') }
  }
  return fallback
}

/** 扫描 workflows/ 目录，把配置里没有的文件补成条目（配置里的既有条目优先）。 */
async function scanWorkflows(config) {
  const configured = Array.isArray(config.workflows) ? config.workflows : []
  const byFile = new Map()
  for (const item of configured) if (item?.file) byFile.set(String(item.file).replace(/\\/g, '/'), item)
  // 数据目录优先，老位置兜底（搬家失败时老工作流也不会一下全消失）。同名只算一次。
  const files = []
  for (const dir of [WORKFLOW_DIR, WORKFLOW_LEGACY_DIR]) {
    const list = await readdir(dir).catch(() => [])
    for (const name of list) {
      if (!name.toLowerCase().endsWith('.json') || files.includes(name)) continue
      files.push(name)
    }
  }
  const merged = []
  for (const file of files.sort()) {
    const rel = `workflows/${file}`
    const existing = byFile.get(rel) ?? byFile.get(file)
    merged.push(existing
      ? { ...existing, file: rel }
      : { id: file.replace(/\.json$/i, ''), label: file.replace(/\.json$/i, ''), file: rel, match: [], sizes: null })
  }
  for (const item of configured) {
    if (!item?.file) continue
    const rel = String(item.file).replace(/\\/g, '/')
    if (!merged.some(entry => entry.file === rel)) merged.push({ ...item, file: rel, missing: true })
  }
  return merged
}

/** 配置里像密钥的字符串（key/token/secret…），诊断日志写盘前会把它们替换掉。 */
function collectSecretValues(value, out = [], depth = 0) {
  if (depth > 8 || !value || typeof value !== 'object') return out
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && /(key|token|secret|password|passwd|auth|bearer)/i.test(key) && item.length >= 6) out.push(item)
    else if (item && typeof item === 'object') collectSecretValues(item, out, depth + 1)
  }
  return out
}

async function loadConfig(overrides) {
  const file = await readJson(CONFIG_PATH, {})
  const config = { ...DEFAULTS, ...file, ...(overrides ?? {}) }
  config.comfyUrl = String(config.comfyUrl || DEFAULTS.comfyUrl).replace(/\/+$/, '')
  config.comfyMode = config.comfyMode === 'simple' ? 'simple' : 'workflow'
  config.comfySimple = normalizeComfySimpleConfig(config.comfySimple)
  config.promptPresets = normalizePromptPresets(config.promptPresets)
  if (!['auto', 'tags', 'natural', 'mixed'].includes(config.promptMode)) config.promptMode = 'auto'
  config.activePromptPreset = validPromptPresetId(config, String(config.activePromptPreset ?? '').slice(0, 80))
  config.promptManualPositive = String(config.promptManualPositive ?? '').slice(0, 4000)
  config.promptManualNegative = String(config.promptManualNegative ?? '').slice(0, 4000)
  config.jpegOutput = config.jpegOutput === true
  config.jpegQuality = Math.max(50, Math.min(100, Math.round(Number(config.jpegQuality) || 88)))
  config.jpegBackground = /^#?[0-9a-f]{6}$/i.test(String(config.jpegBackground ?? '')) ? ('#' + String(config.jpegBackground).replace(/^#/, '')) : '#ffffff'
  config.injectWeight = Number(config.injectWeight) || 0
  config.imageGenCount = Math.max(1, Math.min(6, Number(config.imageGenCount) || 2))
  config.imageChannels = normalizeChannels(config.imageChannels)
  config.imageConcurrency = Math.max(1, Math.min(4, Math.trunc(Number(config.imageConcurrency)) || 2))
  config.imageDisplayWidth = normalizeImageDisplayWidth(config.imageDisplayWidth)
  // 规划字段开关：老配置文件里没有这一项，或者只存了一半的键，都在这里补齐。
  config.planFields = normalizePlanFields(config.planFields)
  config.customSlots = normalizeCustomSlots(config.customSlots)
  return config
}

async function saveConfig(config) {
  const out = {}
  for (const key of Object.keys(DEFAULTS)) out[key] = config[key]
  out.workflows = (config.workflows ?? []).map(item => {
    const copy = { ...item }
    delete copy.discovered
    delete copy.error
    delete copy.summary
    return copy
  })
  const write = configWriteQueue.catch(() => {}).then(() => writeJsonAtomic(CONFIG_PATH, out))
  configWriteQueue = write.catch(() => {})
  await write
}

function normalizeCharacter(raw, index) {
  const item = {
    id: String(raw?.id ?? `characters-${index + 1}`),
    enabled: raw?.enabled !== false,
    name: String(raw?.name ?? ''),
    match: Array.isArray(raw?.match) ? raw.match.join(', ') : String(raw?.match ?? ''),
    continuity: String(raw?.continuity ?? ''),
    note: String(raw?.note ?? ''),
    inject: raw?.inject && typeof raw.inject === 'object' ? { ...raw.inject } : {},
    // 绑定到哪些卡（空 = 所有卡都能用）；可复用的通用服装 id
    cards: Array.isArray(raw?.cards) ? raw.cards.map(String) : splitTags(raw?.cards),
    outfitRefs: Array.isArray(raw?.outfitRefs) ? raw.outfitRefs.map(String) : splitTags(raw?.outfitRefs),
  }
  const traits = raw?.traits && typeof raw.traits === 'object' ? { ...raw.traits } : {}
  // 兼容最老的单字段写法
  if (!traits.face && raw?.appearance) traits.face = String(raw.appearance)
  for (const [oldKey, newKey] of Object.entries(LEGACY_TRAITS)) {
    if (traits[oldKey] && !traits[newKey]) traits[newKey] = traits[oldKey]
  }
  item.traits = {}
  for (const [key] of CHARACTER_TRAITS) item.traits[key] = String(traits[key] ?? '')
  const outfits = Array.isArray(raw?.outfits) ? raw.outfits.slice() : []
  if (!outfits.length && raw?.outfit) outfits.push({ id: 'o1', name: '常服', body: String(raw.outfit), default: true })
  item.outfits = outfits.map((outfit, j) => ({
    id: String(outfit?.id ?? `outfit-${index + 1}-${j + 1}`),
    name: String(outfit?.name ?? `服装 ${j + 1}`),
    upper: String(outfit?.upper ?? outfit?.body ?? ''),
    lower: String(outfit?.lower ?? ''),
    shoes: String(outfit?.shoes ?? ''),
    accessory: String(outfit?.accessory ?? outfit?.bodyBack ?? ''),
    full: String(outfit?.full ?? ''),
    back: String(outfit?.back ?? outfit?.fullBack ?? ''),
    negative: String(outfit?.negative ?? ''),
    enabled: outfit?.enabled !== false,
    default: outfit?.default === true,
  }))
  return item
}

function normalizeDefinition(kind, raw, index) {
  if (kind === 'characters') return normalizeCharacter(raw, index)
  const item = { id: String(raw?.id ?? `${kind}-${index + 1}`), enabled: raw?.enabled !== false }
  for (const field of DEFINITION_KINDS[kind].fields) {
    const value = raw?.[field]
    item[field] = typeof value === 'string' ? value : (Array.isArray(value) ? value.join(', ') : '')
  }
  item.inject = raw?.inject && typeof raw.inject === 'object' ? { ...raw.inject } : {}
  return item
}

export async function loadDefinitions() {
  await ensureDefsFile()
  const raw = await readJson(DEFS_PATH, null)
  const source = raw ?? {}
  return {
    version: 3,
    characters: (source.characters ?? []).map((item, i) => normalizeDefinition('characters', item, i)),
    settings: (source.settings ?? []).map((item, i) => normalizeDefinition('settings', item, i)),
    props: (source.props ?? []).map((item, i) => normalizeDefinition('props', item, i)),
    outfits: (source.outfits ?? []).map((item, i) => normalizeOutfit(item, i)),
  }
}

/** 保存前先备份：万一某次保存把角色写少了，还能从 cast-profiles/backups/ 捞回来。 */
async function backupDefinitions() {
  try {
    const current = await readJson(DEFS_PATH, null)
    if (!current || !Array.isArray(current.characters) || !current.characters.length) return
    const dir = DEFS_BACKUP_DIR
    await mkdir(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    await writeJsonAtomic(join(dir, 'definitions-' + stamp + '.json'), current)
    const files = (await readdir(dir).catch(() => [])).filter(n => /^definitions-/.test(n)).sort()
    for (const old of files.slice(0, Math.max(0, files.length - 12))) {
      await rm(join(dir, old), { force: true }).catch(() => {})
    }
  } catch { /* 备份失败不能挡住保存 */ }
}

/** 完全空的角色（没名字、没外貌、没任何字段）不能入库 —— 曾经因为解析失败写进过两个空白条目。 */
function isEmptyCharacter(character) {
  if (!character || typeof character !== 'object') return true
  if (String(character.name ?? '').trim()) return false
  if (String(character.traits?.face ?? '').trim()) return false
  return !Object.values(character.traits ?? {}).some(v => String(v ?? '').trim())
}


// =====================================================================
// 世界书：导入 / 导出 / 条目开关
// =====================================================================

/** 保留条目开关、正文与按需注入条件；旧条目默认常驻。 */
function normalizeWorldbook(raw) {
  if (typeof raw === 'string' && raw.trim()) {
    const chunks = raw.split(/\n{2,}/).map(s => s.trim()).filter(Boolean)
    return { name: '导入的世界书', entries: chunks.map((c, i) => ({ comment: '条目 ' + (i + 1), content: c, enabled: true, ...normalizeEntryActivation({}) })) }
  }
  if (!raw || typeof raw !== 'object') return null
  // ① 已经是本插件格式
  if (Array.isArray(raw.entries)) {
    return {
      name: String(raw.name ?? '生图世界书'),
      entries: raw.entries.map((e, i) => ({
        comment: String(e?.comment ?? e?.name ?? ('条目 ' + (i + 1))),
        content: String(e?.content ?? ''),
        enabled: e?.enabled !== false && e?.disable !== true,
        ...normalizeEntryActivation(e),
      })),
    }
  }
  // ② SillyTavern 世界书：{ entries: { "0": {...}, ... } } 或 { "名字": { entries: [...] } }
  const inner = typeof raw.entries === 'object' && !Array.isArray(raw.entries)
    ? raw.entries
    : (Object.values(raw)[0] && typeof Object.values(raw)[0] === 'object' && (Object.values(raw)[0].entries)
        ? Object.values(raw)[0].entries
        : null)
  if (inner) {
    const list = Array.isArray(inner) ? inner : Object.values(inner)
    const entries = list
      .filter(e => e && typeof e === 'object')
      .map((e, i) => ({
        comment: String(e.comment ?? e.name ?? ('条目 ' + (i + 1))),
        content: String(e.content ?? ''),
        enabled: e.enabled !== false && e.disable !== true,
        ...normalizeEntryActivation(e),
      }))
      .filter(e => e.content.trim())
    if (entries.length) return { name: String(raw.name ?? Object.keys(raw)[0] ?? '导入的世界书'), entries }
  }
  // ③ 纯数组
  if (Array.isArray(raw)) {
    const entries = raw
      .filter(e => e && typeof e === 'object')
      .map((e, i) => ({ comment: String(e.comment ?? e.name ?? ('条目 ' + (i + 1))), content: String(e.content ?? ''), enabled: e.enabled !== false && e.disable !== true, ...normalizeEntryActivation(e) }))
      .filter(e => e.content.trim())
    if (entries.length) return { name: '导入的世界书', entries }
  }
  return null
}

/**
 * 原子写 + 重试。Windows 上两个写入同时 rename 同一个目标会抛 EPERM，
 * 重试几次就过去了（那个抢占的写入通常几毫秒就结束）。
 */
/**
 * 直接覆盖写（不经过 rename）。
 *
 * 这个目录里 rename 覆盖已存在的文件会被系统拒绝（EPERM: operation not permitted），
 * 所以这里放弃"原子替换"，改成「先把旧内容存一份备份 → 直接写目标文件」。
 * 对世界书这种几 MB 以内的文件足够安全。
 */
/** 尺寸写成 "宽x高"；既接受 { width, height } 也接受已经格式化好的文字，缺值时返回空串。 */
function sizeLabel(size) {
  if (typeof size === 'string') return /^\d+x\d+$/.test(size) ? size : ''
  return size && Number.isFinite(size.width) && Number.isFinite(size.height) ? size.width + 'x' + size.height : ''
}

const SAFE_WRITE_BACKUPS = 12

async function writeJsonSafe(path, value, backupDir) {
  const text = JSON.stringify(value, null, 2)
  // 先备份旧的（失败不影响写入）
  try {
    const old = await readFile(path, 'utf8')
    if (old && backupDir) {
      await mkdir(backupDir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      const base = path.split(/[\\/]/).pop().replace(/\.json$/, '')
      await writeFile(join(backupDir, base + '-' + stamp + '.json'), old, 'utf8')
      // 只留最近 SAFE_WRITE_BACKUPS 份自动备份（只认这里生成的「名字-时间戳.json」，手动备份和文件夹不动）。
      const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const own = new RegExp('^' + escaped + '-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}\\.json$')
      const mine = (await readdir(backupDir).catch(() => [])).filter(name => own.test(name)).sort()
      for (const stale of mine.slice(0, Math.max(0, mine.length - SAFE_WRITE_BACKUPS))) await rm(join(backupDir, stale), { force: true }).catch(() => {})
    }
  } catch { /* 没有旧文件就没得备份 */ }

  let lastError = null
  for (let i = 0; i < 6; i++) {
    try {
      // 目标可能是只读的（打包时带的 0444 权限）——直接写会被系统拒绝（EPERM），先去掉只读
      await chmod(path, 0o644).catch(() => {})
      await writeFile(path, text, 'utf8')
      return true
    } catch (error) {
      lastError = error
      // 还是不行就删掉重写（目录本身是可写的，删得掉）
      if (i === 3) {
        try {
          const { rm } = await import('node:fs/promises')
          await rm(path, { force: true })
        } catch {}
      }
      await new Promise(r => setTimeout(r, 50 * (i + 1)))
    }
  }
  throw lastError ?? new Error('写入失败')
}

async function writeJsonRetry(path, value, tries = 6) {
  let lastError = null
  for (let i = 0; i < tries; i++) {
    try {
      await writeJsonAtomic(path, value)
      return true
    } catch (error) {
      lastError = error
      await new Promise(r => setTimeout(r, 40 * (i + 1)))
    }
  }
  throw lastError ?? new Error('写入失败')
}

async function saveDefinitions(definitions) {
  await ensureDefsFile()
  // ═══ 防清空闸门（2026-10-07）═══
  // 事故：有脚本带着空 body 调用 definitions 接口，把用户 5 个角色 + 4 套服装
  //       一次性覆盖成空。这里是最底层的写入口，所有路径都经过它，所以闸门放这。
  try {
    const before = await readJson(DEFS_PATH, null)
    const beforeChars = Array.isArray(before?.characters) ? before.characters.length : 0
    const nextChars = Array.isArray(definitions?.characters) ? definitions.characters.length : 0
    if (beforeChars > 0 && nextChars === 0) {
      throw new Error('refused: would empty ' + beforeChars + ' characters')
    }
  } catch (error) {
    if (String(error?.message ?? '').startsWith('refused:')) {
      // 记一笔到 backups（模块级没有 logger）
      try {
        await mkdir(DEFS_BACKUP_DIR, { recursive: true })
        await writeFile(join(DEFS_BACKUP_DIR, 'refused-empty-' + Date.now() + '.txt'),
          '已拒绝清空角色库：' + String(error.message) + '\n')
      } catch {}
      return false
    }
    // 读磁盘失败不该阻断正常保存
  }
  // 双保险：前端万一漏了，这里再挡一次
  if (Array.isArray(definitions?.characters)) {
    const kept = definitions.characters.filter(ch => !isEmptyCharacter(ch))
    if (kept.length !== definitions.characters.length) {
      /* 拦下空角色（模块级没日志器，静默处理） */
      definitions = Object.assign({}, definitions, { characters: kept })
    }
  }
  // 这里不能打日志：saveDefinitions 是模块级函数，logger / addClientReport 在 runtime 闭包里
  try {
    const before = await readJson(DEFS_PATH, null)
    // 只在"角色数变少"时留痕（那是需要事后追查的情况），且走文件而不是 logger
    const wasCount = Array.isArray(before?.characters) ? before.characters.length : 0
    const nowCount = Array.isArray(definitions?.characters) ? definitions.characters.length : 0
    if (wasCount > nowCount) {
      const dir = DEFS_BACKUP_DIR
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'characters-dropped-' + Date.now() + '.txt'),
        '角色数从 ' + wasCount + ' 减到 ' + nowCount + '\n' +
        '原来：' + (before.characters ?? []).map(c => c.name || '(无名)').join('、') + '\n' +
        '现在：' + (definitions.characters ?? []).map(c => c.name || '(无名)').join('、') + '\n', 'utf8')
    }
  } catch {}
  // 角色数变少时先备份并记一笔，方便事后追查
  try {
    const before = await readJson(DEFS_PATH, null)
    const wasCount = Array.isArray(before?.characters) ? before.characters.length : 0
    const nowCount = Array.isArray(definitions?.characters) ? definitions.characters.length : 0
    if (nowCount) {
      await backupDefinitions()
      if (wasCount > nowCount) {
        try {
          const dir = DEFS_BACKUP_DIR
          await mkdir(dir, { recursive: true })
          await writeFile(join(dir, 'characters-dropped-' + Date.now() + '.txt'),
            '角色数从 ' + wasCount + ' 减到 ' + nowCount + '\n' +
            '原来：' + (before.characters ?? []).map(c => c.name || '(无名)').join('、') + '\n' +
            '现在：' + (definitions.characters ?? []).map(c => c.name || '(无名)').join('、') + '\n', 'utf8')
        } catch {}
      }
    }
  } catch {}
  await writeJsonSafe(DEFS_PATH, {
    version: 3,
    characters: definitions.characters ?? [],
    settings: definitions.settings ?? [],
    props: definitions.props ?? [],
    outfits: definitions.outfits ?? [],
  }, DEFS_BACKUP_DIR)
  // 以前没写返回值，调用方 `if (!saved)` 会把「成功」当失败 ——
  // 「收进人物库」那类需要知道结果的路径必须有个明确的 true。
  return true
}

/** 从工作流里读几个"人看得懂"的事实：用了哪个底模、挂了哪些 LoRA、多少节点。 */

// =====================================================================
// 工作流：导入（ComfyUI API JSON）与节点自动识别
// =====================================================================

/**
 * 从 ComfyUI 的 API 格式 JSON 里认出一张工作流的"可调参数"。
 * 正/负面靠"谁连到采样器的 positive / negative 输入"判断，这是唯一可靠的办法。
 */
function detectWorkflow(nodes) {
  const bind = { positive: [], negative: [], seed: [], batch: [], size: [], steps: [], cfg: [], model: [], loras: [], sampler: [] }
  const list = Object.entries(nodes ?? {}).map(([id, node]) => ({ id, node }))
  const byType = (t) => list.filter(x => x.node?.class_type === t)

  // 这个节点里「可以写提示词的那个输入」：值必须是字面量字符串（连线的值是数组，别碰）。
  // 各家的文本节点叫法不一样：CLIPTextEncode 的 text、String Literal 的 string、还有
  // Text (Multiline)、PrimitiveNode、CR Text 之类，所以先按常见输入名猜，再退而求其次。
  const textInputsOf = (node) => {
    const inp = node?.inputs ?? {}
    const type = String(node?.class_type ?? '')
    const title = String(node?._meta?.title ?? '')
    // Text composition nodes often contain a literal delimiter alongside links. Never
    // bind the delimiter; follow the second (content) branch to the editable prompt.
    if (/StringConcatenate/i.test(type)) return Object.hasOwn(inp, 'string_b') ? ['string_b'] : []
    // 只有节点类型或标题明确表示文本节点时才认它，避免把模型名、路径、模式等
    // 任意字符串输入误判成可编辑提示词。
    const recognizedType = /(?:text|prompt|primitive|stringliteral|multiline)/i.test(type)
    const recognizedTitle = /(?:text|prompt|提示词|正向|负面|反向)/i.test(title)
    if (!recognizedType && !recognizedTitle) return []
    const preferred = ['text', 'text_g', 'text_l', 'string', 'string_a', 'string_b', 'prompt', 'content', 'value', 'positive', 'negative', 'source_text', 'user_prompt']
    const found = preferred.filter(key => typeof inp[key] === 'string' || Array.isArray(inp[key]))
    if (found.length) return found
    // 自定义文本节点可能用其他字段名；仅允许文本类节点回退，并排除明显的非文本字段。
    for (const [key, value] of Object.entries(inp)) {
      if (typeof value !== 'string') continue
      if (/name|path|file|url|id|seed|sampler|scheduler|model|ckpt|vae|clip|lora|dtype|device|precision/i.test(key)) continue
      found.push(key)
      break
    }
    return found
  }

  // 顺着连线往回找「真正写字的那一格」。
  // 有些工作流的编码节点本身不写文本，文本来自上游节点，例如：
  //   KSampler → 正向编码（无额外质量词）→ 全局主体提示词（ComfyUI 核心多行文本）
  // 此时可直接写的目标是 Text (Multiline)，而不是中间那个 CLIPTextEncode。
  // 只认字面量字符串，最多回溯 8 跳，带环保护。
  const resolveTextTargets = (startId) => {
    const seen = new Set()
    const queue = [{ id: String(startId ?? ''), hop: 0 }]
    const targets = []
    while (queue.length) {
      const { id, hop } = queue.shift()
      if (!id || !nodes[id] || seen.has(id) || hop > 8) continue
      seen.add(id)
      // A zeroed conditioning node explicitly means no negative prompt text.
      if (/ConditioningZeroOut/i.test(String(nodes[id]?.class_type ?? ''))) continue
      const inp = nodes[id].inputs ?? {}
      const keys = textInputsOf(nodes[id])
      // 同一节点上既有「连线输入」又有「字面量输入」时，只顺着连线往上游走。
      // 字面量那一格往往不是剧情，而是这个节点的配置项（分格规则、预设名、服务名），
      // 把剧情写进去会把工作流打坏（例如 PromptExpand 的 rule 是下拉框，写进去直接报
      // Value not in list）。真正的正文永远在连线尽头那个纯文本节点里。
      const linked = keys.filter(key => Array.isArray(inp[key]) && inp[key].length >= 2 && nodes[String(inp[key][0])])
      if (linked.length) {
        for (const key of linked) queue.push({ id: String(inp[key][0]), hop: hop + 1 })
      } else {
        for (const key of keys) {
          if (typeof inp[key] !== 'string') continue
          targets.push({ node: id, input: key })
          break
        }
      }
      if (!keys.length && hop < 8) {
        for (const key of ['conditioning', 'positive', 'negative']) {
          const value = inp[key]
          if (Array.isArray(value) && value.length >= 2 && nodes[String(value[0])]) queue.push({ id: String(value[0]), hop: hop + 1 })
        }
      }
    }
    return targets
  }

  // 采样器（各种 KSampler 变体）
  const samplerLinked = { positive: false, negative: false }
  const samplers = list.filter(x => /^KSampler/i.test(String(x.node?.class_type ?? '')))
  for (const { id, node } of samplers) {
    const inp = node.inputs ?? {}
    // 正/负面：采样器的 positive / negative 指到的节点；若那个节点只是中转（它的文本来自
    // 上游的 Text (Multiline) 之类），就继续往回找，写进真正能接受文本的那一格。
    for (const [role, key] of [['positive', 'positive'], ['negative', 'negative']]) {
      const link = inp[key]
      const srcId = Array.isArray(link) ? String(link[0]) : (typeof link === 'string' ? link : '')
      if (srcId && nodes[srcId]) samplerLinked[role] = true
      const targets = srcId && nodes[srcId] ? resolveTextTargets(srcId) : []
      bind[role].push(...targets)
    }
    if (typeof inp.noise_seed === 'number' || 'noise_seed' in inp) bind.seed.push({ node: id, input: 'noise_seed' })
    if (typeof inp.seed === 'number' || 'seed' in inp) bind.seed.push({ node: id, input: 'seed' })
    if ('steps' in inp) bind.steps.push({ node: id, input: 'steps' })
    if ('cfg' in inp) bind.cfg.push({ node: id, input: 'cfg' })
    if ('sampler_name' in inp || 'scheduler' in inp) bind.sampler.push({ node: id })
  }

  // 正/负面兜底：完全没有连线可循时，把整张图里的「文字格」找出来再分角色。
  // 先按节点标题判（"正向/正面/positive" vs "负面/反向/negative"），剩下的按
  // CLIPTextEncode 优先、再按出现顺序取前两个。这样 Text (Multiline)、String Literal
  // 这类非 CLIPTextEncode 的文本节点也能被认出来（见 issue：提示词位置无法选择）。
  if (!bind.positive.length || !bind.negative.length) {
    const taken = new Set([...bind.positive, ...bind.negative].map(x => String(x.node)))
    const slots = []
    for (const { id, node } of list) {
      if (taken.has(String(id))) continue
      const inputs = textInputsOf(node).filter(key => typeof node.inputs?.[key] === 'string')
      if (!inputs.length) continue
      const title = String(node?._meta?.title ?? '')
      const type = String(node?.class_type ?? '')
      for (const input of inputs) slots.push({
        id, input, type, rank: /CLIPTextEncode|TextEncode/i.test(type) ? 0 : 1,
        role: /负面|反向|negative/i.test(title) ? 'negative' : (/正向|正面|positive/i.test(title) ? 'positive' : ''),
      })
    }
    const titledNode = { positive: '', negative: '' }
    const needRole = {
      positive: !bind.positive.length && !samplerLinked.positive,
      negative: !bind.negative.length && !samplerLinked.negative,
    }
    for (const slot of slots) {
      const role = slot.role
      if (!role || !needRole[role]) continue
      if (!titledNode[role]) titledNode[role] = String(slot.id)
      if (titledNode[role] === String(slot.id)) bind[role].push({ node: slot.id, input: slot.input })
    }
    const groups = new Map()
    for (const slot of slots) {
      if (bind.positive.some(b => String(b.node) === String(slot.id)) || bind.negative.some(b => String(b.node) === String(slot.id))) continue
      const key = String(slot.id)
      if (!groups.has(key)) groups.set(key, { id: slot.id, rank: slot.rank, slots: [] })
      groups.get(key).slots.push(slot)
    }
    const rest = [...groups.values()].sort((a, b) => a.rank - b.rank)
    if (needRole.positive && !bind.positive.length && rest.length) bind.positive.push(...rest.shift().slots.map(({ id, input }) => ({ node: id, input })))
    if (needRole.negative && !bind.negative.length && rest.length) bind.negative.push(...rest[0].slots.map(({ id, input }) => ({ node: id, input })))
  }

  // 尺寸：EmptyLatentImage / 任何带 width+height 的节点
  const sizeNode = list.find(x => typeof x.node?.inputs?.width === 'number' && typeof x.node?.inputs?.height === 'number')
  if (sizeNode) bind.size.push({ node: sizeNode.id, input: 'width' })

  // batch
  const batchNode = list.find(x => 'batch_size' in (x.node?.inputs ?? {}))
  if (batchNode) bind.batch.push({ node: batchNode.id, input: 'batch_size' })

  // 底模
  for (const { id, node } of list) {
    const t = String(node?.class_type ?? '')
    const inp = node?.inputs ?? {}
    if (/CheckpointLoaderSimple|CheckpointLoader/i.test(t) && typeof inp.ckpt_name === 'string') bind.model.push({ node: id, input: 'ckpt_name' })
    else if (/UNETLoader/i.test(t) && typeof inp.unet_name === 'string') bind.model.push({ node: id, input: 'unet_name' })
    else if (/AnimaBoosterLoader/i.test(t) && typeof inp.model_name === 'string') bind.model.push({ node: id, input: 'model_name' })
  }

  // LoRA：每一个 LoraLoader 都列出来（用户可以在界面上改权重 / 停用）
  for (const { id, node } of byType('LoraLoader')) {
    const inp = node.inputs ?? {}
    bind.loras.push({
      node: id,
      input: 'lora_name',
      name: String(inp.lora_name ?? ''),
      strengthModel: Number(inp.strength_model ?? 1),
      strengthClip: Number(inp.strength_clip ?? inp.strength_model ?? 1),
      enabled: true,
    })
  }

  // 一张图里常有两个采样器（主采样 + 高清修复二次采样），它们各报一遍正负面，
  // 同一个目标就会被登记两次；去重，免得界面上出现两行一模一样的绑定。
  for (const key of Object.keys(bind)) {
    const seen = new Set()
    bind[key] = bind[key].filter((item) => {
      const sig = String(item?.node ?? '') + '|' + String(item?.input ?? '')
      if (seen.has(sig)) return false
      seen.add(sig)
      return true
    })
  }

  // 输出节点：SaveImage / PreviewImage 优先
  const out = list.find(x => /SaveImage|PreviewImage/i.test(String(x.node?.class_type ?? '')))
  return { bindings: bind, outputNode: out ? out.id : '' }
}

/** 把外部 JSON 规范成插件的工作流格式。接受 ComfyUI API JSON、已带 bindings 的、或裸节点表。 */
export function normalizeWorkflow(raw, fallbackName) {
  if (!raw || typeof raw !== 'object') return null
  // 已经是插件的格式
  if (raw.bindings && raw.prompt) {
    return {
      format: 'dsh-tavern-image-v1',
      name: String(raw.name ?? fallbackName ?? '导入的工作流'),
      prompt: raw.prompt,
      outputNode: String(raw.outputNode ?? ''),
      bindings: raw.bindings,
      digest: String(raw.digest ?? ''),
      materialMode: raw.materialMode === true,
    }
  }
  // ComfyUI API JSON：{ "3": {...}, "4": {...} } 或 { prompt: {...} }
  const nodes = raw.prompt && typeof raw.prompt === 'object' ? raw.prompt : (raw.workflow && typeof raw.workflow === 'object' ? raw.workflow : raw)
  const realNodes = {}
  for (const [id, node] of Object.entries(nodes)) {
    if (!node || typeof node !== 'object') continue
    if (typeof node.class_type !== 'string') continue
    realNodes[id] = node
  }
  if (!Object.keys(realNodes).length) return null
  const { bindings, outputNode } = detectWorkflow(realNodes)
  return {
    format: 'dsh-tavern-image-v1',
    name: String(raw.name ?? fallbackName ?? '导入的工作流'),
    prompt: realNodes,
    outputNode,
    bindings,
    digest: '',
    materialMode: raw.materialMode === true,
  }
}

function workflowSummary(raw) {
  const nodes = Object.values(raw?.prompt ?? {})
  const pick = (types, keys) => {
    for (const node of nodes) {
      if (!types.includes(node.class_type)) continue
      for (const key of keys) if (typeof node.inputs?.[key] === 'string') return node.inputs[key]
    }
    return ''
  }
  const sizeNode = nodes.find(node => typeof node.inputs?.width === 'number' && typeof node.inputs?.height === 'number')
  // 正负面的摘要：卡片上直接显示，一眼能看出这张给模型灌了什么
  const peek = (arr) => {
    const it = Array.isArray(arr) ? arr[0] : null
    if (!it) return ''
    const text = nodes.find(n => String(n.__id) === String(it.node))?.inputs?.[it.input || 'text']
    const raw = (raw0 && raw0.prompt && raw0.prompt[it.node] && raw0.prompt[it.node].inputs && raw0.prompt[it.node].inputs[it.input || 'text'])
    const v = raw ?? text ?? ''
    return String(v).replace(/\s+/g, ' ').slice(0, 60)
  }
  const raw0 = raw
  const positivePeek = peek(raw0?.bindings?.positive)
  const negativePeek = peek(raw0?.bindings?.negative)
  return {
    positivePeek,
    negativePeek,
    model: pick(['UNETLoader', 'CheckpointLoaderSimple', 'AnimaBoosterLoader'], ['unet_name', 'ckpt_name', 'model_name']),
    clip: pick(['CLIPLoader', 'DualCLIPLoader'], ['clip_name', 'clip_name1']),
    loras: nodes.filter(node => node.class_type === 'LoraLoader').map(node => node.inputs?.lora_name).filter(Boolean),
    base: sizeNode ? `${sizeNode.inputs.width}x${sizeNode.inputs.height}` : '',
    nodeCount: nodes.length,
  }
}

// =====================================================================
// 提示词处理
// =====================================================================

/** NovelAI 的 {}/[]/n::tag:: 权重语法 → SD 的 (tag:n)。 */
export function convertWeights(text) {
  let out = String(text ?? '')
  out = out.replace(/(-?\d+(?:\.\d+)?)::([^:]+)::/g, (_m, weight, tag) => {
    const value = Number(weight)
    if (!Number.isFinite(value)) return tag.trim()
    if (value <= 0) return `(${tag.trim()}:0.5)`
    return `(${tag.trim()}:${String(Math.min(2, Math.max(0.5, value))).slice(0, 5)})`
  })
  out = out.replace(/(\{+)([^{}]+)(\}+)/g, (_m, open, body, close) => {
    const depth = Math.min(4, Math.min(open.length, close.length))
    return `(${body.trim()}:${[0, 1.05, 1.1, 1.15, 1.2][depth]})`
  })
  // 方括号只剥括号保留内容：NAI 的 [[[artist:x]]] 在 SD 系里不该被当成降权
  out = out.replace(/(\[+)([^[\]]+)(\]+)/g, (_m, _open, body) => body.trim())
  return tidyTags(out)
}

export function stripWeights(text) {
  return tidyTags(String(text ?? '')
    .replace(/-?\d+(?:\.\d+)?::([^:]+)::/g, '$1')
    .replace(/[{}[\]]/g, ''))
}

function tidyTags(text) {
  return String(text).split(',').map(part => part.trim()).filter(Boolean).join(', ')
}

function splitTags(text) {
  return String(text ?? '').split(',').map(part => part.trim()).filter(Boolean)
}

/** 拆出"已经出现过的 tag"集合，用于避免重复注入。 */
function tagSet(text) {
  const set = new Set()
  const lower = String(text).toLowerCase().replace(/:\s*[\d.]+\s*(?=[,)]|$)/g, '')
  for (const part of lower.split(',')) {
    const tag = part.trim().replace(/^[([]+/, '').replace(/[)\]]+$/, '').trim()
    if (!tag) continue
    set.add(tag)
    const colon = tag.indexOf(':')
    if (colon >= 0) {
      const tail = tag.slice(colon + 1).trim()
      if (tail) set.add(tail)
    }
  }
  return set
}

function applyWeights(text, mode) {
  if (mode === 'keep') return String(text ?? '')
  return mode === 'strip' ? stripWeights(text) : convertWeights(text)
}

/** 人物库注入：提示词里出现某个定义的名字（或触发词）时，把它的稳定 tag 补齐。 */
/**
 * 名字是否作为**完整词**出现在正文里。
 * PR #14 修好了人物宏的精确匹配，但这里仍用 source.includes(key)：短别名会命中更长的名字
 * （Li 命中 Lina），于是把外貌/服装注入给错的人。
 * 规则：中文按子串（中文没有词边界），拉丁词加边界，避免短名吃掉长名。
 */
function containsNameToken(text, key) {
  const needle = String(key || '').trim()
  if (!needle) return false
  const source = String(text || '')
  if (!source) return false
  // 中文没有词边界，按子串判断即可
  for (const ch of needle) {
    const code = ch.codePointAt(0)
    if (code >= 0x4e00 && code <= 0x9fa5) return source.includes(needle)
  }
  // 拉丁词：前后不能紧邻字母、数字或下划线（否则 Li 会命中 Lina）
  const boundaryChars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_'
  const haystack = source.toLowerCase()
  const needleLower = needle.toLowerCase()
  let from = haystack.indexOf(needleLower)
  while (from >= 0) {
    const beforeOk = from === 0 || boundaryChars.indexOf(source[from - 1]) < 0
    const afterAt = from + needle.length
    const afterOk = afterAt >= source.length || boundaryChars.indexOf(source[afterAt]) < 0
    if (beforeOk && afterOk) return true
    from = haystack.indexOf(needleLower, from + 1)
  }
  return false
}
export function injectDefinitions(text, definitions, config = {}, options = {}) {
  const source = String(text ?? '')
  if (!source || !definitions) return { text: source, hits: [] }
  const have = tagSet(source)
  const added = []
  const hits = []
  const negatives = []
  const weight = Number(config.injectWeight) || 0
  const nsfw = NSFW_HINT.test(source)
  const back = BACK_VIEW.test(source)
  const full = FULL_FRAME.test(source)
  const natural = options?.style === 'natural'
  // 规划原文（options.raw，带宏）去掉宏后判断是不是裸露画面。没有原文时只看 nsfw：
  // 这里的文字已经展开了人物外貌，外貌里的 medium breasts 之类会让每张图都被当成裸露画面。
  const bareScene = Boolean(options?.raw) && BARE_SCENE.test(stripMacros(options.raw))
  const footText = stripMacros(options?.raw ?? source)
  const barefoot = BAREFOOT.test(footText)
  // 规划里的人物宏已经展开过的人，不再按名字重复注入；他的其他形态也不注入
  // （否则同一个人的两种外貌会同时出现）。
  const label = c => (splitTags(c?.match)[0] || String(c?.name ?? '')) + ' is '
  const fingerprint = c => [c?.traits?.face, c?.traits?.faceBack].map(v => String(v ?? '').trim()).filter(v => v.length >= 12)
  const expanded = (definitions.characters ?? []).filter(c => c && c.enabled !== false && (
    ['the woman', 'the man', 'a character'].some(who => source.includes(label(c) + who + ' in this scene')) ||
    fingerprint(c).some(f => source.includes(f))))
  // 人物的负面词作用于整张图：多人画面里 A 的「不要短发」会压掉 B 的短发。
  // 所以先按人收集，最后只在画面里只有一个库中人物时才用上。
  const personNegatives = []
  for (const character of definitions.characters ?? []) {
    if (!character || character.enabled === false) continue
    if (expanded.includes(character)) {
      hits.push(character.name || character.id)
      // 人物宏展开时负面词没地方放（宏只产出正向文字），在这里补回负向通道。
      const own = String(character.traits?.negative ?? '').trim()
      personNegatives.push(own && !PLACEHOLDER_VALUE.test(own) ? [own] : [])
      continue
    }
    if (expanded.some(other => sameCharacterFamily(character, other))) continue
    const keys = splitTags(character.match).length ? splitTags(character.match) : [character.name].filter(Boolean)
    if (!keys.some(key => containsNameToken(source, key))) continue
    hits.push(character.name || character.id)
    // 露的画面（nsfw 或写着洗澡/裸体/内衣）不自动补衣服：既不补「当前穿着」，也不补常穿。
    const bare = nsfw || bareScene || NOTHING_WORN.test(String(character.current?.outfit ?? '').trim())
    const recordedRaw = bare ? '' : resolveWearText(character, character.current?.outfit)
    const recorded = barefoot ? dropFootwear(recordedRaw) : recordedRaw
    const picked = characterTags(character, { nsfw, back, full, mode: config.traitMode, barefoot, noOutfit: Boolean(recordedRaw) || bare })
    // options.provenance：诊断用，记录每段注入文字来自哪个人物的哪个字段、作用于正向还是整图负向。
    if (Array.isArray(options?.provenance)) for (const origin of picked.origins ?? []) options.provenance.push({ stage: 'definition-injection', characterId: String(character.id ?? ''), characterName: String(character.name ?? ''), matchedBy: keys.find(key => key && source.includes(key)) ?? '', appliedScope: origin.channel === 'negative' ? 'whole-image-negative' : 'whole-image-positive', ...origin })
    if (natural) {
      const phrase = boundCharacterPhrase(character, picked, [], recorded)
      if (phrase && !source.includes(phrase)) added.push(phrase)
    } else for (const raw of [...picked.tags, recorded].filter(Boolean)) {
      // tag 写法里「当前穿着」也要写进去（以前只有自然语言写法带上它，tag 写法里这个人就没衣服了）。
      for (const tag of splitTags(raw)) {
        const key = tag.toLowerCase()
        if (!key || have.has(key)) continue
        have.add(key)
        added.push(weight > 0 && weight !== 1 ? `(${tag}:${weight})` : tag)
      }
    }
    // 人物的负面词（例如"不要画成小孩"）走负向通道，绝不进正向提示词
    personNegatives.push(picked.negative ?? [])
  }
  // 规划原文里调用了几个不同的库中人物（同一角色的不同形态算一个）。tag 写法下展开后的文字认不出人，所以看原文。
  const rawText = String(options?.raw ?? '')
  const calledNames = [...rawText.matchAll(/\$\{([\s\S]*?)\}\$/g)].map(m => { try { return String(JSON.parse('{' + m[1] + '}').name ?? '').trim().toLowerCase() } catch { return '' } }).filter(Boolean)
  const called = (definitions.characters ?? []).filter(c => c && c.enabled !== false && [c.id, c.name, ...splitTags(c.match)].some(k => k && calledNames.includes(String(k).trim().toLowerCase())))
  const families = called.filter((c, i) => !called.slice(0, i).some(o => sameCharacterFamily(c, o)))
  // 画面里写着的东西不能出现在负面里（例如路人的 short black hair 对上负面的 short hair）。
  const chunks = source.toLowerCase().split(/[,\n]/).map(t => t.trim()).filter(Boolean)
  const shown = tag => { const words = tag.toLowerCase().split(/\s+/).filter(Boolean); return words.length > 0 && chunks.some(chunk => words.every(w => new RegExp('\\b' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').test(chunk))) }
  if (personNegatives.length === 1 && families.length <= 1) {
    for (const raw of personNegatives[0]) {
      for (const tag of splitTags(raw)) {
        const key = tag.toLowerCase()
        if (!key || negatives.includes(tag) || shown(tag)) continue
        negatives.push(tag)
      }
    }
  }
  for (const kind of ['settings', 'props']) {
    for (const def of definitions[kind] ?? []) {
      if (!def || def.enabled === false) continue
      const keys = splitTags(def.match).length ? splitTags(def.match) : [def.name].filter(Boolean)
      if (!keys.some(key => containsNameToken(source, key))) continue
      hits.push(def.name || def.id)
      for (const field of DEFINITION_KINDS[kind].fields) {
        if (field === 'name' || field === 'match') continue
        const enabled = def.inject?.[field]
        if (enabled === false) continue
        if (DEFAULT_OFF_FIELDS.has(field) && enabled !== true) continue
        const value = String(def[field] ?? '').trim()
        if (!value) continue
        for (const tag of splitTags(value)) {
          const key = tag.toLowerCase()
          if (!key || have.has(key)) continue
          have.add(key)
          added.push(weight > 0 && weight !== 1 ? `(${tag}:${weight})` : tag)
        }
      }
    }
  }
  // 赤脚画面：负面里压一下鞋（鞋拿在手里时不压）。
  if (barefoot && !SHOES_IN_HAND.test(footText)) for (const tag of ['shoes', 'footwear']) if (!negatives.includes(tag)) negatives.push(tag)
  return { text: added.length ? `${source}, ${added.join(', ')}` : source, hits, negatives }
}

// =====================================================================
// 编译工作流
// =====================================================================

function setBinding(prompt, items, value) {
  for (const item of items ?? []) {
    const node = prompt[item.node]
    if (node && Object.hasOwn(node.inputs, item.input)) node.inputs[item.input] = value
  }
}

function applySize(prompt, size, sizes) {
  const label = String(size ?? '').trim()
  // 「跟工作流」：一个像素都不改，用工作流节点里原本的宽高。
  // 有些工作流（比如 Krea2 这套）尺寸是精心配过的，插件不该用自己的默认画幅去覆盖它。
  if (!label || label === '跟工作流' || label === '工作流' || label === 'workflow' || label === '默认') return null
  let target = sizes?.[label] ?? null
  if (!target) {
    // 规划模型给的"832x1216"这类像素尺寸直接用
    const hit = /^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/i.exec(label)
    if (hit) target = { width: Number(hit[1]), height: Number(hit[2]) }
  }
  if (!target) return null
  const nodes = Object.values(prompt).filter(node => typeof node.inputs?.width === 'number' && typeof node.inputs?.height === 'number')
  if (!nodes.length) return null
  for (const node of nodes) { node.inputs.width = target.width; node.inputs.height = target.height }
  return target
}

/* ───────────────────────── 人物站位槽位 ─────────────────────────
 *
 * 要解决的问题：多人物工作流里，每个 LoRA 节点挂的是「第几个人的位置」，
 * 而不是「谁」。MOSS 这类工作流的地盘是按画面从左到右切的，节点上那个
 * 「人物编号」写的就是「我这张脸是左边的第几个」。
 *
 * 所以真正要填的是**位置号**，不是 LoRA 名 —— LoRA 名固定在节点上不动，
 * 因为 Alex 永远是 Alex，变的只是他这次站在画面第几位。
 *
 * 槽位就是这个映射：一个槽位 = 一个节点 + 一个参数 + 一个标签（这是谁）。
 * 标签给规划模型看，模型只返回「从左到右是谁」，位置号由这里算出来。
 * 槽位存在工作流文件里，跟着工作流走；换工作流就换一张表。
 */

/** 认得的「位置号」参数名。不同作者的多人节点叫法不一样，都试一遍。 */
const CAST_PARAM_NAMES = ['人物编号', '人物序号', '人物位置', 'person_index', 'personIndex', 'face_index']

/** LoRA 文件名里不像人名的词。抽标签时跳过，只是初始猜测，用户可以改。 */
const SLOT_LABEL_JUNK = new Set([
  'comfy', 'lora', 'locon', 'lycoris', 'safetensors', 'ckpt', 'pt', 'sdxl', 'xl',
  'pony', 'illustrious', 'noob', 'anime', 'style', 'character', 'v1', 'v2', 'v3',
  'lora', 'recommend', '推荐', '角色', '立绘', '模型', '滤镜', '默认', '新',
])

/**
 * 从 LoRA 文件名猜一个标签：`示例卡\example_alex-comfy-1800.safetensors` → `alex`。
 *
 * 猜错的代价只是用户改一下，猜不出来的代价是他得从头填，所以宁可疑。
 * 规则：按路径和分隔符切开，从后往前找第一个「不是纯数字、不在垃圾词表里」的片段。
 */
export function guessSlotLabel(file) {
  const base = String(file ?? '').split(/[\\/]/).pop().replace(/\.(safetensors|ckpt|pt|bin)$/i, '')
  const parts = base.split(/[-_\s.]+/).filter(Boolean)
  const name = [...parts].reverse().find(part => !/^\d+(\.\d+)?$/.test(part) && !SLOT_LABEL_JUNK.has(part.toLowerCase()))
  return name || base || ''
}

/**
 * 扫工作流，把「带位置号参数的节点」捞出来做成槽位表。
 *
 * 不写死节点类型：谁的节点、什么名字都不重要，只要有那个参数就是一个槽位。
 * 这样换别人的多人工作流（IPAdapter、局部重绘、别的 LoRA 串）也能用同一套。
 *
 * 位置按参数值排，不按节点 ID —— MOSS 那套里 #90 是 1 号、#18 是 3 号，
 * 按 ID 排会把 alex 当成第 1 个人。
 */
export function detectCastSlots(prompt) {
  const slots = []
  for (const [id, node] of Object.entries(prompt ?? {})) {
    const inputs = node?.inputs
    if (!inputs) continue
    const param = CAST_PARAM_NAMES.find(name => Object.hasOwn(inputs, name))
    if (!param) continue
    const value = Number(inputs[param])
    if (!Number.isFinite(value)) continue
    // 强度是配套开关：MOSS 在强度 0 时「原样传过去」，等于这个人不挂。
    // 没被用到的槽位靠它闭嘴，比改位置号安全（位置号有取值范围）。
    const strengthParam = Object.hasOwn(inputs, '强度') ? '强度'
      : (Object.hasOwn(inputs, 'strength_model') ? 'strength_model' : '')
    slots.push({
      node: String(id),
      param,
      strengthParam,
      order: value,
      label: guessSlotLabel(inputs['滤镜文件'] ?? inputs.lora_name ?? ''),
      file: String(inputs['滤镜文件'] ?? inputs.lora_name ?? ''),
    })
  }
  slots.sort((a, b) => a.order - b.order || (Number(a.node) || 0) - (Number(b.node) || 0))
  // 标签撞名会让「按名字找人」填错节点。撞了就加序号，让每个槽位都唯一。
  const seen = new Map()
  for (const slot of slots) {
    const key = slot.label || '槽位'
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    if (n > 1) slot.label = key + n
    if (!slot.label) slot.label = '槽位 ' + slot.order
  }
  return slots
}

/** 标签比较用的归一化：忽略大小写、空格、间隔号。`小艾·示例` 和 `小艾 维尔` 算同一个。 */
export function normSlotLabel(value) {
  return String(value ?? '').toLowerCase().replace(/[\s_·・.,，、\-]+/g, '')
}

/** 标签比较：完全相等，或者一方包含另一方（模型常写简称）。 */
function sameSlotLabel(a, b) {
  const x = normSlotLabel(a)
  const y = normSlotLabel(b)
  if (!x || !y) return false
  if (x === y) return true
  // 一方包含另一方也算：模型常写简称（`小艾` vs `小艾·示例`）。
  // 但太短的不能这么比，否则 `ann` 会把 `anna` 也吃掉。
  const [short, long] = x.length <= y.length ? [x, y] : [y, x]
  return short.length >= 2 && long.includes(short)
}

/**
 * 按模型给的顺序，把位置号填进对应节点。
 *
 * cast = ['小明','小艾','小芳'] 表示从左到右这三个人。
 * 于是小明那个节点的人物编号 = 1，小艾 = 2，小芳 = 3。
 *
 * 没被用到的槽位必须闭嘴（强度 0），否则它保留着上次的位置号，
 * 会和用到的槽位抢同一张脸 —— 表现就是「某个人被画了两遍」。
 *
 * 认不出的名字不报错、不拦出图：最多是这个人没挂上形象，比整张图不出好。
 */
export function applyCastSlots(prompt, slots, cast) {
  const list = Array.isArray(slots) ? slots : []
  const names = (Array.isArray(cast) ? cast : []).map(name => String(name ?? '').trim()).filter(Boolean)
  // cast 不是数组（压根没写这个标签）→ 一个字都不动，按工作流原本的配置出。
  if (!Array.isArray(cast) || !list.length) {
    return { applied: [], missing: names, off: [], untouched: !Array.isArray(cast) }
  }
  const used = new Set()
  const applied = []
  const missing = []
  names.forEach((name, index) => {
    // 两轮：先找名字完全一样的，再退一步找包含关系。
    //
    // 为什么必须分两轮：工作流里常有几个占位节点挂同一个 LoRA（强度 0，不生效），
    // 扫描时给它们加了序号（alex、alex2）。只比「包含」的话，一个 `alex`
    // 有可能先撞上 `alex2` 那个占位节点 —— 那就是把脸挂到一个不生效的槽位上，
    // 表现是「这个人根本没被换脸」，而且极难查。
    const pool = list.filter(item => !used.has(item.node))
    const target = normSlotLabel(name)
    const slot = pool.find(item => normSlotLabel(item.label) === target)
      ?? pool.find(item => sameSlotLabel(item.label, name))
    if (!slot) { missing.push(name); return }
    used.add(slot.node)
    const node = prompt?.[slot.node]
    if (!node?.inputs) return
    node.inputs[slot.param] = index + 1
    applied.push({ label: slot.label, node: slot.node, index: index + 1, name })
  })
  const off = []
  for (const slot of list) {
    if (used.has(slot.node)) continue
    const node = prompt?.[slot.node]
    if (!node?.inputs) continue
    if (slot.strengthParam && Object.hasOwn(node.inputs, slot.strengthParam)) {
      node.inputs[slot.strengthParam] = 0
      off.push({ label: slot.label, node: slot.node })
    }
  }
  return { applied, missing, off, untouched: false }
}

/**
 * 把模型给的一串字，按目标参数原本的类型转过去。
 *
 * 类型不问用户、不查表，直接看节点里原本是什么：原来是数字就转数字，
 * 原来是开关就认「是/否」，其余一律当文本。少一个要配的东西，就少一处能配错的地方。
 */
export function coerceSlotValue(raw, original) {
  const text = String(raw ?? '').trim()
  if (typeof original === 'number') {
    // 「第 2 位」「2 号」「2.0」都认：抠出第一个数就行。
    const hit = /-?\d+(?:\.\d+)?/.exec(text)
    if (!hit) return { ok: false, reason: '这里要数字，模型给的不是数字' }
    return { ok: true, value: Number(hit[0]) }
  }
  if (typeof original === 'boolean') {
    if (/^(false|0|no|off|否|关|不)$/i.test(text)) return { ok: true, value: false }
    if (/^(true|1|yes|on|是|开|要)$/i.test(text)) return { ok: true, value: true }
    return { ok: false, reason: '这里要开关值，模型给的认不出来' }
  }
  return { ok: true, value: text }
}

/** 工作流里的槽位表洗一遍：只留齐了名字 / 节点 / 参数的行。 */
export function normalizeWorkflowSlots(raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  const seen = new Set()
  for (const item of list) {
    const slot = normalizeSlotName(item?.slot)
    const node = String(item?.node ?? '').trim()
    const param = String(item?.param ?? '').trim()
    if (!slot || !node || !param) continue
    const key = slot.toLowerCase() + '@' + node + '.' + param
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      slot, node, param,
      fallback: String(item?.fallback ?? '').slice(0, 200),
      enabled: item?.enabled !== false,
    })
  }
  return out
}

/** 全局槽位名池：给界面列清单、给提示词写例子用。 */
export function normalizeCustomSlots(raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  const seen = new Set()
  for (const item of list) {
    const name = normalizeSlotName(item?.name ?? item)
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ name, hint: String(item?.hint ?? '').slice(0, 120), enabled: item?.enabled !== false })
  }
  return out
}

/**
 * 把槽位值填进节点。
 *
 * 一句话说明它在干什么：模型说「cw1 是 小明」，表里写着「cw1 → #90 的 人物编号」，
 * 这里就把「小明」按那个参数原本的类型转好，写进 #90。
 *
 * 三条不写成例外都行：
 *   - 槽位没返回值：有「没用到时写什么」就写它，没有就不动这个参数；
 *   - 节点或参数不存在：跳过，不报错，不拦出图（工作流换版本了对不上很正常）；
 *   - 值是连线的（数组）：绝不碰，那是图与图之间的连线，不是能填的字。
 */
export function applySlots(prompt, slots, values) {
  const list = Array.isArray(slots) ? slots : []
  const map = values && typeof values === 'object' && !Array.isArray(values) ? values : null
  const applied = []
  const skipped = []
  if (!list.length) return { applied, skipped, untouched: true }
  // values 是 null 表示「模型压根没提槽位」—— 这张图按工作流原本的配置出。
  // 注意跟「写了但某一项空着」不是一回事：那种情况走下面那行的兜底值。
  if (!map) return { applied, skipped, untouched: true }
  for (const slot of list) {
    if (slot.enabled === false) continue
    const name = String(slot.slot ?? '')
    const node = prompt?.[String(slot.node ?? '')]
    const param = String(slot.param ?? '')
    if (!node?.inputs || !param) continue
    const current = node.inputs[param]
    if (Array.isArray(current)) {
      skipped.push({ slot: name, node: String(slot.node), param, reason: '这个参数是连线，不能填字' })
      continue
    }
    if (!Object.hasOwn(map, name)) {
      const fallback = String(slot.fallback ?? '').trim()
      if (!fallback) continue
      const conv = coerceSlotValue(fallback, current)
      if (!conv.ok) { skipped.push({ slot: name, node: String(slot.node), param, reason: conv.reason }); continue }
      node.inputs[param] = conv.value
      applied.push({ slot: name, node: String(slot.node), param, value: conv.value, from: 'fallback' })
      continue
    }
    const conv = coerceSlotValue(map[name], current)
    if (!conv.ok) {
      skipped.push({ slot: name, node: String(slot.node), param, reason: conv.reason, value: map[name] })
      continue
    }
    node.inputs[param] = conv.value
    applied.push({ slot: name, node: String(slot.node), param, value: conv.value, from: 'model' })
  }
  return { applied, skipped, untouched: !map }
}

/**
 * 列出工作流里所有「能填的字」—— 界面上加槽位时用来选目标。
 * 连线的参数（数组）不算，那不是能填的东西。
 */
export function workflowParams(prompt) {
  const out = []
  for (const [id, node] of Object.entries(prompt ?? {})) {
    const inputs = node?.inputs
    if (!inputs || typeof inputs !== 'object') continue
    const fields = []
    for (const [name, value] of Object.entries(inputs)) {
      if (Array.isArray(value)) continue
      const type = typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'text'
      fields.push({ name, type, value: typeof value === 'string' ? value.slice(0, 90) : value })
    }
    if (!fields.length) continue
    out.push({ node: String(id), classType: String(node.class_type ?? ''), fields })
  }
  return out
}

/**
 * 老配置（castSlots，按位置号挂人）转成新的槽位表。
 * 名字直接用当时猜出来的标签 —— 那是用户看得懂的唯一线索。
 */
export function castSlotsAsSlots(castSlots) {
  return normalizeWorkflowSlots((Array.isArray(castSlots) ? castSlots : []).map(item => ({
    slot: item?.label, node: item?.node, param: item?.param, fallback: '', enabled: true,
  })))
}

/**
 * 工作流自己配的尺寸：第一个同时带数字 width / height 的节点（通常是 EmptyLatentImage）。
 * 用来告诉规划模型「这条工作流的真实分辨率是多少」，免得它按插件默认画幅瞎写一个 512x768。
 */
function workflowSizeOf(workflow) {
  const prompt = workflow?.prompt
  if (!prompt || typeof prompt !== 'object') return null
  for (const node of Object.values(prompt)) {
    const w = node?.inputs?.width
    const h = node?.inputs?.height
    if (typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0) return { width: w, height: h }
  }
  return null
}

function prepareImagePrompt({ workflow, params, config, definitions, onStage = null }) {
  const stage = (name, data) => { if (onStage) { try { onStage(name, data) } catch {} } }
  const tag = String(params.tag ?? '').trim()
  const artist = String(params.artist ?? '').trim()
  const backend = promptBackendContext(config, workflow)
  const mode = resolvePromptMode(config, backend)

  const rawBase = (params.artistPosition ?? config.artistPosition) === 'suffix'
    ? [tag, artist].filter(Boolean).join(', ')
    : [artist, tag].filter(Boolean).join(', ')
  const base = composePresetText([rawBase, String(config.promptManualPositive ?? '')].filter(Boolean).join(mode === 'tags' ? ', ' : '. '), config, backend)
  const provenance = onStage ? [] : null
  // 素材模式（workflow.materialMode）：提示词本身就是「人物 + 场景 + 剧情」的完整素材，
  // 角色库再补一遍外貌会把素材里「这一刻」的状态顶掉 —— 剧情里穿着皮甲，库里的常穿长袍
  // 会盖过去；剧情里肤色偏灰，库里的深棕色会盖过去。所以这一模式只留 settings / props，
  // 不注入角色。tag 写法的工作流（Krea2 那类靠宏展开的）不受影响。
  const injectTarget = workflow?.materialMode ? { ...definitions, characters: [] } : definitions
  const injected = injectDefinitions(base, injectTarget, config, { style: mode === 'natural' ? 'natural' : 'tags', provenance, raw: params.rawTag })
  // 自然语言模型（LLM 文本编码器）不认 (tag:1.2) 这种权重，总是去掉；tag 模型按设置处理。
  const positive = formatPromptForBackend(applyWeights(injected.text, mode === 'natural' ? 'strip' : config.weightMode), backend, mode)
  stage('compile-positive', { mode, artistPosition: params.artistPosition ?? config.artistPosition, artist, rawBase, afterPreset: base, afterInjection: injected.text, final: positive, hits: injected.hits, provenance })

  const workflowNegative = String(
    workflow?.bindings.negative?.length
      ? workflow.prompt[workflow.bindings.negative[0].node]?.inputs?.[workflow.bindings.negative[0].input] ?? ''
      : '',
  )
  const pluginNegative = [activeArtistText(config).negative, promptPresetNegative(config), config.promptManualNegative, String(params.negative ?? '')].filter(Boolean).join(', ')
  const baseNegative = workflow ? ({
    plugin: pluginNegative,
    workflow: workflowNegative,
    merge: [workflowNegative, pluginNegative].filter(Boolean).join(', '),
  }[config.negativeMode] ?? pluginNegative) : pluginNegative
  // 工作流自带的负面词和插件的负面词常有重叠（merge 模式），按逗号分段去重，保留第一次出现的位置。
  const seenNegative = new Set()
  const mergedNegative = [baseNegative, ...(injected.negatives ?? [])].filter(Boolean).join(', ').split(',').map(t => t.trim()).filter(t => {
    const key = t.toLowerCase()
    if (!key || seenNegative.has(key)) return false
    seenNegative.add(key); return true
  }).join(', ')
  const negative = formatPromptForBackend(mergedNegative, backend, mode)
  stage('compile-negative', { negativeMode: config.negativeMode, workflowNegative, pluginNegative, characterNegatives: injected.negatives ?? [], final: negative })
  return { positive, negative, hits: injected.hits }
}

export function compileChannelJob({ params, config, definitions, onStage = null }) {
  const prepared = prepareImagePrompt({ params, config, definitions, onStage })
  const dimensions = config.sizes?.[params.size]
  const pixels = /^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/i.exec(String(params.size ?? ''))
  const size = pixels ? { width: Number(pixels[1]), height: Number(pixels[2]) } : dimensions || { width: 832, height: 1216 }
  if (![size.width, size.height].every(value => Number.isInteger(value) && value >= 64 && value <= 8192)) throw new Error('图片尺寸需在 64–8192 像素之间')
  return { ...prepared, seed: randomInt(0, 2 ** 32), size, loras: [] }
}

export function compileJob({ workflow, params, config, definitions, onStage = null }) {
  const prompt = structuredClone(workflow.prompt)
  const { positive, negative, hits } = prepareImagePrompt({ workflow, params, config, definitions, onStage })

  setBinding(prompt, workflow.bindings.positive, positive)
  if (workflow.bindings.negative?.length) setBinding(prompt, workflow.bindings.negative, applyWeights(negative, config.weightMode))

  const seed = Number.isSafeInteger(workflow.fixedSeed) && workflow.fixedSeed >= 0
    ? workflow.fixedSeed
    : randomInt(0, 2 ** 47)
  if (workflow.bindings.seed?.length) setBinding(prompt, workflow.bindings.seed, seed)

  for (const node of Object.values(prompt)) {
    if (Object.hasOwn(node.inputs ?? {}, 'batch_size') && typeof node.inputs.batch_size === 'number') node.inputs.batch_size = 1
  }

  // 应用 LoRA：按工作流自己的 LoRA 列表（在「画风」页里改）写回节点。
  // 停用一条 = 把两个权重都设 0（ComfyUI 里 0 就等于不生效），而不是删节点，保证连线不坏。
  const loraApplied = []
  for (const lora of workflow.bindings.loras ?? []) {
    const node = prompt[lora.node]
    if (!node || !node.inputs) continue
    if (lora.enabled === false) {
      if (Object.hasOwn(node.inputs, 'strength_model')) node.inputs.strength_model = 0
      if (Object.hasOwn(node.inputs, 'strength_clip')) node.inputs.strength_clip = 0
      loraApplied.push({ name: lora.name || ('节点 ' + lora.node), off: true })
      continue
    }
    if (lora.name && Object.hasOwn(node.inputs, 'lora_name')) node.inputs.lora_name = String(lora.name)
    const sm = Number(lora.strengthModel)
    const sc = Number(lora.strengthClip)
    if (Number.isFinite(sm) && Object.hasOwn(node.inputs, 'strength_model')) node.inputs.strength_model = sm
    if (Number.isFinite(sc) && Object.hasOwn(node.inputs, 'strength_clip')) node.inputs.strength_clip = sc
    loraApplied.push({ name: lora.name || ('节点 ' + lora.node), model: sm, clip: sc })
  }
  // 注意：这里不能打日志 —— compileJob 是模块级导出函数，拿不到 runtime 的日志器。

  if (config.overrideSteps) {
    if (params.steps !== undefined && params.steps !== '') setBinding(prompt, workflow.bindings.steps, Number(params.steps))
    // cfg 在有些工作流里绑成 guidance
    const cfgValue = Number(params.cfg)
    if (params.cfg !== undefined && params.cfg !== '' && Number.isFinite(cfgValue)) {
      if ((workflow.bindings.guidance ?? []).length) setBinding(prompt, workflow.bindings.guidance, cfgValue)
      if ((workflow.bindings.cfg ?? []).length) setBinding(prompt, workflow.bindings.cfg, cfgValue)
    }
  }

  const size = applySize(prompt, params.size, workflow.sizes ?? config.sizes ?? null)
  // 人物站位：模型说「从左到右是谁」，这里把位置号填进对应节点。
  // 放在尺寸之后是为了让它在编译结果里排在最后 —— 它是这张图「谁站哪儿」的最终裁决，
  // 前面任何一步都不该再改它。
  const cast = applyCastSlots(prompt, workflow.castSlots, params.cast)
  // 通用槽位：模型说「cw1 是 小明」，表里写「cw1 → #90 的人物编号」，这里把值填进去。
  // 排在 cast 后面 —— 两套都配了的时候，用户手写的槽位表赢。
  const slots = applySlots(prompt, workflow.slots, params.slotValues)
  return { prompt, seed, positive, negative, size, hits, workflowId: workflow.id, loras: loraApplied, cast, slots }
}

/** 挑工作流：先看锁定 / 默认，再按外部传来的 model 匹配 id / label / match。 */
function pickWorkflow(workflows, config, model) {
  const key = String(model ?? '').trim()
  if (!config.lockWorkflow && key) {
    for (const wf of workflows) {
      if (wf.id === key || wf.label === key || (wf.match ?? []).includes(key)) return wf
    }
  }
  return workflows.find(wf => wf.id === config.defaultWorkflow)
    ?? workflows.find(wf => !wf.error)
    ?? workflows[0]
    ?? null
}

function sendJson(response, status, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  if (response.headersSent || response.writableEnded) return
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.byteLength, 'cache-control': 'no-store' })
  response.end(body)
}
