# Herdr Files Studio

在 Herdr Desktop **0.1.21** 的原有 `files` / `changes` mod 上做的增强：

1. 常见文件的可视化预览（Markdown、图片、CSV/TSV、JSON、PDF、日志）；
2. 代码/文本文件的语法着色与轻量编辑：行号、折叠、主题色、CAS 保存、未保存保护；
3. 项目范围搜索与替换（右上角 **Search**），支持真正取消；
4. 文件标签、面包屑、目录跳转、终端文件链接，以及选中内容 → Ask agent。

右侧 **Files** 来自克隆的 `files` mod；**Changes 保持原样**。原布局和原 mod 没被覆盖。

## 安装

测试环境：Herdr Desktop 0.1.21（macOS）。支持通过 Herdr 已有连接读取本地和远端文件。

1. 把 `mods/files-studio` 和 `mods/project-search` 复制到 `~/.config/herdr-app/mods/`。
2. 从现有 layout 克隆一个个人布局，例如复制 `theme-studio-folders` 的内容为
   `theme-studio-folders-studio`，然后：
   - 把 Files block 的 `content.mod` 改为 `files-studio`
   - Changes block 保持原来的 `changes`
   - 在 layout 根对象加 `"link_handlers": ["files-studio"]`（终端 Cmd-click 文件链接需要）
3. 用 `herdr-app do layout.switch '{"name":"theme-studio-folders-studio"}'` 切到新布局。
   原布局和原 mod 不会被覆盖，切回原 layout 即可回退。

可选依赖：

- `rg`：搜索优先使用；缺失时会退回 `grep`
- Python 3 + `matplotlib`：Markdown 数学公式；缺失时自动显示 Unicode/错误回退
- 远端写入：本机 `hc` 和远端 Python 或 `sha256sum`/`shasum`

## 怎么用

### Files 预览

点右上角 **Files** → 点文件：

| 文件 | 预览 |
|---|---|
| Markdown `.md .markdown .mdx` | **默认 `Source`**（可立即编辑/保存）；点击 `Preview` 才切到排版渲染（Charter 衬线阅读字体、彩色标题/更舒展的行距和居中阅读列/表格/代码块/列表）；本地与远程图片内嵌 |
| 图片 `.png .jpg .jpeg .gif .webp .svg .bmp .ico .tiff .tif .avif` | 按比例适配面板，工具栏显示像素尺寸；本地文件和远程文件（远程上限 4 MiB）暂存后通过 `image()` 显示 |
| CSV / TSV | 表格（表头、行号、横向滚动）；`Table` / `Source` 切换 |
| JSON | 可折叠树；`Expand all` / `Collapse` / `Source`；非法 JSON 自动回退原文并显示解析错误 |
| PDF | macOS PDFKit 渲染，显示总页数，首批 6 页，`Load more pages` 分批加载；远程 PDF 会先按上限 5 MiB 拉到本地缓存再渲染 |
| 其他文本 | 代码/文本编辑器：行号、折叠、语法高亮；可编辑并按 CAS 保存（截断/大文件/无效 UTF-8 自动只读） |
| `.log` 日志 | 只读日志视图：时间戳暗色 / INFO 绿 / WARN 黄 / ERROR 红 / DEBUG 青，路径、URL、堆栈着色；虚拟列表、行选中、Copy |
| 二进制/超大 | 显示错误提示，不会让面板卡死 |

**Source** / 代码模式使用可编辑 `EditorState`（截断、大文件、无效 UTF‑8、日志保持只读）；Markdown 源码还额外配了 heading / strong / emphasis / code / quote / list / link 的语法色。
Markdown 工具栏顺序为 `Source` / `Preview`，新打开默认 `Source`：这样打开大 Markdown 不会在后台启动
Preview 专用工作（fence EditorState、图片 staging、Python 公式渲染）；只有点击 `Preview` 才准备这些内容
（`startMarkdownAsync` 只触发一次，Source↔Preview 来回切换不重复启动）。之前手动选过 `Preview` 的
context 恢复 / `keepMode` Reload 仍保留 Preview；Source 中 auto-save 后切 Preview 会按需重新载入磁盘内容。

