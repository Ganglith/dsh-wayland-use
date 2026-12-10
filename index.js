/**
 * dsh-wayland-use —— 给 Wayland（GNOME/Mutter）用的原生桌面工具
 *
 * 和旧 computer-use 的区别不是「换了个驱动」，而是换了套动作模型：
 *   1. 常驻后端。会话、PipeWire 流、剪贴板所有权只建一次，之后每一步都是
 *      个位数毫秒的 D-Bus 调用，不再每次冷启动。
 *   2. 一次调用干一串活。wayland_act 收一组步骤，本地连着跑完只回一张最终
 *      截图 —— 模型不必为「点一下、等一下、再点一下」付三次往返。
 *   3. 能按文字点。tesseract 把截图变成带坐标的文字，wayland_click_text
 *      直接命中目标，省掉「看一眼猜坐标」的回合。
 *
 * 不 import 任何外部包：profile 上下文里解析不到 @deepseek-ai/dsh-tools，
 * 一旦失败整个插件会静默挂掉，所以工具对象在这里按它的产出形状手搓。
 */

import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DAEMON = path.join(HERE, 'lib', 'daemon.py')

// ── 给 CUA（computer-use）铺路 ───────────────────────────────────────────────
// 本插件自己的截图走 daemon.py 的 Mutter ScreenCast → PipeWire，不受 lockdown
// 影响；但 DSH 自带的 computer-use / get_desktop_state 走的是一个独立 native
// 库（@trycua/cua-driver），它默认用 X11 后端抓屏，纯 Wayland 下必定拿到
//   X11Error { error_kind: Match, error_code: 8, major_opcode: 73, GetImage }
// 库内给的开关是 CUA_DRIVER_RS_ENABLE_WAYLAND=1（原文：
//   "Pure Wayland session: opt into the experimental Wayland backend by setting
//    CUA_DRIVER_RS_ENABLE_WAYLAND=1, or run the target under XWayland."）
//
// 关键实测：这个变量不是「加载 .so 时读一次」，而是在每次 create/抓屏时重新
// 读进程 environ —— 先 import native、之后再 setenv，仍然生效。所以在插件
// apply() 里直接设上就行，不必重启 DSH，也不必动桌面项或 start.sh。
//
// 打开后 CUA 的降级链是 ext-image-copy-capture-v1 → zwlr-screencopy → grim，
// GNOME 不提供前两个协议（libmutter 里零命中），所以最终落到 grim，而本机
// ~/.local/bin/grim 是通往 wayland-grab 的垫片 —— 整条路都不落盘。
function armCuaWayland() {
  if (process.env.CUA_DRIVER_RS_ENABLE_WAYLAND === '1') return 'already'
  process.env.CUA_DRIVER_RS_ENABLE_WAYLAND = '1'
  return 'set'
}
const ARMED_CUA = armCuaWayland()

// ── 后端进程 ────────────────────────────────────────────────────────────────

let proc = null
let seq = 0
let bootedAt = 0
const pending = new Map()
let buf = ''
let lastError = ''

const PY =
  process.env.DSH_WAYLAND_PYTHON ||
  ['/usr/bin/python3', 'python3'].find((p) => {
    try {
      if (p.startsWith('/')) return fs.existsSync(p)
      return true
    } catch {
      return false
    }
  }) ||
  'python3'

function env() {
  // 让 GStreamer/tesseract 之类少打点无关噪音
  return { ...process.env, GST_DEBUG: process.env.GST_DEBUG || '1' }
}

function killDaemon() {
  if (!proc) return
  try {
    proc.stdin.end()
  } catch {}
  try {
    proc.kill()
  } catch {}
  proc = null
}

function boot() {
  if (proc && !proc.killed) return proc
  const child = spawn(PY, [DAEMON], {
    env: env(),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: false,
  })
  proc = child
  bootedAt = Date.now()
  buf = ''

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (!line.trim()) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      const slot = pending.get(msg.id)
      if (!slot) continue
      pending.delete(msg.id)
      clearTimeout(slot.timer)
      if (msg.ok) slot.resolve(msg.result)
      else slot.reject(new Error(msg.error || '后端出错'))
    }
  })

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => {
    lastError = String(d).slice(-2000)
    // GStreamer 的 INFO 级日志没完没了，只留真的错误
    const bad = String(d)
      .split('\n')
      .filter((l) => /ERROR|Traceback|Error|错误/.test(l))
      .slice(-8)
      .join('\n')
    if (bad) trace(bad)
  })

  const die = (why) => {
    if (proc !== child) return
    proc = null
    for (const [id, slot] of pending) {
      pending.delete(id)
      clearTimeout(slot.timer)
      slot.reject(new Error(`后端退出（${why}）：${lastError.slice(-400)}`))
    }
  }
  child.on('exit', (code, sig) => die(sig || `code ${code}`))
  child.on('error', (e) => die(e.message))
  return child
}

/** 一次调用 = 一行 JSON 进来、一行 JSON 出去 */
function rpc(method, params = {}, timeoutMs = 30000) {
  const child = boot()
  const id = ++seq
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`${method} 超时（${timeoutMs}ms）`))
    }, timeoutMs)
    pending.set(id, { resolve, reject, timer })
    try {
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    } catch (e) {
      pending.delete(id)
      clearTimeout(timer)
      reject(e)
    }
  })
}

