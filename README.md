# Herdr Files Studio

一个面向 [Herdr Desktop](https://herdr.dev) 的 Files 面板增强：**预览、轻量编辑、快速打开、搜索替换、终端文件链接，以及选中内容 / 文件路径 → Agent**。

在 Herdr Desktop 0.1.21（macOS）上开发，支持本地和通过 Herdr 连接的远端文件。

<p align="center"><img src="docs/screenshots/hero.webp" width="920" alt="Herdr Files Studio — a calmer Files panel for Herdr"></p>

## 功能

- **Markdown**：默认进入可编辑的 `Source`；点击 `Preview` 后才渲染。预览跟随 Herdr UI 字体，支持可折叠的 `Outline` 侧栏（筛选、点击跳转）、代码块 `Copy`、代码语法高亮、图片、表格，以及行内/块级数学公式（matplotlib mathtext，缓存到磁盘）。
- **常见文件预览**：图片、CSV/TSV 表格、JSON 树、日志高亮、PDF（macOS PDFKit）。
- **编辑与保存**：Source / 代码可编辑；空 Markdown / CSV / JSON / 代码文件打开即进入可编辑 Source，无需额外点击；`Save`、`Command/Ctrl+S`、dirty tab 标记、可选 `Auto`（1 秒 debounce）和 `Wrap`（软换行）；本地与远端都走 CAS 保存，磁盘被外部修改时不会覆盖，草稿会保留在 localStorage。
- **自动刷新**：外部进程或 Agent 改写当前文件后自动重读；Source 原地更新并保留光标，Preview / 图片 / PDF 重新加载。有未保存草稿时不会覆盖，目录监听事件即时触发，另有每 10 秒的文件签名检查兜底。
- **快速打开**：`Cmd/Ctrl+O` 打开与 Project Search 同尺寸的居中 dialog（980×700）；模糊查找文件名 / 路径（支持 `:行:列`），↑/↓ 首尾循环；空输入先显示最近打开。最多索引 500 个文件，超过时状态栏提示 `file list limited to 500`；结果复用现有 tab 与 dirty guard。
- **文件导航**：持久标签页、面包屑、上一/下一文件、`EXPLORER` 目录输入框（绝对/相对/`~`）、`↺ task` 返回终端目录。
- **搜索替换**：`rg` 优先、`grep` 回退；支持 regex、大小写敏感和 Replace All；结果与替换都用安全 CAS；新查询会真正取消旧搜索进程。
- **下载到本地**：远程文件顶部提供下载图标；点击后打开 Files 内下载表单，可改文件名、通过系统目录选择器改保存位置（记住上次目录，首次为 Downloads）；目标存在时先提示，按钮变为 Replace，再确认才覆盖；取消不会下载；完成/失败会显示面板内结果条和 Herdr toast。已加载的 Markdown/文本复用内存中的完整原文，PDF 复用预览已下载的源文件，避免二次远端往返；其他文件读取远端原始内容（上限 64 MiB）。
- **终端文件链接**：Cmd/Ctrl-click 终端里的文件或目录路径，右侧 Files 自动跳到对应目录并打开（支持 `:line:column`）；相对路径按终端 cwd 解析，找不到时沿 cwd 的父目录逐级寻找同一相对路径（例如在子目录里写的项目根相对路径）。
- **交给 Agent**：在源码、Markdown 预览或日志里选中内容，点击底部 `Ask agent →`，会把文件路径、行号和选区代码填入当前 tab 的 Agent 终端输入框；文件栏的 `Send path →` 可只发送文件引用。未保存时先走 `Save & send →`（CAS），不自动按 Enter。
- **性能/安全**：大于 2 MiB 的文本先显示闸门；Markdown 500 块 / 24 图预算；JSON/CSV/文件树/日志都有节点上限或虚拟列表；图片有并发加载；远端静态图片优先缩到 900px WebP（Pillow 不可用时回退整图），在解码完成后补一次重绘，并按远端 mtime+size 缓存；PDF 渲染结果也按签名缓存。公式和预览后台渐进加载。
- **语义色**：文件类型通过主题 token 的蓝 / 紫 / 青 / 绿 / 琥珀 / 珊瑚红分组着色，不增加图标；激活 tab 和文件元信息也取同一语义色。

## 主题

界面、编辑器语法色、Markdown、日志和公式都从当前 Herdr theme token 取色。切换亮/暗主题时，当前预览和编辑器会自动重载（保留草稿）——不是固定深色。

<p align="center"><img src="docs/screenshots/themes.webp" width="780" alt="Herdr Files Studio follows dark and light themes"></p>

## 安装

1. 把 `mods/files-studio`、`mods/project-search` 和 `mods/files-quick-open` 复制到 `~/.config/herdr-app/mods/`。
2. 复制现有 layout（例如 `theme-studio-folders`）为一个个人 layout，然后：
   - Files block 的 `content.mod` 改成 `files-studio`（Changes 保持 `changes`）
   - layout 根对象加 `"link_handlers": ["files-studio"]`
3. `herdr-app do layout.switch '{"name":"theme-studio-folders-studio"}'`。

可选依赖：`rg`（搜索）；Python 3 + `matplotlib`（数学公式）；`Pillow`（远端静态图片缩略加速，缺失时回退整图）；远端写盘需要本机 `hc` 及远端 Python 或 sha256 工具。

## 快捷键

- `Cmd/Ctrl+S`：保存当前 Source
- `Cmd/Ctrl+click`：在终端文件路径上打开右侧 Files
- Source ↔ Preview：工具栏切换；新文件默认 Source

## 已知边界

- 编辑仅限代码/纯文本和 Markdown/CSV/JSON 的 Source；Preview、图片、PDF、log 只读。没有 LSP/补全/诊断。
- 截断文件、超大文件、非法 UTF-8 不进入编辑。
- 简单段落中的行内公式会用真正的公式图；列表/表格/引用等复杂块仍然使用 Unicode 近似。
- 外部 HTTP 图片不会下载。远端图片/PDF 分别有 4 MiB / 5 MiB 上限。
- 终端文件链接需要 layout 根节点配置 `link_handlers`。
- Quick Open 最多索引 500 个文件；超过时状态栏会提示 `file list limited to 500`。
- 这个仓库没有内置 layout JSON；请复制并修改个人 layout。

## 开发

```sh
npm test          # 115 tests
npm run bench     # parser benchmarks
herdr-app check mods/files-studio
herdr-app check mods/project-search
herdr-app check mods/files-quick-open
```

模块结构和开发约定见 [CONTRIBUTING.md](CONTRIBUTING.md)。示例 Markdown 在 [docs/demo.md](docs/demo.md)。

## 许可

Apache License 2.0。部分 Markdown / CSV / JSON / PDFKit 思路改编自 [gsydler/herdr-cria](https://github.com/gsydler/herdr-cria)，细节见 [NOTICE.md](NOTICE.md)。