预览左上角 `←` 回到当前文件所在的文件夹（展开并高亮它）；工具栏 **Reload** 重新读当前文件。
从检索结果进入 Markdown / CSV / JSON / SVG 时会自动切到能定位行的 Source 视图。

### 终端路径 / 文件链接（Cmd/Ctrl-click）

`mods/files-studio/mod.json` 声明了 `link_handlers`（`kind: "file"`, pattern `.*`），
`link.js` 导出 `handleLink(click)`；布局根节点需有 `"link_handlers": ["files-studio"]`
（在个人 layout 根对象中添加）。

- 在终端 Cmd-click 文件路径 → 右侧 Files Studio 显示该文件，支持 `:line`、`:line:column`、
  `:12-20`、`#L12-L20`（只跳第一行）并选中定位；本地/远端图片、PDF、Markdown、代码等走对应预览。
- 文件**已在当前 root 内**时直接用 root 相对路径打开（保留树 root 与已有标签）；在 root 外时
  自动把 Files root 切到文件父目录并打开（远端同理，使用 terminal 的 `source.machine`）。
- Cmd-click 目录链接 → Files root 跳到该目录并显示树（不打开文件）；目录判断用目标机器上的
  `test -d`，尾斜线也按目录处理。
- 点击时会先通过 `layout()` 找到当前布局中的 `files-studio` block，必要时 `layout.show` 隐藏祖先
  （如 `panel`）并 `layout.select` 对应 stack child（如 `panel-body` → `files`）；布局里没有
  Files Studio 时返回 `"pass"`，本地路径交回系统默认打开，不吞掉点击。
- 跨 root 且当前有未保存编辑时走现有 `Unsaved changes` guard（Save/Discard/Cancel），不会丢草稿；
  目录校验失败会在树/文件视图提示并 toast。请求协议为 `shared("files-studio.open")`：
  link 请求带 `fromLink: true`、唯一 `nonce`、`createdAt`（15s 内有效）、`absolutePath`/`root`/`on`/
  `path`/`dir`/`line`/`column`，跨 root 自动跳转；project-search 旧请求（root 相对 path、root 不匹配时不消费
  nonce、同一路径重开）保持原语义。同一路径重复点击使用新 nonce，仍会重新打开/定位。
- 链接解析支持 `file://`（本地）、`~`/`~/...`（本地 `home()`，远端查询远端 `$HOME`）、相对路径
  按 `source.cwd` 归一化；无法解析/无 Files 布局时返回 `pass`。远端链接与当前 Files 不在同一
  machine 时会临时把 Files 切到该 machine/root（`↺ task` 暂以该 root 为重置点；切走 context 后
  回到终端任务目录）。

### 文件导航

- 文件预览顶部有**面包屑**：`根文件夹 / 父目录 / 当前文件`。点击根或任意目录段，会回到树里并展开、滚动并高亮那个目录。
- 工具栏 **↑**：上到当前文件所在的父目录；在 Files 根目录时禁用。
- 工具栏 **‹ / ›** 加 `4 / 6` 计数：在**同一目录的文件之间**切换（按树中的排序，首尾循环）。目录未在树中展开过时会按需加载；远端同样可用。
- 原有 `←` 等同于回到父目录后在树中展开并高亮，不另设历史栈。
- 面包屑在窄面板里会压缩中间目录、截断过长名称；目录导航不会把 `this.root` 改成别的目录。
- 如果从搜索打开了一个深层文件，`↑` 会补加载并展开所有缺失祖先目录。
- **EXPLORER 路径输入框**：树的顶部原来是 `EXPLORER` 标题，现在是目录输入框（显示当前 root）。
  点击即可输入绝对路径、`~/...`（本地用 `home()`，远端查询远端 `$HOME`）或相对当前 root 的路径
  （支持 `..`、`.`、尾斜线，如 `..`）；Enter 会先用 `sh -c 'cd "$1" && pwd -P'` 校验并解析真实
  目录，无效路径只在输入下方报错、当前树保持不变。跳转后 Files root、标题、面包屑、搜索、
  文件操作和 git/watch 都改用新 root，并清空旧 root 的标签/文件；任务根目录不同时出现 `↺ task`
  按钮一键回到终端任务目录，留空提交也会回到任务目录。自定义 root 按 context 记忆。

