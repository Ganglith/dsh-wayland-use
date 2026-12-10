# dsh-wayland-use

给 DeepSeek Harness 用的 **Wayland 原生桌面控制插件**。不走 xdotool / uinput / X11，
直接用 Mutter 的 `RemoteDesktop` + `ScreenCast` 两个 D-Bus 会话读写桌面，所以在纯
Wayland 会话下点击、按键、截图是真的生效，而不是只动 XWayland 的光标。

## 和 computer-use 比

DSH 自带的 computer-use（`@trycua/cua-driver`）默认走 X11 后端，纯 Wayland 会话下
`get_desktop_state` 直接失败：

```
X11Error { error_kind: Match, error_code: 8, bad_value: 1041,
           request_name: Some("GetImage") }
```

而且工具只在 PTC 会话作用域里可见（`agentPreset: ptc`），standard preset 的会话根本
看不到它。

| | wayland-use | computer-use |
| --- | --- | --- |
| 纯 Wayland | 原生，Mutter 会话直连 | 默认 X11，要先设 `CUA_DRIVER_RS_ENABLE_WAYLAND=1`，降级链最后还得靠 `grim` |
| GNOME `disable-save-to-disk` | 不受影响（见下） | 受，`grim` 那一环也得救 |
| 工具可见性 | 所有会话 | 只有 PTC preset |
| 截图 | 0.06s（缓存帧），带逻辑坐标刻度 | 0.5–1s |
| 输入 | 0.15s/步，可一次调用跑一串只回一张图 | 一步一次往返 |
| 按文字点击 | 有（OCR + 字符级对齐），不用猜坐标 | 无 |
| 依赖 | 只有 python3-gi + GStreamer | 41MB native 库 |

![桌面截图](assets/screenshot-desktop.png)

![OCR 带坐标读屏](assets/screenshot-read.png)

下面这张是 `wayland_read` 的产物：每个框是 OCR 认出的文字，框左上角 `文字 @x,y` 就是
可以直接喂给 `wayland_act` 的 `click` 的逻辑坐标。

## 为什么 GNOME 禁了截图落盘之后还抓得到

```sh
gsettings set org.gnome.desktop.lockdown disable-save-to-disk true
```

开了它之后所有「把截图存到某个路径」的入口全封死，不是权限问题，是 Shell 直接拒绝：
`org.gnome.Shell.Screenshot` → `Saving to disk is disabled`；portal 的
`org.freedesktop.portal.Screenshot` 只是转给同一个方法，于是表现更难受 —— 拿到
handle，`Response` 信号永不发出，调用方永远等不到回调。

本插件抓屏走的是另一条路：

```
org.gnome.Mutter.ScreenCast → PipeWire 视频流 → GStreamer jpegenc → 内存里的 Buffer
```

Shell 从头到尾没往磁盘写任何东西，这个开关管不到它。

## 安装

```sh
dsh plugin add https://github.com/Ganglith/dsh-wayland-use
```

或在 profile 的 `cordis.patch.yml` 里加：

```yaml
- insert:
    - id: wayland-use
      name: 'dsh-wayland-use'
```

DSH 的 HMR 会自动热载新的 patch，不用重启。**唯一例外**：`lib/daemon.py` 是子进程，
改完要 `pkill -f "daemon[.]py"`，下次调用时它会自己重新拉起。

系统依赖：`python3-gi`（Gio/GLib/Gst/PIL）、`gstreamer1.0-plugins-{base,good}`
（pipewiresrc / videoconvert / jpegenc）、`tesseract-ocr` + `tesseract-ocr-chi-sim`
（OCR，可选）。无 Node 侧依赖。

## 工具

| 工具 | 作用 |
| --- | --- |
| `wayland_screenshot` | 截图。`text` 按文字截图（不用猜坐标）、`region` 局部、`scale` 缩放、`grid` 刻度、`save` 落盘 |
| `wayland_read` | OCR 读出屏幕文字，`contains` 过滤，`coords: true` 才带坐标 |
| `wayland_windows` | 列窗口标题 + 矩形 + 焦点（AT-SPI） |
| `wayland_act` | **主力**：一次调用跑一串动作，只回一张最终截图 |
| `wayland_click_text` | 按文字找并点击，找不到自动翻页 |
| `wayland_dialogs` | 查/关挡在前面的屏幕共享授权弹窗 |
| `wayland_key` | 按组合键，如 `ctrl+a`、`super+Return` |
| `wayland_launch` | 启动程序；已经在跑就不再开新的（不然 QQ 会开新窗口重新登录） |
| `wayland_status` | 自检；`reset: true` 重建会话 |
| `wayland_doctor` | **抓图报错先跑这个**：lockdown 状态、后端进程、垫片是否就位、落盘目录，并实地截一张 |

`wayland_act` 的 step 支持 `click` `clickText` `type` `key` `move` `scroll` `wait`
`waitText` `launch` `sleep`，每步可带 `settleMs`。能用批量就别逐步来。

## 怎么定位：刻度画在图上

**每张截图默认画着逻辑坐标刻度** —— 每 100 逻辑像素一条半透明细红线，上边标横向、
左边标纵向，黑底绿字的数字就是逻辑坐标本身。

模型看图准、换算坐标不准。整屏图缩到 1536 或 1600 宽，逻辑宽也是 1536，看着像 1:1，
换台机器或改个 `maxWidth` 就不是了，中间还夹着 LANCZOS 重采样和 JPEG 重编码，自己乘
那个比例十次有两次偏几十像素，正好点空。刻度是画上去的，不依赖识别，无文字目标
（图标、开关、视频画面里的一块）也能用。

