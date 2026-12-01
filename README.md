# dsh-sidecar

A second conversation in DeepSeek Harness's right sidebar. The main chat stays light while
the digging happens beside it — connected by search and a compressed catalog, not by a
copied transcript.

> **Name collision — this is not the only `dsh-sidecar`.** Two unrelated plugins share the
> same name on GitHub (and the npm package name `dsh-sidecar` belongs to another author).
> This one is built around a **catalog plus on-demand retrieval of the main conversation**:
> the side chat opens with a map of the main thread and queries it by keyword, turn, time or
> file. The other projects focus on **selected-passage Q&A** (select text, ask about it in a
> side session). If that is what you are looking for, this is not it — keep searching.
> Install this one from **this repository** or from npm as `@jam2h/dsh-sidecar` — the unscoped
> `dsh-sidecar` package name belongs to another author, so do not install by that name.

> **Early release (0.1.2).** Expect rough edges and possibly bugs. If something breaks,
> please [open an issue](https://github.com/jam2h/dsh-sidecar/issues).
> Version 0.1.0 is deprecated on npm — it could not load after a package install; use 0.1.2 or newer.

![Composer actions](docs/img/composer-actions.png)

<sub>`更新目录` / `带回主对话` live in the composer tool row, left of the model selector, and only inside a side chat.</sub>

![Ungrouped](docs/img/ungrouped-list.png)

<sub>Side chats stay out of your project workspaces: they land in the ungrouped bucket, titled `<parent title> · 旁注`.</sub>

## What it does

| Need | How it is met |
|---|---|
| Keep the main chat light | details are discussed in the side chat; the main chat never carries them |
| Still answer "what did we say in turn 12?" | the main chat is indexed; the side chat queries it |
| Read the exact original text | `read` by turn/`seq`, or `pull` a segment into the side chat |
| Reuse what was worked out | the last few Q&A pairs are compressed into one reference note |
| Catch up after the main chat moved on | `更新目录` appends only the new turns; the old catalog stays valid |

- **A real second session**, not a panel over your chat. It writes nothing into the main
  conversation.
- **Catalog startup, not a dump** — head turns in full, a ranked middle, recent turns in
  full, and an honest "these turns were not listed" line. The rest is one tool call away.
- **One tool, five modes** — `search_tutorial` does `search` / `read` / `files` / `catalog` /
  `pull`, with turn/time/kind filters and pagination.
- **Narrowed toolset** — no `write` / `edit` / `subagent`, so it cannot quietly change your code.
- **Bring your own model** — a side chat is an ordinary session, so the model picker works.

## Install

Requires DeepSeek Harness `0.2.2-rc.5` (the `engines.dsh` range is pinned).

**Recommended — from npm**

```sh
dsh plugin --profile desktop add @jam2h/dsh-sidecar
```

Then **quit DSH completely and start it again** (not a page refresh). Open any conversation;
a `侧聊` button appears under the composer.

This path goes through the npm registry, so it does **not** need to reach github.com.

**Upgrading from 0.1.0**

`0.1.0` cannot work after a package install (it registered under the old unscoped name). A plain
`add` may keep it, because pnpm honours the version pinned in `pnpm-lock.yaml`. Ask for the
version explicitly:

```sh
dsh plugin --profile desktop add @jam2h/dsh-sidecar@0.1.2
```

Check the installed version with:

```powershell
(Get-Content "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@jam2h\dsh-sidecar\package.json" -Raw | ConvertFrom-Json).version
```

**Offline — from a folder**

1. Download the zip from [Releases](https://github.com/jam2h/dsh-sidecar/releases/latest) and unzip it.
2. DSH → **Plugins** → **Add plugin** → pick that **folder** (not a file inside it).
3. **Quit DSH completely and start it again**.
4. Open any conversation; a `侧聊` button appears under the composer.

**From the repository URL — known to fail on some networks**

Point *Add plugin* at `https://github.com/jam2h/dsh-sidecar`. DSH first probes github.com with a
**5-second timeout**; on networks where that probe exceeds 5s the install is refused before pnpm
even starts (the log shows `connection to github.com timed out after 5000ms`). If that happens,
use the npm or folder path above.

If the button never appears, open the console (F12) and look for `sidecar` errors.

## Use

- **Click** `侧聊` in the main chat — reopen the side chat this conversation used last.
- **Shift + click** — start a fresh one. Side chats cannot spawn side chats.
- `更新目录` — append the turns added since the last catalog; nothing is rewritten.
- `带回主对话` — compress the last few Q&A pairs into one note. It surfaces before your next
  message in the main chat, and does not wake the agent.

The catalog is a map, not the territory: retrieval always reads the current main chat.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `primeMode` | `catalog` | startup content: `catalog` / `digest` / `none` |
| `toolName` | `search_tutorial` | retrieval tool name |
| `backflowTurns` | `3` | recent Q&A pairs carried back (1–6) |
| `allowShell` | `true` | let the side chat run `pwsh` |
| `allowWeb` | `true` | allow `web_search` / `web_fetch` |
| `catalogMaxChars` | `20000` | hard cap for one catalog |

All 21 keys: [docs/CONFIG.md](docs/CONFIG.md).

## Security

- **The side chat can run `pwsh`, and it is sandboxed by default.** Writes outside the
  workspace are refused; crossing that line needs your per-call consent. Accurate phrasing:
  *refused by default, crossing needs your consent* — not "it cannot escape".
- **It inherits your profile's default permission preset**, not the main chat's current
  mode. Default "full access" means an unrestricted shell. Use `workspace-write` if unsure.
- **No `write` / `edit` tools**, so it cannot change your code on its own.
- **Everything stays local.** Sessions live in your DSH data directory.

## Known limitations

- **The catalog can be outdated.** It is a snapshot; click `更新目录`, or just ask — retrieval
  is always current.
- **Side chats do not sync by themselves.** New main-chat turns arrive only on `更新目录`.
- **One side chat per main conversation.** Shift+click replaces the pointer; the old side chat
  stays in the sidebar but the button will not reopen it.
- **The middle of the catalog is a selection**, not everything. Use the tool.
- **UI strings are Chinese only** for now; version-pinned to the `engines.dsh` range.

## Uninstall

Remove `dsh-sidecar` in *Plugins*, then **quit DSH and restart**. Side chats are ordinary
sessions and **are not deleted**.

## License

MIT — see [LICENSE](LICENSE).

---

# dsh-sidecar（中文）

DeepSeek Harness 右侧栏里的第二个对话。主对话保持轻，细节在侧聊里挖 —— 两边靠检索和
压缩目录连起来，而不是复制一份历史过去。

> **重名说明：这不是唯一的 `dsh-sidecar`。** GitHub 上另有两个互不相关的同名插件，npm 上的 `dsh-sidecar` 包名也属于别的作者。
> **这个**的核心是「主对话目录 + 按需检索」：侧聊打开时拿到一张主对话的地图，之后按关键词、轮次、时间或文件去查。
> 其他同名项目做的是**选中文字追问**（选中一段，在侧边会话里问它）。如果你要找那种，不是这个，继续搜。
> 安装请从**本仓库**装，或从 npm 装 `@jam2h/dsh-sidecar`（不带 scope 的 `dsh-sidecar` 属于别的作者，不要装那个）。

> **初版（0.1.2）**：**可能有 bug**、也可能有没打磨干净的地方。
> 遇到问题请[提 issue](https://github.com/jam2h/dsh-sidecar/issues)，写清现象和复现步骤。
> 0.1.0 已在 npm 上标记为弃用——装包后无法加载，请用 0.1.2 或更新版本。

<sub>`更新目录` / `带回主对话` 在输入框工具行、模型名左边，只在侧聊里出现。侧聊落在「未分组」，
标题是 `<父对话标题> · 旁注`。</sub>

## 它做什么

| 需求 | 满足方式 |
|---|---|
| 主对话保持轻 | 细节在侧聊里聊，主对话不背 |
| 还要能回答「第 12 轮说了什么」 | 主对话被索引，侧聊按需查询 |
| 要读原文 | `read` 按轮次/`seq`，或 `pull` 把整段搬进侧聊 |
| 把结论带回去 | 最近几轮问答压成一条参考笔记 |
| 主对话往前走了 | 点 `更新目录` 增量补新轮次，旧目录仍有效 |

- **真正的第二个会话**，不是盖在主对话上的面板，不往主对话里写任何东西
- **启动给目录，不是灌全文**：开头几轮原文、中段精选、最近几轮原文，并明确列出「哪些轮次没列」
- **一个工具五种模式**：`search` / `read` / `files` / `catalog` / `pull`
- **工具被收窄**：没有 `write` / `edit` / `subagent`，改不了你的代码
- **模型自带**：侧聊就是普通会话，模型选择器照常可用

## 安装

需要 DeepSeek Harness `0.2.2-rc.5`（`engines.dsh` 已锁范围）。

**推荐：从 npm 装**

```sh
dsh plugin --profile desktop add @jam2h/dsh-sidecar
```

装完**完全退出 DSH 再启动**（不是刷新页面），打开任意对话，输入框下方出现「**侧聊**」按钮。

**从 0.1.0 升级**

`0.1.0` 装包后无法工作（它按旧的裸包名注册）。直接 `add` 可能仍是旧版，因为 pnpm 会沿用
`pnpm-lock.yaml` 里锁定的版本。请显式指定版本：

```sh
dsh plugin --profile desktop add @jam2h/dsh-sidecar@0.1.2
```

用这条命令确认装到的是哪个版本：

```powershell
(Get-Content "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@jam2h\dsh-sidecar\package.json" -Raw | ConvertFrom-Json).version
```

这条路径走 npm registry，**不需要连上 github.com**。

**离线：解压安装**

1. 从 [Releases](https://github.com/jam2h/dsh-sidecar/releases/latest) 下载 zip 并解压
2. DSH → **Plugins** → **Add plugin** → 选那个**文件夹**（不是里面的文件）
3. **完全退出 DSH 再启动** —— 不是刷新页面
4. 打开任意对话，输入框下方出现「**侧聊**」按钮

**仓库地址安装：部分网络下会失败**

让 **Add plugin** 指向 `https://github.com/jam2h/dsh-sidecar` 也可以，但 DSH 装之前会先探测
github.com，**超时只有 5 秒**；网络到 GitHub 超过 5 秒就直接判失败，pnpm 根本没开始跑
（日志里是 `connection to github.com timed out after 5000ms`）。遇到这种情况，用上面的 npm
或解压安装。

按钮不出现就按 F12，看 console 里有没有 `sidecar` 相关报错。

## 怎么用

- **点一下** `侧聊` —— 回到这个主对话上次开的侧聊（历史还在）
- **Shift + 点击** —— 新开一个；侧聊里没有「侧聊」按钮，不能套娃
- **`更新目录`** —— 只补上次之后新增的轮次，旧目录不重写
- **`带回主对话`** —— 把最近几轮问答压成一条参考笔记，在你下一条消息前出现，不会唤醒主对话

目录是地图不是领土：检索永远读最新的主对话。

## 配置

| 项 | 默认 | 含义 |
|---|---|---|
| `primeMode` | `catalog` | 启动内容：`catalog` / `digest` / `none` |
| `toolName` | `search_tutorial` | 检索工具名 |
| `backflowTurns` | `3` | 带回最近几轮问答（1–6） |
| `allowShell` | `true` | 允许侧聊跑 `pwsh` |
| `allowWeb` | `true` | 允许 `web_search` / `web_fetch` |
| `catalogMaxChars` | `20000` | 单份目录上限 |

全部 21 项见 [docs/CONFIG.md](docs/CONFIG.md)。

## 权限与安全（重要）

1. **侧聊能跑 `pwsh`，默认受沙箱约束。** 写工作区外会被拒绝；越界要你逐次点同意。
2. **侧聊继承你 profile 的默认权限预设**，不是主对话当前的设置。默认「完全权限」时，
   侧聊的 shell 也不受限；不确定就把默认设成 `workspace-write`。
3. **没有 `write` / `edit` 工具**，它不能自己改你的代码。
4. **数据都在本机**，会话日志在 DSH 数据目录下。

## 已知限制（别当 bug）

- **目录会过期**：它是快照。点 `更新目录` 或直接问（检索永远最新）。
- **侧聊不会自动同步**：主对话新增的轮次，只有点 `更新目录` 才会补进来。
- **一个主对话只记一个侧聊**：Shift+点击替换记录，旧侧聊仍在列表里但按钮不再打开它。
- **目录中部是挑选过的**，不是全部，用工具查。
- **界面文案目前只有中文**；版本锁定在 `engines.dsh` 范围内。

## 卸载

Plugins 里移除 `dsh-sidecar`，然后**完全退出再启动**。已产生的侧聊不会被删除。

## 许可

MIT，见 [LICENSE](LICENSE)。