### 编辑、保存与未保存保护

- 代码、纯文本以及 Markdown/CSV/JSON 的 Source 视图可直接输入编辑：工具栏出现 `Save`
  （dirty 时显示 `Save ●`），状态栏显示 `Editable` / `● Modified` / `Saving…` / `Saved`，并提供
  `Discard`；`Cmd/Ctrl+S` 保存（仅当处于可编辑编辑器且 dirty 时触发，阻止默认行为）。
- **标签页未保存标记**：文件标签的彩色圆点在当前文件 dirty 或该路径有待恢复草稿时变为琥珀色
  （`files-tab-dirty-*`，tooltip `Unsaved changes`）；活动标签仍有高亮背景/下划线，二者可区分。
- **Auto-save（默认关闭，localStorage 记忆）**：工具栏 `Auto` 开关。开启后输入停止约 1s 自动走
  现有 CAS 保存路径（不重建编辑器，保留光标/撤销历史）；保存成功后显示 `Auto-saved` 并清除草稿，
  若期间继续输入会保留新草稿并重新计时。只对可编辑且未截断/非法 UTF‑8 的文件生效；有未保存
  guard 时暂停；CAS 冲突/自动保存失败时立即停止自动保存、显示原有冲突/失败提示并保留编辑
  （状态栏 `● Modified · auto-save paused`），需要人工保存/确认 Reload/Discard 解决。切到
  Markdown/CSV/JSON 预览时会重新载入磁盘内容避免陈旧预览。
- **Wrap（软换行，localStorage 记忆）**：工具栏 `Wrap` 开关，对当前 `EditorState` 调用
  `set_soft_wrap`；重新打开/切换文件创建的新编辑器自动套用已保存的开关。
- 只读原因明确显示：截断预览（`Editing disabled — truncated preview`）、大文件、非法 UTF‑8、
  空文件、图片/PDF 预览、`.log` 日志视图。被截断/大文件绝不进入编辑，避免写回裁剪内容。
- **保存 CAS**：本地先重读确认内容仍等于载入时的 raw baseline（含 BOM 处理：保留原 BOM），再用
  `writeTextFile(abs, newText, baselineRaw)` CAS；远端复用 project-search 的安全做法：新文本经
  `hc file write` 写入远端临时文件，再在远端用 Python/sha256（回退 `sha256sum`/`shasum`）校验旧
  文件哈希仍等于 baseline 后原子替换，失败清理临时文件；文件内容不经过 shell 参数。保存成功会
  更新 baseline、清除 dirty、保持 Source 模式重新加载当前文件并短暂显示 `Saved`。
- **冲突/失败**：若磁盘文件已被改动，CAS 拒绝并使用草稿不覆盖磁盘，顶部显示
  `File changed on disk — reload to see latest` + `Reload`；点 `Reload` 先进入确认状态
  （`Confirm reload` / `Keep draft`），确认后才会丢弃草稿并重读磁盘。只有明确的 CAS 冲突文本
  才显示 Reload；权限/IO 等其他错误显示 `Save failed: …`，草稿保留。