局部裁剪图的刻度**仍是整屏绝对坐标**：`region: {x:400,y:300,w:600,h:400}` 截出来的
那块，图上标的还是 400/500/600，直接能喂给 `wayland_act` 的 `{op:"click",x,y}`。

```js
// 看图，扫刻度读坐标，然后点过去
wayland_screenshot({ region: { x: 0, y: 0, w: 800, h: 500 } })
wayland_act({ steps: [{ op: "click", x: 110, y: 171 }] })
```

看不清楚就别猜 `region`：传 `text: "那行字里的几个词"`，插件自己 OCR 定位、把那块抠
出来按上限放大（实测 126×37 逻辑像素的一块放大 7.6 倍，字清清楚楚）。

**OCR 的坐标别当眼睛用**：同一帧里「目录」被报成 x=42，实际 x≈15。OCR 只适合判断
「这行字在不在」，要精确落点就按刻度读。

要干净的图（视觉比对、存证）传 `grid: false`，体积省约 35%（1536：276KB → 208KB）。

## 截图存哪

**默认不落盘**。看图是绝大多数场景，落盘纯烧 IO；需要文件的时候你一定是明确知道的
（存档、喂脚本、像素比对），那一刻传 `save: true`。

```js
wayland_screenshot({ region: {...}, save: true, tag: 'evidence-1' })
// → 图文件：~/.dsh/shots/2026-12-10/141850-001-evidence-1.jpg
```

为什么另存一份而不是用附件库的引用：附件库是内容寻址的（`objects/<sha256前2位>/<sha256>`，
无扩展名），那个字符串不能 `read_image`、不能交给 PIL、不能当参数传给别的命令。

- 目录 `~/.dsh/shots/<YYYY-MM-DD>/`，命名 `<HHMMSS>-<序号3位>-<tag>.jpg`
- `latest.jpg` 永远软链到最近一张 —— 想「刚才那张」不用记路径
- 只留最近 400 张，超了删最旧的；权限 0600 / 目录 0700
- 落下的就是**上下文里这一张**，同尺寸同内容

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_WAYLAND_PYTHON` | `/usr/bin/python3` | 需要带 `gi` |
| `DSH_WAYLAND_JPEG_QUALITY` | `88` | 管线出帧质量。别调回 75：正文小字整块认不出来，CPU 却几乎一样 |
| `DSH_WAYLAND_HOST_MAX_W` | `1600` | 交出去的图宽上限，超了宿主会降采样 |
| `DSH_WAYLAND_GRID` | `1` | 画逻辑坐标刻度，设 `0` 全局关（也可单次传 `grid: false`） |
| `DSH_WAYLAND_GRID_STEP` | `100` | 刻度间隔，小屏调 50、大屏调 200 |
| `DSH_WAYLAND_SHOTS` | `~/.dsh/shots` | 落盘目录 |
| `DSH_WAYLAND_SHOTS_KEEP` | `400` | 最多留几份 |
| `DSH_WAYLAND_OCR_LANGS` | `eng,chi_sim` | 并行通道 |
| `DSH_WAYLAND_OCR_TILES` | `2x2` | OCR 网格，`+` 连多个取并集（横切条带会整行吞字，别改回去） |
| `DSH_WAYLAND_OCR_PSM` | `6` | tesseract 版面模式，整屏最稳 |
| `DSH_WAYLAND_IDLE_TIMEOUT` | `20` | 闲置几秒收掉 ScreenCast 会话（省 42% CPU） |
| `DSH_WAYLAND_IDLE_EXIT` | `600` | 再闲多久退出后端进程（`0` = 常驻约 40MB） |

## 耗时

后端是常驻 Python 进程，Mutter 会话和 GStreamer 管道建一次之后每步都在毫秒级
（本机 eDP-1 2560×1600@165，逻辑 1536×960 实测）：

| 操作 | 耗时 |
| --- | --- |
| `wayland_screenshot`（缓存帧） | **0.06s** |
| 操作后截图（等新帧） | ~0.05s |
| `wayland_read` 整屏 OCR | 0.58–0.65s |
| 同一画面第二次 `wayland_read` | **0.00s**（缓存） |
| `wayland_click_text`（命中，含一次 OCR） | 0.67–1.0s |
| `wayland_act` 单步 | 0.15s |

截图快是因为 PipeWire 是画面变化驱动的：静止时不出帧，缓存帧就是当前画面。

OCR 是唯一的大头，做了两层省：同参数 + 画面没被我们动过，0.8 秒内回上次结果（键里带
`action_at` 快照，任何输入立刻作废）；1 倍图读出 ≥24 条就跳过 2 倍重跑。

闲置 20 秒收掉会话，再闲 10 分钟进程退出，下次调用自动拉起（约 200ms）。

## 几个坑

- **别用 `NotifyKeyboardKeysym` 打文本**。有 ibus 的机器上字母会被输入法吃掉
  （打 `abc` 得到 `阿保持`）。一律走 `NotifyKeyboardKeycode` 敲 Ctrl+V。
- **图上的像素不是逻辑坐标**。要么按刻度读，要么用返回文案里的换算公式。
- **`resize` 过的 pipeline 不能拿 PAUSED 当省电开关**：切回 PLAYING 后 3 秒等不到
  新帧，`teardown()` 会卡死在 `set_state(NULL)`。省电只能整套收掉。
- **别整块删了又加**：曾经做过一个只落盘的独立工具 `wayland_save_screenshot`，用下来
  发现「想留图」和「要看图」极少分开，白白多一套参数和维护成本 —— 最后并回了
  `save: true` 一个开关。