function trace(line) {
  try {
    const dir = path.join(os.tmpdir(), `dsh-wayland-${process.getuid?.() ?? 'u'}`)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.appendFileSync(path.join(dir, 'daemon.log'),
      `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
  } catch {}
}

// ── 工具定义（等价于 dsh-tools 的 defineTool，只借它的形状）────────────────

function specToJsonSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, node] of Object.entries(spec)) {
    const { required: isRequired, ...rest } = node
    properties[key] = rest
    if (isRequired) required.push(key)
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

function defineTool(options) {
  return {
    name: options.name,
    description: options.description,
    parameters: specToJsonSchema(options.parameters),
    output: { schema: options.output.schema, render: options.output.render },
    ...(options.presentCall ? { presentCall: options.presentCall } : {}),
    execute(args) {
      return options.execute(args || {})
    },
  }
}

const present = (title) => (args) => ({ card: 'generic', title, kind: 'other', rawInput: args })

const textOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  render: (_a, v) => [{ type: 'text', text: v.text }],
}

const shotOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' }, token: { type: 'string' } },
    required: ['text', 'token'],
  },
  render: (_a, v) => {
    const blocks = [{ type: 'text', text: v.text }]
    const ref = shots.get(v.token)
    if (ref) {
      shots.delete(v.token)
      blocks.push({ type: 'image', attachment: ref })
    }
    return blocks
  },
}

const shots = new Map()

/**
 * 截图落盘目录。存在的唯一理由：附件库只回一个 sha256 引用（
 * `~/.dsh/attachments/v1/objects/ab/abcd…`，无扩展名、按内容寻址），
 * 那个字符串对模型等于不可用 —— 不能 read_image、不能交给 PIL/opencv、
 * 不能当参数传给别的命令行工具。所以每次截图都先写一份带名字、带扩展名、
 * 带时间戳的副本到这里，并把**这个路径**写进返回文本。
 */
const SHOTS_DIR = process.env.DSH_WAYLAND_SHOTS
  || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'shots')
const LATEST = path.join(SHOTS_DIR, 'latest.jpg')

let shotSeq = 0
const pad2 = (n) => String(n).padStart(2, '0')

/** 写一份可寻址的截图副本，返回绝对路径；`latest.jpg` 永远指向最近一张 */
const SHOTS_KEEP = Number(process.env.DSH_WAYLAND_SHOTS_KEEP || 400)

function saveShotFile(data, tag) {
  const now = new Date()
  const day = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
  const dir = path.join(SHOTS_DIR, day)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stamp = `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
  const slug = String(tag || 'shot').replace(/[^\w\u4e00-\u9fa5-]+/gu, '_').slice(0, 24)
  const file = path.join(dir, `${stamp}-${String(++shotSeq).padStart(3, '0')}-${slug}.jpg`)
  fs.writeFileSync(file, data, { mode: 0o600 })
  try {
    fs.rmSync(LATEST, { force: true })
    fs.symlinkSync(file, LATEST)
  } catch {
    // 文件系统不支持软链就写一份真副本，latest.jpg 的承诺不能落空
    try { fs.writeFileSync(LATEST, data, { mode: 0o600 }) } catch {}
  }
  pruneShots()
  return file
}

/** 只留最近 SHOTS_KEEP 张，按天目录从旧到新删 —— 长期跑别把盘塞满 */
function pruneShots() {
  let all = []
  try {
    for (const d of fs.readdirSync(SHOTS_DIR, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const dir = path.join(SHOTS_DIR, d.name)
      for (const f of fs.readdirSync(dir)) {
        if (f.endsWith('.jpg')) all.push(path.join(dir, f))
      }
    }
  } catch { return }
  if (all.length <= SHOTS_KEEP) return
  all.sort()
  for (const f of all.slice(0, all.length - SHOTS_KEEP)) {
    try { fs.unlinkSync(f) } catch {}
  }
}

/** 把「图在哪」拼进返回文本 —— 这是模型唯一能看到文字的地方 */
function withPath(note, file, obj, opt = {}) {
  if (file) {
    return [
      note,
      `图文件：${file}`,
      obj ? `（附件对象：${obj}；最近一张固定是 ${LATEST}）` : `（最近一张固定是 ${LATEST}）`,
    ].filter(Boolean).join('\n')
  }
  // 没落盘的图照样能看（走附件渲染），只是手上没有路径。
  // 这行是为了让模型知道「要文件就再喊一声 save:true」，而不是以为图丢了。
  return [
    note,
    opt.noSaveNote || '（本次未落盘：需要可寻址的文件路径就传 save:true）',
  ].filter(Boolean).join('\n')
}

/**
 * 把 JPEG 交给附件库渲染；按 opts.save 决定是否落一份可寻址文件。
 *
 * 为什么默认不再无脑落盘：动作后的预览图（wayland_act）是**高频、一次性**的 ——
 * 一串点击每步都回一张，全是看完就扔，落盘纯属白烧 IO 和磁盘。真正需要文件路径的
 * 是「我要拿这张图去做别的事」那一刻，也就是 wayland_screenshot / 明确传 save:true。
 * 所以：截图工具落盘，动作预览不落盘，要文件时随时喊一声。
 * 唯一例外是附件库也失败 —— 那时不落盘模型就彻底看不到图了，兜底必须落。
 */
async function deliver(ctx, data, name, note, opts = {}) {
  const save = opts.save !== false
  let file = ''
  if (save) { try { file = saveShotFile(data, name) } catch {} }
  const attachments = ctx.get('attachments')
  if (attachments) {
    try {
      const [ref] = await attachments.saveImages([{
        data,
        mediaType: 'image/jpeg',
        name: name ? `${name}.jpg` : `screen-${Date.now()}.jpg`,
      }])
      const token = crypto.randomUUID()
      shots.set(token, ref)
      if (shots.size > 20) shots.delete(shots.keys().next().value)
      let obj = ''
      try { obj = attachments.imageHostPath?.(ref) || '' } catch {}
      return { text: withPath(note, file, obj, opts), token }
    } catch {}
  }
  // 附件库挂了：此时不落盘就等于图彻底消失，兜底必须写
  let fb = file
  if (!fb) {
    try { fb = saveShotFile(data, name) } catch {
      fb = path.join(os.tmpdir(), `dsh-wayland-${Date.now()}.jpg`)
      try { fs.writeFileSync(fb, data, { mode: 0o600 }) } catch { fb = '' }
    }
  }
  return { text: withPath(note, fb, '', opts), token: '' }
}

/**
 * 交出去的图宽超过这个数，宿主会自己降采样 —— 放大到超过它等于先放大再被压回来，
 * 比不放大更糊。所以本地就把宽度夹在这条线以内。
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 交出去的图宽超过这个数，宿主会自己降采样 —— 放大到超过它等于先放大再被压回来，
 * 比不放大更糊。所以本地就把宽度夹在这条线以内。
 */
const HOST_MAX_W = 1600

/**
 * 「这张没落盘」的统一说法。必须说出来 —— 否则模型看到图没带路径，
 * 会以为工具坏了或者图丢了，然后去翻 /tmp 找不存在的文件。
 * 把下一步告诉它：要文件就传 save:true。
 */
const NO_SAVE_NOTE =
  '（本次未落盘：需要可寻址的文件路径就传 save:true）'

/**
 * 讲清楚「这张图」和「逻辑坐标」怎么换算 —— 用户最容易踩的坑就是拿图上的像素
 * 当逻辑坐标去点，1600 宽的整屏图差着 0.96 倍，横向能偏出几十像素。
 */
const SIZE_NOTE = (r) => {
  const shown = r.size ? `${r.size[0]}×${r.size[1]}` : `${r.physical?.[0] ?? '?'}×${r.physical?.[1] ?? '?'}`
  const full = r.physical && r.size && r.size[0] !== r.physical[0]
    ? `原图 ${r.physical[0]}×${r.physical[1]}，已缩到 ${shown}`
    : `画面 ${shown}`
  const head = `坐标空间 ${r.logical?.[0] ?? '?'}×${r.logical?.[1] ?? '?'}（逻辑像素），${full}`
  const reg = Array.isArray(r.region) && r.region.length === 4 ? r.region : null
  if (!reg) return head
  const [rx, ry, rw, rh] = reg
  // 这张图覆盖的逻辑矩形 → 图上一点换回逻辑坐标的倍数（x/y 各算，宽高比可能不同）
  const kx = r.size && r.size[0] ? rw / r.size[0] : 1
  const ky = r.size && r.size[1] ? rh / r.size[1] : kx
  const map = `覆盖逻辑 x=${Math.round(rx)}..${Math.round(rx + rw)}、` +
    `y=${Math.round(ry)}..${Math.round(ry + rh)}；图上的点换回逻辑坐标：` +
    `逻辑 x = ${Math.round(rx)} + 图上px × ${kx.toFixed(3)}，` +
    `逻辑 y = ${Math.round(ry)} + 图上py × ${ky.toFixed(3)}`
  return `${head}。${map}`
}

/** 把后端返回的 base64 变成 Buffer，顺手拼一句人话 */
function unpack(r) {
  const buf = Buffer.from(r.data || '', 'base64')
  return { buf, kb: Math.round(buf.length / 1024) }
}

const STEP_DESC =
  '一步操作：{op:"click",x,y,button,count} | {op:"clickText",text,nth,scroll} | {op:"type",text} | ' +
  '{op:"key",combo} | {op:"move",x,y} | {op:"scroll",dx,dy} | {op:"wait",ms} | ' +
  '{op:"waitText",text,gone,timeoutMs} | {op:"launch",command} | {op:"sleep",seconds}'

const STEP_SPEC = {
  type: 'array',
  description: STEP_DESC,
  items: {
    type: 'object',
    additionalProperties: true,
    properties: {
      op: {
        type: 'string',
        enum: ['click', 'clickText', 'type', 'key', 'move', 'scroll', 'wait', 'waitText', 'launch', 'sleep'],
      },
      x: { type: 'number' },
      y: { type: 'number' },
      button: { type: 'string', enum: ['left', 'middle', 'right'] },
      count: { type: 'integer' },
      text: { type: 'string' },
      nth: { type: 'integer' },
      scroll: { type: 'boolean', description: 'clickText 找不到时自动翻页（默认 true）' },
      window: { type: 'string', description: 'clickText 前先把这个标题的窗口拉到前台（子串匹配）' },
      dismissDialog: {
        type: 'boolean',
        description: 'clickText 找不到时顺手处理挡路的屏幕共享授权弹窗（默认 true）',
      },
      acceptShare: {
        type: 'boolean',
        description: '处理授权弹窗时按哪一边：true（默认）按「共享/允许」放行，' +
          'false 按「取消」。远控（HopToDesk/ToDesk）要靠这个框拿画面，所以默认放行',
      },
      combo: { type: 'string' },
      dx: { type: 'number' },
      dy: { type: 'number' },
      ms: { type: 'number' },
      seconds: { type: 'number' },
      gone: { type: 'boolean' },
      timeoutMs: { type: 'number' },
      command: { type: 'string' },
      settleMs: { type: 'number', description: '这一步做完额外等多久（默认 90ms）' },
    },
    required: ['op'],
  },
}

export const name = 'wayland-use'
export const inject = ['tools']

export function apply(ctx) {
  const tools = [
    // ── 看 ──────────────────────────────────────────────────────────────────
    defineTool({
      name: 'wayland_screenshot',
      description:
        '截当前屏幕，图片直接给你看。**图上默认画着逻辑坐标刻度**（细红线，每 100 一格，' +
        '沿上边/左边标数字）：想看哪儿，扫一眼刻度直接读出坐标喂给 wayland_click_text / wayland_act，' +
        '不用从图上像素换算 —— 这是定位最省事也最准的路子。要干净的图传 grid: false。 屏幕静止时取的是缓存帧（约 2ms），刚操作过则是操作后的新画面。' +
        'region 可以只截一块（省 token，也更清楚）。' +
        '**默认不落盘**（落盘纯烧 IO，看图的场景占绝大多数）。' +
        '需要文件（存档、喂脚本、像素比对）就传 save:true：路径写在返回文本的「图文件：」那行，' +
        '目录 ~/.dsh/shots/<日期>/，最近一张永远是 ~/.dsh/shots/latest.jpg，' +
        '落下的就是上下文里这一张（同尺寸同内容，不会跟看到的对不上）。' +
        '还可以用 tag 给文件名加个标记，事后好找。\n' +
        '纯看文字用 wayland_read 更省，按文字点用 wayland_click_text 更快。\n' +
        '**网页内容别用这个**：浏览器里的东西优先用 browser_* 工具（browser_read / browser_screenshot / ' +
        'browser_click / browser_nav 等），它们读 DOM、拿真实文本、点元素不靠 OCR，又快又准。' +
        '只有在浏览器工具接不上（页面是 canvas、或者根本不在被接管的那个 Chrome 窗口里）时才回来截屏。',
      parameters: {
        region: {
          type: 'object',
          description: '只截这块：{x,y,w,h}，逻辑坐标',
          properties: {
            x: { type: 'number' }, y: { type: 'number' },
            w: { type: 'number' }, h: { type: 'number' },
          },
          required: ['x', 'y', 'w', 'h'],
        },
        text: {
          type: 'string',
          description: '按文字截图：把屏幕上写着这段字的**那一小块**抠出来放大。' +
            '比猜 region 靠谱 —— 你不用知道它对应的坐标，插件自己 OCR 找位置再裁。' +
            '看不清某行字、要看某个按钮上的小字，用这个。给了 text 就忽略 region',
        },
        nth: { type: 'integer', description: 'text 命中多处时取第几个（从上到下、从左到右），默认 0' },
        pad: { type: 'integer', description: 'text 截图时四周留多少逻辑像素的边，默认 8' },
        scale: {
          type: 'number',
          description: '再缩放多少（0.5 = 一半大）。放大看细节用 2。' +
            '输出宽度会被夹到 maxWidth 以内 —— 更大的图交出去也会被宿主降采样，' +
            '所以夹住是为了不让它白糊一遍',
        },
        maxWidth: { type: 'integer', description: '宽度上限，默认 1600（宿主能收的上限，超了会被降采样）' },
        grid: {
          type: 'boolean',
          description: '把逻辑坐标刻度画在图上（默认开）。刻度数字就是 wayland_click_text 能直接用的坐标，' +
            '不用自己从图上像素换算。要一张干净的图（比如做视觉比对、存证）就传 false',
        },
        gridStep: { type: 'integer', description: '刻度间隔，逻辑像素，默认 100' },
        save: {
          type: 'boolean',
          description: '把这张图落一份到磁盘并给出路径（默认 false）。' +
            '要存档、要喂给别的脚本、要做像素比对时才传 true —— 落的就是你现在看到的这张',
        },
        tag: {
          type: 'string',
          description: '落盘时的文件名标记（save:true 才用得上），比如 before-click、evidence-1',
        },
        window: { type: 'string', description: 'text 模式：只在这个标题含该片段的窗口里找' },
        freshMs: { type: 'integer', description: '最多等多久去等一帧更新的画面（默认 150）' },
      },
      output: shotOutput,
      presentCall: present('Wayland screenshot'),
      async execute(args) {
        if (args.text) {
          const r = await rpc('shot_text', {
            text: args.text,
            nth: args.nth ?? 0,
            pad: args.pad ?? 8,
            scale: args.scale ?? 0,
            window: args.window,
            freshMs: args.freshMs ?? 150,
          }, 60000)
          const { buf, kb } = unpack(r)
          const warn = r.verify && r.verify.ok === false
            ? `\n⚠️ 裁到的那块里没读到「${args.text}」，读到的是「${r.verify.got}」`
              + `\n（坐标和帧对不上了——画面在定位之后变过。改用 wayland_screenshot 的 region 直接截，或重试一次）`
            : ''
          return deliver(ctx, buf, args.tag || `text-${String(args.text).slice(0, 12)}`,
            `「${r.text}」那块（图 ${r.size?.[0]}×${r.size?.[1]}，放大 ${r.scale ?? 1} 倍，` +
            `${kb}KB，帧龄 ${r.ageMs}ms）— ${SIZE_NOTE(r)}${warn}`,
            { save: args.save === true, noSaveNote: NO_SAVE_NOTE })
        }
        if (args.region) {
          const r = await rpc('shot_crop', {
            x: args.region.x, y: args.region.y,
            w: args.region.w, h: args.region.h,
            scale: args.scale ?? 1,
            maxWidth: args.maxWidth ?? HOST_MAX_W,
            freshMs: args.freshMs ?? 150,
            grid: args.grid,
            gridStep: args.gridStep,
          })
          const { buf, kb } = unpack(r)
          const shrunk = r.scale && r.scale < (args.scale ?? 1) && (args.scale ?? 1) > 1
            ? `（要的 ${args.scale} 倍被夹到 ${r.scale} 倍：再大交出去也会被宿主降采样）`
            : ''
          return deliver(ctx, buf, args.tag || `region-${args.region.x}_${args.region.y}`,
            `截图（局部 ${args.region.w}×${args.region.h}，${kb}KB，帧龄 ${r.ageMs}ms）${shrunk} — ${SIZE_NOTE(r)}` +
            (r.note ? `\n${r.note}` : ''),
            { save: args.save === true, noSaveNote: NO_SAVE_NOTE })
        }
        // 要缩放时先拿原图（maxWidth 0），否则后端默认缩到 1536 宽、再缩一次
        // 就是缩小两遍，细节白白丢掉。
        const wantScale = args.scale ?? 1
        let r = await rpc('shot', {
          freshMs: args.freshMs ?? 150,
          maxWidth: wantScale !== 1 ? 0 : (args.maxWidth ?? 1536),
          grid: args.grid,
          gridStep: args.gridStep,
        })
        let { buf, kb } = unpack(r)
        let extra = ''
        if (wantScale !== 1) {
          // 源图宽（放大时看 physical，缩小时看当前图宽）
          const srcW = wantScale > 1 ? (r.physical?.[0] ?? r.size?.[0] ?? 0) : (r.size?.[0] ?? 0)
          const cap = Math.min(HOST_MAX_W, args.maxWidth && args.maxWidth > 0 ? args.maxWidth : HOST_MAX_W)
          let eff = wantScale
          if (wantScale > 1 && srcW > 0 && srcW * wantScale > cap) eff = cap / srcW
          if (eff !== 1) {
            // 缩放交给 daemon 那侧的 PIL：本机没有 ImageMagick（`magick`），
            // 以前 spawn('magick') 静默失败，缩放分支等于死代码。
            const tmp = path.join(os.tmpdir(), `dsh-wl-s-${process.pid}-${Date.now()}.jpg`)
            const out = tmp.replace(/\.jpg$/, `-x${eff.toFixed(4)}.jpg`)
            fs.writeFileSync(tmp, buf)
            await new Promise((res) => {
              const c = spawn(PY, ['-c', [
                'import sys',
                'from PIL import Image',
                'im = Image.open(sys.argv[1])',
                'w, h = im.size',
                'f = float(sys.argv[3])',
                'im = im.convert("RGB").resize((max(1, round(w * f)), max(1, round(h * f))), Image.LANCZOS)',
                'im.save(sys.argv[2], "JPEG", quality=92)',
              ].join('\n'), tmp, out, String(eff)], { stdio: 'ignore' })
              c.on('exit', res)
              c.on('error', res)
            })
            try {
              buf = fs.readFileSync(out)
              kb = Math.round(buf.length / 1024)
              if (r.size) {
                r.size = [Math.round(r.size[0] * eff), Math.round(r.size[1] * eff)]
              }
              fs.unlinkSync(out)
            } catch {}
            try { fs.unlinkSync(tmp) } catch {}
          }
          if (eff !== wantScale) {
            extra = wantScale > 1
              // 整屏放大：原图 2560 宽已经在宿主上限之上，任何放大都会被压回 1600。
              // 与其让调用方以为「放大了就清楚」，不如直说该换工具。
              ? `（整屏图最多交 1600 宽，放不到 ${wantScale} 倍；想看细节请用 text 或 region 只取那一块）`
              : `（要的 ${wantScale} 倍被夹到 ${eff.toFixed(2)} 倍）`
          }
        }
        return deliver(ctx, buf, args.tag || 'full',
          `截图（${kb}KB，帧龄 ${r.ageMs}ms）${extra} — ${SIZE_NOTE(r)}` +
          (r.note ? `\n${r.note}` : ''),
          { save: args.save === true, noSaveNote: NO_SAVE_NOTE })
      },
    }),

    defineTool({
      name: 'wayland_read',
      description:
        '把屏幕上的文字识别出来。想知道界面写了什么、或者要确认某个操作生效了，用它比截图省 token。' +
        '默认只给文字、不给坐标（要坐标加 coords: true），要看全整屏先别急着 max —— 找特定文字用 contains 过滤。\n' +
        '**网页内容优先用 browser_read**：它直接读 DOM，拿的是真实文本（不受字形、颜色、清除缓存影响），' +
        '也不占 OCR 时间。这个工具留给原生窗口（IDE、聊天客户端、系统设置）和浏览器工具接不上的情况。',
      parameters: {
        region: {
          type: 'object',
          description: '只看这块：{x,y,w,h}，逻辑坐标',
          properties: {
            x: { type: 'number' }, y: { type: 'number' },
            w: { type: 'number' }, h: { type: 'number' },
          },
          required: ['x', 'y', 'w', 'h'],
        },
        lang: { type: 'string', description: 'tesseract 语言包，默认 chi_sim+eng' },
        contains: { type: 'string', description: '只返回含这段文字的行' },
        coords: {
          type: 'boolean',
          description: '要不要带坐标，默认 false。要接着点某一条时才开 —— 不带坐标的行短一半，' +
            '而点击可以直接用 wayland_click_text 按文字点，多数时候用不上坐标',
        },
        max: { type: 'integer', description: '最多列几行，默认 60' },
      },
      output: textOutput,
      presentCall: present('Wayland read'),
      async execute(args) {
        const r = await rpc('ocr', {
          region: args.region, lang: args.lang,
        }, 40000)
        let items = r.items || []
        if (args.contains) {
          const n = String(args.contains).toLowerCase()
          items = items.filter((i) => i.text.toLowerCase().includes(n))
        }
        if (!items.length) return { text: '屏幕上没识别到文字（或者都写在图片里了，用 wayland_screenshot 看）' }
        const cap = Math.max(1, args.max ?? 60)
        const shown = items.slice(0, cap)
        const lines = args.coords
          ? shown.map((i) => `(${i.cx}, ${i.cy})  ${i.text}`)
          : shown.map((i) => i.text)
        const more = items.length > shown.length
          ? `\n…还有 ${items.length - shown.length} 段（要看得调大 max，或在 contains 里给关键词过滤）`
          : ''
        return {
          text: `识别到 ${items.length} 段文字（${r.ms}ms）：\n` +
            lines.join('\n') + more +
            (args.coords ? '' : '\n（要坐标给 coords: true；要直接点某一条用 wayland_click_text）'),
        }
      },
    }),

    defineTool({
      name: 'wayland_windows',
      description:
        '列出当前窗口：标题和矩形。想直接对某个窗口动手（比如先点它、截它那一块）时用它，比看截图猜快。' +
        '注意 Wayland 下拿不到「窗口在最前面的顺序」，active 表示当前有焦点。',
      parameters: {},
      output: textOutput,
      presentCall: present('Wayland windows'),
      async execute() {
        const r = await rpc('windows', {}, 15000)
        const ws = r.windows || []
        if (!ws.length) return { text: '没读到窗口（目标应用可能没开无障碍）' }
        const lines = ws.map((w) => {
          const t = w.title || '(无标题)'
          return `${w.active ? '*' : ' '} ${t}\n    ${w.width}×${w.height} @ (${w.x}, ${w.y})  [${w.role}]`
        })
        return { text: `${ws.length} 个窗口（* = 有焦点），${r.ms}ms：\n${lines.join('\n')}` }
      },
    }),

    // ── 动 ──────────────────────────────────────────────────────────────────
    defineTool({
      name: 'wayland_act',
      description:
        '一次做一串操作，只回最终截图。这是主力工具：点输入框、打字、回车、再点按钮，一次调用全干完，' +
        '不用一步步来。步骤在本地连续执行，不产生额外往返。\n' +
        '坐标用截图里看到的逻辑像素。shot=false 可以不要截图（纯键盘操作时更快）。\n' +
        '结果图**不落盘**（高频、看完就扔，落盘纯烧 IO）；真要留下这一张就传 save:true。\n' +
        '**浏览器里的操作别用这个**：先用 browser_* 工具（browser_nav / browser_click / browser_input / ' +
        'browser_read），它们直接操作 DOM，不靠坐标也不靠 OCR；只有在浏览器工具接不上时才退到点坐标。\n' +
        '例子：[{op:"click",x:400,y:60},{op:"type",text:"你好"},{op:"key",combo:"Return"}]',
      parameters: {
        steps: { ...STEP_SPEC, required: true },
        window: {
          type: 'string',
          description: '整串动作开始前先把标题含这段字的窗口拉到前台（子串匹配）；clickText 步没单独给 window 时沿用它',
        },
        shot: { type: 'boolean', description: '结束后要不要截图，默认 true' },
        freshMs: { type: 'integer', description: '等新画面最多多久（默认 250）' },
        acceptShare: {
          type: 'boolean',
          description: 'clickText 步遇到屏幕共享授权弹窗时按哪一边，默认 true（共享/放行）',
        },
        maxWidth: { type: 'integer', description: '结果截图宽度上限，默认 1536；要原图给 0' },
        grid: { type: 'boolean', description: '结果图上也画逻辑坐标刻度（默认开），要干净图传 false' },
        gridStep: { type: 'integer', description: '刻度间隔，逻辑像素，默认 100' },
        save: { type: 'boolean', description: '把这张结果图也落一份到磁盘并给出路径（默认 false，动作预览不落盘）' },
        tag: { type: 'string', description: '落盘时的文件名标记（save:true 才用得上），比如 after-click' },
      },
      output: shotOutput,
      presentCall: present('Wayland act'),
      async execute(args) {
        const steps = args.steps || []
        if (!steps.length) throw new Error('steps 不能为空')
        const r = await rpc('act', {
          steps,
          window: args.window,
          freshMs: args.freshMs ?? 250,
          acceptShare: args.acceptShare ?? true,
          maxWidth: args.maxWidth ?? 1536,
          grid: args.grid,
          gridStep: args.gridStep,
        }, 120000)
        const did = (r.steps || []).join(' → ')
        if (args.shot === false) return { text: `已执行：${did}（${r.ms}ms）`, token: '' }
        const { buf, kb } = unpack(r)
        return deliver(ctx, buf, args.tag || 'act',
          `已执行：${did}（动作 ${r.ms}ms，${kb}KB，帧龄 ${r.ageMs}ms）` +
          (r.note ? `\n${r.note}` : ''),
          { save: args.save === true, noSaveNote: '（动作预览不落盘；需要文件路径就传 save:true）' })
      },
    }),

    defineTool({
      name: 'wayland_click_text',
      description:
        '按屏幕上的文字点：识别 → 找到那段字 → 点它中心。不用先截图猜坐标。' +
        '找到多个时用 nth 选第几个（按从上到下、从左到右）。' +
        '当前视野没有就自己翻页继续找；要翻的是某个窗口里的内容时，用 window 给它标题字样。\n' +
        '**它是 OCR 驱动的，认中文还行、认图标不行，坐标也可能偏几十像素**。' +
        '所以两种情形别用它：① 目标是图标/开关/视频画面里的一块（没有文字，OCR 根本读不到）；' +
        '② 你已经在截图上看到了确切位置 —— 那就直接按刻度读坐标，用 wayland_act 的 ' +
        '{op:"click",x,y} 点过去，比让 OCR 先认一遍再点更准也更快。\n' +
        '**网页里的元素别用这个**：用 browser_click（要真实鼠标事件时）或 browser_eval，它们按 DOM 找元素，' +
        '不受字号、颜色、OCR 识别率影响。这个工具给原生窗口用。',
      parameters: {
        text: { type: 'string', required: true, description: '要点的文字（模糊包含即可，比如按钮上的字）' },
        nth: { type: 'integer', description: '第几个匹配，默认 0' },
        button: { type: 'string', enum: ['left', 'middle', 'right'], description: '默认 left' },
        count: { type: 'integer', description: '点几次，默认 1（2 = 双击）' },
        region: {
          type: 'object',
          description: '只在屏幕这块里找：{x,y,w,h}',
          properties: {
            x: { type: 'number' }, y: { type: 'number' },
            w: { type: 'number' }, h: { type: 'number' },
          },
          required: ['x', 'y', 'w', 'h'],
        },
        scroll: {
          type: 'boolean',
          description: '当前视野没有就自己滚动翻页继续找，默认 true（在长列表、长文档里找东西时靠它）',
        },
        maxPages: { type: 'integer', description: '最多翻几屏，默认 24' },
        delta: { type: 'number', description: '每屏滚多少，默认按区域高度自适应' },
        window: {
          type: 'string',
          description: '先把标题含这段字的窗口拉到前台再找（子串匹配，比如 "long.txt"）。' +
            '窗口被别的窗口盖住时必须给，否则滚轮翻的是上层窗口、永远找不到',
        },
        dismissDialog: {
          type: 'boolean',
          description: '找不到时顺手处理挡路的「屏幕共享授权」弹窗再找一遍，默认 true。' +
            '默认按「共享/允许」放行 —— 那个框是 HopToDesk/ToDesk 这类远控拿画面用的，' +
            '按掉它等于掐断别人的远程连接，所以只在确实要掐断时才把 acceptShare 设成 false',
        },
        acceptShare: {
          type: 'boolean',
          description: '处理授权弹窗时按哪一边，默认 true（共享/放行）。' +
            '设 false 则按「取消」—— 会掐断正在等授权的远控连接',
        },
      },
      output: textOutput,
      presentCall: present('Wayland click text'),
      async execute(args) {
        const r = await rpc('click_text', {
          text: args.text,
          nth: args.nth ?? 0,
          button: args.button || 'left',
          count: args.count ?? 1,
          region: args.region,
          scroll: args.scroll ?? true,
          maxPages: args.maxPages ?? 24,
          delta: args.delta,
          window: args.window,
          dismissDialog: args.dismissDialog ?? true,
          acceptShare: args.acceptShare ?? true,
        }, 120000)
        const pages = r.pages ? `，翻了 ${r.pages} 屏` : ''
        const fuzzy = r.fuzzy ? '（模糊命中，可能不是完全一样的那一条）' : ''
        return { text: `已点「${r.text}」@ (${r.x}, ${r.y})${pages}${fuzzy}（${r.ms}ms）` }
      },
    }),

    defineTool({
      name: 'wayland_key',
      description:
        '按一个组合键。键名用英文：ctrl / shift / alt / super、a-z、0-9、Return、Escape、Tab、' +
        'BackSpace、Delete、Up/Down/Left/Right、Home/End、PageUp/PageDown、F1-F12、space。' +
        '组合用 + 连：ctrl+shift+t。打中文/长文本用 wayland_act 的 type（走剪贴板，绕过输入法）。',
      parameters: {
        combo: { type: 'string', required: true, description: '比如 ctrl+v、super、Escape' },
      },
      output: textOutput,
      presentCall: present('Wayland key'),
      async execute(args) {
        await rpc('key', { combo: args.combo })
        return { text: `已按 ${args.combo}` }
      },
    }),

    defineTool({
      name: 'wayland_launch',
      description: '启动一个程序（在用户桌面上，不是后台守护）。比如 "nautilus"、"gnome-text-editor"、"firefox"。' +
        '启动前会先查它是不是已经在跑了 —— 已经在跑就直接复用、绝不再开一个（QQ/微信这类单实例程序被拉第二次会' +
        '弹登录窗，用户看到的是「明明开着又要我登录」）。真要再开一个实例就传 force=true。',
      parameters: {
        command: { type: 'string', required: true, description: '要跑的命令，可以带参数' },
        window: { type: 'string', description: '复用已有实例时顺手把它提到前台（窗口标题子串）' },
        raise: { type: 'boolean', description: '已经在跑时按命令名猜窗口标题并提到前台' },
        force: { type: 'boolean', description: '无视「已经在跑」，强行再起一个实例' },
      },
      output: textOutput,
      presentCall: present('Wayland launch'),
      async execute(args) {
        const r = await rpc('launch', {
          command: args.command, window: args.window,
          raise: args.raise ?? false, force: args.force ?? false,
        }, 20000)
        if (r.reused) {
          const who = (r.running || []).map(x => `${x.name}(pid ${x.pid})`).join('、')
          const w = r.window ? '，已提到前台' : (r.why ? `，但那窗口没提到前台：${r.why}` : '')
          return { text: `「${r.argv[0]}」已经在跑，没有再开新的：${who}${w}` }
        }
        return { text: `已启动 ${r.argv.join(' ')}（pid ${r.pid}）` }
      },
    }),

    defineTool({
      name: 'wayland_status',
      description: '后端状态自检：会话是否活着、屏幕尺寸、缩放、已收帧数。工具行为诡异时先看它。' +
        'reset=true 会重建会话（快捷键卡住、剪贴板被抢、点了没反应时可试）。',
      parameters: {
        reset: { type: 'boolean', description: '重建会话' },
      },
      output: textOutput,
      presentCall: present('Wayland status'),
      async execute(args) {
        if (args.reset) {
          const r = await rpc('reset', {}, 30000)
          return { text: `会话已重建：坐标空间 ${r.logical?.[0]}×${r.logical?.[1]}` }
        }
        const r = await rpc('status', {}, 15000)
        const agents = (r.remoteAgents || []).filter(
          (a, i, all) => all.findIndex((b) => b.agent === a.agent) === i,
        )
        return {
          text: [
            r.alive
              ? `会话：活着（闲置 ${r.idleTimeout ?? 20}s 后会自动收掉，省 CPU）`
              : '会话：已收掉（闲置回收/还没建；下一次调用会自动重建，约 0.3s）',
            `坐标空间：${r.logical?.join('×') ?? '?'}（逻辑）/ ${r.physical?.join('×') ?? '?'}（物理），缩放 ${Number(r.scale).toFixed(3)}`,
            `PipeWire 节点：${r.node ?? '-'}，已收 ${r.frames} 帧`,
            `JPEG 质量：${r.quality}`,
            `截图落盘目录：${SHOTS_DIR}（最近一张 ${LATEST}）`,
            `后端进程：${proc ? proc.pid : '未启动'}，运行 ${Math.round((Date.now() - bootedAt) / 1000)}s`,
            agents.length
              ? `本机远控在跑：${agents.map((a) => `${a.agent}(pid ${a.pid})`).join('、')}`
                + ' —— 「接受远程控制/共享屏幕」那个弹窗是它们调 portal 时弹的，不是本插件；'
                + '老是弹就打开它们的「无人值守/Wayland 免提示」设置，或直接关掉它们的传入连接。'
              : '',
            lastError ? `最近的后端错误：\n${lastError.slice(-500)}` : '',
          ].filter(Boolean).join('\n'),
        }
      },
    }),

    defineTool({
      name: 'wayland_dialogs',
      description:
        '查/关挡在最前面的系统授权弹窗（Wayland 屏幕共享、远程控制这类）。' +
        'close=true 会按 accept 指定的那一边：默认按「共享/允许」放行 —— 那个框是 HopToDesk/ToDesk ' +
        '这类远控拿画面用的，按掉它等于掐断别人的远程连接；真要掐断就把 accept 设成 false（按「取消」）。' +
        '不带参数只查不动。注意：屏幕文字里出现「远程控制」不等于有弹窗，' +
        '必须看到授权框的取消/共享按钮行才算。',
      parameters: {
        close: { type: 'boolean', description: '认出来就直接点掉' },
        accept: {
          type: 'boolean',
          description: '按钮按哪一边：默认 true = 共享/允许（放行，让远控能用）；false = 取消/拒绝',
        },
      },
      output: textOutput,
      presentCall: present('Wayland dialogs'),
      async execute(args) {
        const r = await rpc('dialogs', {
          close: !!args.close,
          accept: args.accept ?? true,
        }, 60000)
        const agents = (r.agents || []).map((a) => a.agent).filter((v, i, a) => a.indexOf(v) === i)
        if (!r.found) {
          return {
            text: [
              '屏幕上没有屏幕共享/远程控制授权弹窗。',
              agents.length ? `（本机在跑的远控：${agents.join('、')}）` : '',
              r.weak?.length
                ? `屏幕上只是出现了「${r.weak.join('、')}」这些字，但没看到授权框的按钮行 —— ` +
                  '那多半是聊天正文/网页里的字，不是弹窗。'
                : '',
            ].filter(Boolean).join(''),
          }
        }
        if (r.dismissed) {
          const side = r.accept === false ? '拒绝（远控会拿不到画面）' : '放行（远控照常可用）'
          return { text: `已处理弹窗：按了「${r.button}」—— ${side}。触发它的提示：${(r.mark || []).join('、')}` }
        }
        if (!args.close) {
          return {
            text: [
              `屏幕上确实有授权弹窗（${(r.mark || []).join('、')}）`,
              r.button ? `，按钮行是「${r.button}」` : '',
              '。要关掉就把 close 设为 true。',
              agents.length ? `\n本机在跑的远控：${agents.join('、')} —— 这类弹窗基本是它们调 portal 弹的。` : '',
            ].filter(Boolean).join(''),
          }
        }
        return {
          text: [
            `认到弹窗（${(r.mark || []).join('、')}），但没找到「${r.accept === false ? '取消' : '共享'}」按钮，没敢乱点。`,
            r.texts?.length ? `屏幕上的文字：\n${r.texts.join('\n')}` : '',
          ].filter(Boolean).join('\n'),
        }
      },
    }),
  ]

  // ── 抓图链路自检 ──────────────────────────────────────────────────────────
  // 这张机器上最容易坏的是「抓图链路」：lockdown 一开，Shell.Screenshot 与
  // portal Screenshot 全废，只剩内存流；CUA 又默认走 X11 后端。链路坏了
  // 表现成各种莫名其妙的报错，所以给个一眼看穿的自检工具。
  tools.push(defineTool({
    name: 'wayland_doctor',
    description:
      '自检抓图链路：报告 GNOME lockdown 状态、本插件后端是否活着、CUA 的 Wayland 开关、' +
      'grim/gnome-screenshot 垫片是否就位，并实地各截一张验证。' +
      '**抓图报错时先跑这个**，比逐个手工排查快得多。',
    parameters: {
      live: {
        type: 'boolean',
        description: '是否真的各截一张做实测（默认 true）。设 false 只查配置，不消耗抓屏',
      },
    },
    output: textOutput,
    presentCall: present('截图链路自检'),
    async execute(args) {
      const live = args.live !== false
      const lines = []
      const add = (ok, label, detail) => {
        lines.push(`${ok ? '✅' : '❌'} ${label}${detail ? ' — ' + detail : ''}`)
        return ok
      }

      // 1. lockdown 状态
      let lock = 'unknown'
      try {
        lock = execFileSync('gsettings',
          ['get', 'org.gnome.desktop.lockdown', 'disable-save-to-disk'],
          { encoding: 'utf8', timeout: 5000 }).trim()
      } catch {}
      lines.push(`ℹ️ disable-save-to-disk = ${lock}` +
        (lock === 'true' ? '（已开启：Shell.Screenshot / portal Screenshot 全废，只能用内存流）' : ''))

      // 2. 本插件后端 —— 先探一次把进程拉起来，否则这里永远读到「没起」
      let backErr = null
      try { await rpc('status', {}, 15000) } catch (e) { backErr = e }
      add(!backErr, 'wayland 后端', backErr
        ? `起不来: ${backErr && backErr.message}`
        : `进程 ${proc?.pid ?? '?'} 在跑`)

      // 3. CUA 开关
      add(process.env.CUA_DRIVER_RS_ENABLE_WAYLAND === '1',
        'CUA_DRIVER_RS_ENABLE_WAYLAND',
        process.env.CUA_DRIVER_RS_ENABLE_WAYLAND === '1'
          ? '已设 —— computer-use 走 Wayland 后端'
          : '未设 —— computer-use 会退到 X11，必定 X11Error{opcode:73 GetImage}')

      // 4. 垫片
      for (const [bin, why] of [
        ['grim', 'CUA Wayland 降级链最后一环，缺了会挂死'],
        ['gnome-screenshot', 'PIL.ImageGrab 降级链第一环'],
        ['wayland-grab', '本插件与所有垫片的真正实现'],
      ]) {
        let p = ''
        try { p = execFileSync('which', [bin], { encoding: 'utf8', timeout: 5000 }).trim() } catch {}
        add(!!p, bin, p ? `→ ${p}` : `不在 PATH（${why}）`)
      }

      // 4.5 落盘目录可写 —— 抓图能成但模型拿不到路径，几乎都是这一层坏了
      {
        let ok = false
        let why = ''
        try {
          fs.mkdirSync(SHOTS_DIR, { recursive: true, mode: 0o700 })
          const t = path.join(SHOTS_DIR, `.probe-${process.pid}`)
          fs.writeFileSync(t, 'ok')
          fs.unlinkSync(t)
          ok = true
          why = `可写；只在 save:true 时落盘，最近一张 ${LATEST}`
        } catch (e) {
          why = `不可写: ${e && e.message}（截图仍能看，但模型拿不到路径）`
        }
        add(ok, '截图落盘目录', `${SHOTS_DIR} — ${why}`)
      }

      // 5. 实地实测
      if (live) {
        const t0 = Date.now()
        try {
          const r = await rpc('shot', { maxWidth: 400 }, 30000)
          const data = Buffer.from(r.data || '', 'base64')
          const kb = Math.round(data.length / 1024)
          // doctor 要证明「落盘这条链是通的」，所以这里显式存一份（截图工具本身已不默认落盘）
          let probe = ''
          try { probe = saveShotFile(data, 'doctor') } catch {}
          add(!!r.data, '实测截图', `${r.size?.[0]}×${r.size?.[1]}，${kb}KB，${Date.now() - t0}ms`
            + (probe ? `，落在 ${probe}` : '')
            + (r.grid ? `，已画刻度（每 ${r.gridStep} 一格）` : '，未画刻度'))
        } catch (e) {
          add(false, '实测截图', `失败: ${e && e.message}`)
        }

        // CUA 单独实测：只在开关已设时做，否则必然是那声 X11Error
        if (process.env.CUA_DRIVER_RS_ENABLE_WAYLAND === '1') {
          const drv = path.join(os.homedir(), '.local/share/dsh-cua/node_modules/@trycua/cua-driver/dist/index.js')
          if (fs.existsSync(drv)) {
            const t1 = Date.now()
            // 用异步 spawn：同步等 90s 会把整个 DSH 主进程卡住
            const j = await new Promise((resolve) => {
              let buf = ''
              let done = false
              const finish = (v) => { if (!done) { done = true; resolve(v) } }
              let cp
              try {
                cp = spawn(process.execPath, [path.join(HERE, 'lib', 'cua-probe.mjs'), drv], {
                  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
                  stdio: ['ignore', 'pipe', 'pipe'],
                })
              } catch (e) {
                return finish({ ok: false, error: `spawn 失败: ${e && e.message}` })
              }
              cp.stdout.on('data', (d) => { buf += d })
              cp.stderr.on('data', () => {})
              const timer = setTimeout(() => {
                try { cp.kill('SIGKILL') } catch {}
                finish({ ok: false, error: '探针超时 90s（多半是 grim 垫片不在，CUA 降级链挂住）' })
              }, 90000)
              cp.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: `探针启动异常: ${e.message}` }) })
              cp.on('close', () => {
                clearTimeout(timer)
                const line = buf.trim().split('\n').filter(Boolean).pop() || ''
                try { finish(JSON.parse(line)) }
                catch { finish({ ok: false, error: `探针输出无法解析: ${line.slice(0, 160)}` }) }
              })
            })
            add(j.ok, 'CUA 实测', j.ok
              ? `${j.width}×${j.height}，${Math.round(j.bytes / 1024)}KB，${Date.now() - t1}ms`
              : String(j.error || '').slice(0, 160))
          } else {
            lines.push('ℹ️ CUA SDK 不在 ~/.local/share/dsh-cua，跳过实测')
          }
        }
      }

      const bad = lines.filter((l) => l.startsWith('❌')).length
      lines.push(bad === 0 ? '\n全部通道正常。' : `\n有 ${bad} 项异常，见上面 ❌ 行。`)
      return { text: lines.join('\n') }
    },
  }))

  for (const tool of tools) {
    try {
      ctx.tools.register(tool)
    } catch (e) {
      trace(`注册 ${tool.name} 失败: ${e && e.message}`)
      throw e
    }
  }
  trace(`已注册 ${tools.length} 个工具: ${tools.map((t) => t.name).join(', ')}`)
  trace(ARMED_CUA === 'set'
    ? 'CUA_DRIVER_RS_ENABLE_WAYLAND=1 已注入（本进程 environ），computer-use 抓屏改走 Wayland 后端'
    : 'CUA_DRIVER_RS_ENABLE_WAYLAND 已由外部环境提供，未覆盖')

  // 插件卸载时收掉后端，别留孤儿子进程
  const stop = () => killDaemon()
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('dispose', stop)
    } catch {}
  }
  process.on('exit', stop)
}

trace('模块已加载')