- **未保存保护**：切换文件/标签、返回树/面包屑/↑、重新加载、切换 Markdown Preview 等模式、
  关闭标签、目录跳转、搜索跳转都会先弹出 `Unsaved changes — save or discard before …` 操作条
  （Save / Discard / Cancel）；Save 成功后继续原动作但不会重新显示陈旧预览。目录跳转经未保存
  保护时会保留输入框里已键入的路径（blur 不重置），Save/Discard 后按原路径继续；并发目录校验
  只用最新请求，切换 context/关闭后旧校验结果被忽略。
- **草稿持久化**：草稿按 context+root+path 写入 `localStorage`（`files-studio.drafts.v1`，
  上限 20 份 / 4,000,000 字符，保留最新），输入时 600ms 防抖落盘，切换 space/tab、关闭面板/
  布局、hot reload、重启 app 后回到同一文件会恢复并标记 Modified（若磁盘已变化会提示冲突且
  保存仍会 CAS 拒绝）。Save/Discard/确认 Reload 会清除对应草稿；撤销回 baseline 也会立即清除。
- 0 字节的代码/文本文件卡片提供 `Create file content` 按钮，可进入空白可编辑 Source 创建内容。


### 项目搜索替换

点 Files 面板右上角 **Search**，或让任何代码调用同一个 overlay 契约：

```js
openOverlay({
  mod: "project-search", kind: "dialog", width: 980, height: 700,
  props: { root: "/absolute/folder", on: null }, // on 为 SSH machine 名时在远端执行
})
```

- 输入立即搜索（250ms debounce），支持 `Aa` 大小写敏感、`.*` 正则；Enter 立即搜索
- 结果按文件分组，行号 + 匹配片段高亮；最多显示 500 条（搜索文件集合更全）
- 点击结果（或 ↑↓ 再 Enter）：在 Files 中打开该文件，跳到命中行并选中命中范围
- **Replace All…**：先在面板内确认，再写盘

替换的安全行为：

- 本地：`writeTextFile(path, newText, before)` 做 CAS；文件在搜索后被改动则拒写
- 远程：先把新文本写到远端同目录临时文件，再用 Python/sha256 验证旧内容哈希
  **仍与读取时一致**才 `os.replace`；不一致就放弃并删除临时文件（不用 shell 拼接文件内容）
- 单文件提前 >400,000 字符、二进制、读不到、已变化或已无匹配的会跳过并汇报
- 字符串替换是字面量（`$&`/`$1` 不会被当成替换模板）；正则替换支持捕获组
- 搜索和替换都是**按行**匹配，和 `rg`/`grep` 的默认逐行语义一致
- 查找优先用 `rg`；远端如果没有 ripgrep，会退回 `grep`
  （会排除隐藏文件和常见构建目录，但不完全等效于 `.gitignore`）
- 搜索远端目录时 `exec(..., {on})` 走现有 SSH 连接，不安装任何东西

## 设计

设计取舍、布局骨架和配色原则见 [DESIGN.md](DESIGN.md)。

## 代码结构

```
mods/files-studio/
  main.js           Files 树 + 文件查看器调度 + 工具栏 + Search 集成
  preview-core.js   纯函数：Markdown 分块 / CSV 解析 / JSON 树 / 尺寸适配
  search-core.js    纯函数：rg JSON/grep 解析、行列换算、按行替换
  nav-core.js       纯函数：路径分段/祖先、同目录文件排序、面包屑压缩、树行索引/行 key 查找
  link.js           终端 Cmd/Ctrl-click 链接处理器（layout reveal + shared 请求）
  link-core.js      纯函数：file URI/行号后缀/路径归一化、目标拆分、布局 Files block 查找、请求构造
  mod.json          place none + link_handlers（file 规则）
  design-core.js    纯函数：语义语法色、文件类型色、Markdown fence/标题/HTML 回退解析、标签 LRU/关闭、截断/编码提示
  perf-core.js      纯函数：大文件闸门阈值、Markdown/CSV 预算、字节格式化、图片并发池 runBounded、缓存上限
  math-core.js      纯函数：Markdown 公式解析、TeX 清洗、Unicode 行内回退、PNG 尺寸、数学快检/行内尺寸、磁盘公式缓存索引/manifest/清理
  math-kit.js       matplotlib mathtext 批量渲染脚本（Python）
  selection-core.js 纯函数：选区行列映射、Ask-agent 提示词、目标终端选择
  edit-core.js      纯函数：BOM/草稿持久化/可编辑原因/窄冲突判定、自动保存 gating、标签 dirty 标记、目录跳转 token、路径归一化与解析
  log-core.js       纯函数：日志行 tokenizer（时间戳/等级/路径/URL/堆栈）
  pdf-kit.js        PDFKit 的 JXA 渲染脚本
  *.svg             文件树图标
mods/project-search/
  main.js           search & replace overlay 视图
  search-core.js    search-core.js 的镜像（Herdr mod 不能跨目录 import）
  mod.json          overlay 默认尺寸
tests/               node:test（当前 96 个测试通过）；scripts/perf-bench.mjs 基准
```

`mods/project-search/search-core.js` 必须与 `mods/files-studio/search-core.js` 保持同步
（`tests/search.test.mjs` 有镜像断言）。修改 canonical 后复制并加上 3 行镜像头。

## 可选 props

测试或其它 mod 挂载时可用：

- `files-studio` block：`bare`、`initialFile`（root 相对路径）、`initialLine`、
  `initialColumn`、`initialLength`、`initialMode`（`preview` / `source` / `table` / `tree`）
- `project-search`：`root`、`on`，以及 `query`、`replacement`、`regex`、`caseSensitive`

这些只是可选入口，正常布局只传 `{"bare":true}`。

## 已知边界

- **编辑范围**：仅代码/纯文本与 Markdown/CSV/JSON 的 Source 可编辑；预览、图片、PDF、日志
  仍是只读。没有 LSP / IntelliSense / 跳转定义 / 诊断；草稿会持久化到本地 `localStorage`
  （不在 appHome 配置目录，不跨机器同步；超过 20 份/4M 字符会丢弃较旧草稿）。截断/大文件/
  非法 UTF‑8 禁止编辑。远端保存需要本机 `hc` 与远端 Python 或 sha256 工具；保存 CAS 冲突不会
  覆盖磁盘，需确认 Reload 后重试。目录跳转依赖 `sh`/`cd`/`pwd -P`（本地与
  远端 Unix；Windows 无 sh 时无法校验）。
- **终端链接需要布局启用**：在个人 layout 根对象添加 `"link_handlers": ["files-studio"]`；
  没有该字段时 Herdr 不会把终端 Cmd-click 交给本 mod。本地文件交由系统打开的 fallback
  仅在返回 `pass` 时发生；远端无 Files 布局时返回 `pass`（无系统 opener）。
- 上一/下一文件仅切换**同目录的文件**（不切目录），首尾循环；没有浏览器式前进/后退历史栈。Files root 可通过 EXPLORER 路径输入框跳到其他目录（绝对路径/`~`/相对路径），并可用 `↺ task` 回到任务根目录。
- **远程图片预览有大小上限**：通过远端 `wc -c` + `base64` 拉到 `appHome()/data/files-studio/`
  缓存后再显示，单张图片上限 **4 MiB**；超限/读取失败会显示明确错误。远端 Markdown 中引用的
  本地相对路径图片也走同一路径。
- **远程 PDF 有大小上限**：先按同一方式拉到本地缓存（上限 **5 MiB**），再交给 macOS PDFKit；
  切走/关闭文件时删除该临时源文件，超限会提示。非 macOS 仍显示需要 PDFKit 的提示。
- PDF 只在 macOS 上用 PDFKit；密码保护 PDF 显示报错；先渲染 6 页，其余按需加载。
- 除 SVG 外，图片不提供 Source 切换；SVG 搜索命中会自动走 Source 视图（普通点击仍是图片）。
- Markdown 渲染基于 Herdr 的 `TextView.markdown`，不是完整的 GitHub 渲染器；标题单独着色/
  加下划线，正文增加行高与最大阅读宽度并居中；简单段落里的粗体/斜体走轻量 HTML 回退以
  避免 `TextView.markdown` 不显示 strong/em。外部 `http(s)` 图片不会下载，图片（本地/远程）
  会暂存到 `appHome()/data/files-studio/` 缓存。
- **超大文本文件闸门**：文本类（Markdown/CSV/JSON/代码/日志）现在**先 `readTextFile`**，小文件
  不再每次启动 `wc` 进程/远端 SSH 往返；只有读取失败（约 1 MB 上限）才用 `wc` 判断大小/行数。
  超过 **2 MiB** 不自动读取，显示 “Large file” 卡片（大小/行数/文件名、`Show first 400,000 chars`、
  `Search`）。手动查看时只读取前 1,000,000 字节（`head -c` 分块，阈值低于 `readTextFile`
  约 1 MB 的限制，本地/远程一致；`wc` 失败或 `readTextFile` 失败时也回退到分块读取）并裁剪到
  400k 字符，顶部横幅显示真实大小/总行数；再次打开同一文件后可 Reload 保持已批准状态。
- **Markdown 打开延迟优化**：正文/标题/fence 解析后立即赋值 `doc` 首屏渲染，不等 Python；
  - 数学公式在后台渲染（同一批 matplotlib 调用），完成前行内公式显示可读 Unicode、块级显示
    “Rendering formula…”占位，完成后原地替换图片并 notify；计算期间切走/换文件不会串屏。
  - Markdown 图片改为**首屏占位 + 后台并发 staging**（最多 4 个，保持原顺序/去重，同一路径
    只 stage 一次），首屏不等待 `cp`/`sips`/远端 base64；失败仍显示原错误卡片。
  - 无 `$`/`\(`/`\[` 的文档跳过数学 tokenizer；简单段落内联公式也不重复扫描无数学文本。
  - 每个文件按 root/machine/path + 内容 hash + 主题前景/明暗缓存完整 prepared doc（最多 8 份，
    LRU）；重新打开未改动且无本地图片加载任务/数学渲染全部成功的 Markdown 可直接复用，Source↔Preview
    共用同一 `doc`。本地图片文档不缓存 prepared doc，避免图片文件变化后显示旧缓存。
- **解析/渲染预算**：Markdown Preview 最多 500 个渲染块、24 张图片（超出显示 “Preview limited”
  横幅，仍可切 Source 看全文）；JSON 树最多走 1,500 个节点、展开容器最多 2,000 个/深度 64；
  CSV 默认显示 150 行并提供 `Show more`（最多解析 500 行 × 30 列，可看原文件）；
  文件树用虚拟列表只渲染可见行；日志继续虚拟列表。
- **搜索性能**：`rg --max-count 200` / `grep -m 200` 限制每文件匹配行数（超限在结果中标记）；
  单飞执行（同时最多一个搜索进程，新查询合并到 pending 只保留最新）；**新查询/关闭时真正取消**：
  rg/grep 通过 sh 包装器启动，把自己的 shell+child PID 写到同机器的每 run pid 文件（本地
  `appHome()/data/project-search/`、远端 `/tmp`，唯一 run id 避免旧 cancel 误杀新查询），取消时在
  同一 machine 执行 kill 脚本终止两者并删除 pid 文件；旧 exec 很快 settle 后立即启动 pending 最新
  查询，不等待 30s 超时。输出/退出码（rg 1=无匹配、2=正则错误、127=缺失回退 grep）与超时语义
  保持不变，query 只通过 argv 传递，不拼进 shell。UI 最多显示 500 条匹配，但所有命中文件仍保留给
  Replace All；文本预览/替换上限 400,000 字符。
- 搜索的 500 条是显示上限，不是确认/替换上限；大仓库搜索（尤其无 rg 的 grep 回退）
  可能慢，执行未装 mod 的 `herdr-app check` 时也不会真正跑 UI。
- **Markdown 公式**：简单段落中的行内 `$...$` / `\(...\)` 与块级 `$$...$$` / `\[...\]` **共用同一个
  后台 Python 批量 matplotlib mathtext 调用**渲染为透明 PNG（`appHome()/data/files-studio/math-<key>-<tone>-<ts>.png`，
  192dpi；不阻塞 Markdown 首屏，见上）。**磁盘级公式缓存**：每次渲染先查内存 `mathCache`，未命中则扫描
  缓存目录按内容 key 选择最新的有效 PNG（校验 PNG 签名/宽高，损坏文件跳过并删除）；命中时直接显示，
  **不启动 Python**，跨 app 重启/mod 重载/重新打开文档都有效。`.math-cache.json` 记录 last-used 时间，
  清理时公式 PNG 单独保留最多 400 个（按 last-used 保护最近复用的旧时间戳文件），普通图片/PDF staging
  仍保留 80 个；只有未命中或文件损坏时才运行 Python 并回填缓存。简单段落用 `flex-wrap` 文本片段 + 行内公式图片排在同一行并随面板宽度换行，图片按
  正文字号缩放（约 15px）并像块级公式一样限宽；文本片段保留 strong/em/链接/行内代码的 HTML 样式
  与可选中/链接点击选区，标点紧贴公式时不额外加空格。列表/表格/引用等复杂块与标题仍用 Unicode
  近似回退（希腊字母、上下标、分数、√、∑/∫ 等）；所有公式都渲染，不再按数量截断；只有单个公式过长（4000 字符）或渲染失败时才回退 Unicode/错误卡片。
  公式渲染依赖本机 Python + matplotlib（优先 `~/miniconda3/bin/python3`，再试 `python3`/Homebrew/
  系统路径）；缺失或单个公式非法/超复杂时行内公式回退为加粗 Unicode、块级显示 “Formula unavailable”
  卡片与源码并给出提示，不崩溃。单公式 4000 字符；
  行内代码、围栏代码和 `\$` 转义/明显货币写法不解析；Source 始终保留原文。
- **选中 → Ask agent**：打开文件后可在行内文本区（Markdown Preview/标题/HTML 回退）或源码/代码/日志（`EditorState` 选择每 250ms 轻量轮询，日志点击行）选中内容；文件底部出现 `N lines selected · Ask agent →` 操作条。`Ask agent` 生成 `Files Studio selection — path (lines a–b)` + `Path: /abs/path:line:col` + 自动加长围栏代码块（防选区含 ```）；Markdown 块选区标为 `block lines`（若内容映射不到范围则只给路径+引文）；选区最多 100 行 / 8000 字符，超出附带截断说明。点击后：复制上下文到剪贴板 → `run("pane.focus", {terminal})` 聚焦同一 tab 的 agent 终端（优先最近聚焦）→ 等待后 `run("terminal.paste", {})` 粘贴到输入框，**不发送 Enter**，用户继续输入指令；若之前剪贴板是文本会在粘贴后恢复，否则保留上下文并提示；没有 agent 终端时显示错误并 toast。切换文件/模式/关闭会清理选区状态，不泄漏到其他文件。粘贴期间按钮禁用并显示 `Filling…`（双击不会重复粘贴）；剪贴板只在仍等于本次 prompt 且本次运行仍是最新时恢复，用户中途复制的新内容不会被覆盖。

## 验证

```sh
cd ~/workspace/herdr-files-studio
node --test tests/*.test.mjs
herdr-app check mods/files-studio
herdr-app check mods/project-search
```


## 许可 / 归属

Markdown 分块、CSV/JSON 辅助函数和 PDFKit JXA 脚本的思路改编自
[gsydler/herdr-cria](https://github.com/gsydler/herdr-cria)（Apache-2.0），见 `NOTICE.md`
和 `LICENSE-APACHE-2.0.txt`。其余基于 Herdr 自带 `files` mod。
