# dsh-sidecar

A second conversation that lives in the right sidebar of DeepSeek Harness, so a long
tutorial stays light in the main chat while the digging happens beside it.

The main conversation provides an **index** that the side chat queries on demand — not a
copy of its history. One window, two independent contexts, connected by search, by segment
carrying, and by carrying conclusions back.

![Composer actions](docs/img/composer-actions.png)

<sub>`更新目录` / `带回主对话` sit in the composer tool row, left of the model selector, and only inside a side chat.</sub>

![Ungrouped](docs/img/ungrouped-list.png)

<sub>Side chats stay out of your project workspaces: they land in the ungrouped bucket, titled `<parent title> · 旁注`.</sub>

---

## Why

A long tutorial conversation eventually costs you twice: every turn resends the whole
history, and once it gets long the automatic compaction starts dropping the details you
actually need — the exact command, the exact error, the code that changed.

The usual workaround is to open a second chat and paste the important parts across. That
loses the thread, and the paste is stale within ten minutes.

`dsh-sidecar` keeps the two conversations in one window and connects them properly:

| Need | How it is met |
|---|---|
| Keep the main chat light | Details are discussed in the side chat; the main chat never carries them |
| Still answer "what did we say in turn 12?" | The main chat is indexed; the side chat queries it |
| Read the exact original text | `read` by turn/seq, or `pull` a segment into the side chat's own context |
| Reuse what was worked out | Carry the last few Q&A pairs back into the main chat as one reference note |
| Catch up after the main chat moved on | `更新目录` appends an incremental catalog; the old one stays valid |

## What you get

- **A real second session** in the right sidebar (not a panel over your chat). The side
  chat writes nothing to the main conversation.
- **Catalog startup, not a dump.** The side chat opens with the first few turns in full,
  a ranked middle, and the most recent turns in full — plus an honest "these turns were
  not listed" line. Everything else is one tool call away.
- **One tool, five modes.** `search_tutorial` does `search` / `read` / `files` / `catalog` /
  `pull`, with turn, time and kind filters, fused ranking, pagination, and a self-diagnosis
  header that tells the model what was scanned.
- **Indexed across three sources**: chat text, tool calls with their errors, and files
  produced. Every record keeps its `seq` anchor.
- **Incremental catalog refresh** — `更新目录` adds only what is new, so the context grows
  by the delta rather than by another full catalog.
- **Carry-back with a tail**: the last 3 Q&A pairs (configurable) are compressed into one
  reference note, so the reasoning survives, not just the conclusion.
- **A narrowed toolset.** The side chat gets `read` / `glob` / `grep` / `read_image` /
  `working_directory` / `pwsh` / `web_search` / `web_fetch` / `search_tutorial` — and
  deliberately **no** `write` / `edit` / `subagent`, so it cannot quietly change your code.
- **Bring your own model.** A side chat is an ordinary session, so the composer's model
  picker works normally.

## Install

Requires DeepSeek Harness `0.2.2-rc.5` (the `engines.dsh` range is pinned; if it refuses to
install, the version differs).

**From a folder**

1. Unzip so you have a folder containing `package.json` and `index.js`.
2. DSH → **Plugins** → **Add plugin** → pick that **folder** (not a file inside it).
3. **Quit DSH completely and start it again** — not a page refresh. The host-side routes
   load at startup.
4. Open any conversation; a `侧聊` button appears under the composer.

**From a repository** — point *Add plugin* at `https://github.com/jam2h/dsh-sidecar`.
This path runs through pnpm: it clones the repository and writes into
`~/.dsh/profiles/<profile>/node_modules`.

Not verified end-to-end. Two failure modes seen on Windows:

- `ERR_PNPM_EPERM` — the installer subprocess cannot write to `node_modules` unless DSH
  runs elevated.
- `connection to github.com timed out` — the clone needs direct access to github.com.

If either happens, use the folder/zip install above. That path is tested.

If the button never appears, open the console (F12) and look for `sidecar` errors.

## Use

### Open a side chat

Click `侧聊` in the **main** conversation.

- **Click** — reopen the side chat this conversation used last (history intact).
- **Shift + click** — start a fresh one (replaces the "last one" pointer).

There is no `侧聊` button inside a side chat: side chats cannot spawn side chats.

### What the side chat opens with

```markdown
## 主对话目录（共 30 轮 · 已挑选 12 行）

> 这是目录，不是全文。开头与最近几轮是原文；其余细节用 search_tutorial 查。

### 开头（原文）          ← first 3 turns, complete
### 中部（按重要性挑选）    ← ranked lines, with ★含报错 / ★含文件改动
### 未列出  第 4–8、10–11 轮未列出（共 20 轮）
### 最近（原文）          ← last 5 turns, complete
```

The catalog is a map, not the territory. When the model needs the territory it calls the
tool — and the tool always reads the latest main conversation, because the index is
re-aligned before every query.

> The catalog can go stale (it is a snapshot); retrieval never does.

### Ask it to look things up

Plain language works — the model picks the mode:

- "what was that error in turn 12?"
- "which files did we change?"
- "pull turns 8–15 over here" (brings the original text into the side chat's context)
- "show me the catalog again"

### Carry conclusions back

`带回主对话` compresses the last few Q&A pairs into one reference note and injects it into
the main conversation.

It **does not appear immediately**: it surfaces before your next message in the main chat,
and it **does not** wake the main agent. That is deliberate — carrying something back should
not start a new turn.

### Catch up after the main chat moved on

Click `更新目录` in the side chat. It appends an incremental catalog covering only the turns
added since the last one, and says the earlier catalog is still valid. Nothing is rewritten;
the old catalog stays readable.

## Configuration

Set these in the plugin's config. Defaults shown.

| Key | Default | Meaning |
|---|---|---|
| `primeMode` | `catalog` | Startup content: `catalog` (default), `digest` (legacy full Q&A summary), `none` (inject nothing) |
| `toolName` | `search_tutorial` | Name of the retrieval tool |
| `searchLimit` | `5` | Default hits per page |
| `searchMaxChars` | `4000` | Max characters returned by one search |
| `pullMaxChars` | `8000` | Max characters moved into the side chat by `pull` (floor 1000) |
| `backflowMaxChars` | `3000` | Max characters of a carried-back note (floor 1200) |
| `backflowTurns` | `3` | How many recent Q&A pairs to carry back (1–6) |
| `allowShell` | `true` | Let the side chat run `pwsh` / `bash` |
| `allowWeb` | `true` | Let the side chat use `web_search` / `web_fetch` |
| `catalogHeadTurns` | `3` | Turns copied in full at the top of the catalog |
| `catalogTailTurns` | `5` | Turns copied in full at the bottom |
| `catalogTurnChars` | `1200` | Max characters per verbatim turn |
| `catalogMaxLines` | `80` | Max ranked lines in the middle section |
| `catalogMaxChars` | `20000` | Hard cap for the whole catalog |
| `indexChunkChars` | `3000` | Chunk size when indexing long messages |
| `indexMaxRecords` | `50000` | Index record ceiling |
| `indexTtlMs` | `2000` | Debounce between index rebuilds (`0` = always rebuild) |
| `indexPendingMax` | `500` | Live-event buffer before a full re-read |
| `maxDocChars` | `24000` | Legacy `digest` mode: total budget |
| `maxTurnChars` | `2000` | Legacy `digest` mode: per-turn budget |
| `headTurns` | `6` | Legacy `digest` mode: turns always kept |

## Security and permissions

Read this part before installing.

1. **The side chat can run `pwsh`, and it is sandboxed by default.** Writing outside the
   workspace is refused by the sandbox; crossing that line triggers an approval prompt you
   answer per call. The accurate statement is *refused by default, crossing needs your
   consent each time* — not "the side chat cannot escape".
2. **The side chat takes your profile's default permission preset**, not the main
   conversation's current mode. If your default is "full access", the side chat's shell is
   unrestricted too. Set the default to `workspace-write` if you want the safe behaviour.
3. **Web access is on by default** (`web_search` / `web_fetch`). Set `allowWeb: false` to
   keep the side chat offline.
4. **Everything stays local.** A side chat is an ordinary session; its log lives under your
   DSH data directory. Nothing is uploaded anywhere.

## Known limitations

- **The catalog can be outdated.** It is generated when the side chat is opened (or last
  refreshed). Use `更新目录`, or just ask — retrieval always sees the current main chat.
- **Side chats do not sync by themselves.** Turns added to the main conversation are pulled
  only when you click `更新目录` in the side chat.
- **One side chat per main conversation.** Shift+click replaces the pointer; the old side
  chat remains in the sidebar but the button will not reopen it.
- **The middle of the catalog is a selection, not everything.** Use the tool.
- **`pull` overlap memory is lost on restart** — pulling the same segment again re-occupies
  context. Functionality is unaffected.
- **Closing a side chat does not archive it** — it stays in the session list.
- **UI strings are Chinese only** for now; an English UI is a separate batch.
- **Version-pinned.** It will likely fail on DSH releases outside the `engines.dsh` range.

## Uninstall

Remove `dsh-sidecar` in *Plugins*, then **quit DSH completely and restart**.

Side chats created by the plugin are ordinary sessions and **are not deleted**.

## License

MIT — see [LICENSE](LICENSE).

---

# 中文说明

在 DeepSeek Harness 右侧栏开一个**独立会话**：主对话保持轻，细节在旁边聊。
主对话的问答被建成**可查索引**，侧聊按需查询——不是把历史复制一份过去。

## 为什么

长教程对话会付两次代价：每一轮都要重发全部历史；一旦变长，自动压缩开始丢掉你真正
需要的细节——那条命令、那个报错、改过的代码。

常见做法是另开一个对话把要点粘过去。线索断了，而且十分钟后粘贴的内容就过期了。

`dsh-sidecar` 把两个对话放在同一个窗口，并让它们真正连通：

| 需求 | 满足方式 |
|---|---|
| 主对话保持轻 | 细节在侧聊里聊，主对话不背 |
| 还要能回答"第 12 轮说了什么" | 主对话被索引，侧聊按需查询 |
| 要读原文 | `read` 按轮次/seq，或 `pull` 把整段搬进侧聊上下文 |
| 把结论带回去 | 最近几轮问答压成一条参考笔记带回主对话 |
| 主对话往前走了 | 点「更新目录」增量补新轮次，旧目录仍有效 |

## 安装

需要 DeepSeek Harness `0.2.2-rc.5`（`engines.dsh` 已锁定范围，装不上就是版本不符）。

1. 解压得到一个文件夹（里面有 `package.json` 和 `index.js`）。
2. DSH → **Plugins** → **Add plugin** → 选那个**文件夹**（不是里面的文件）。
3. **完全退出 DSH 再启动**——不是刷新页面。宿主面路由在启动时加载。
4. 打开任意对话，输入框下方出现「**侧聊**」按钮。

> 也可以让 **Add plugin** 指向仓库地址 `https://github.com/jam2h/dsh-sidecar`，但这条路径
> 走 pnpm + git clone，**未做端到端验证**：Windows 下未提权运行可能报 `ERR_PNPM_EPERM`，
> 无法直连 github.com 时会超时。遇到任一种，回到上面的解压安装。

## 怎么用

### 开一个侧聊

在**主对话**里点「侧聊」。

- **点一下** = 回到这个主对话上次开的侧聊（历史还在）
- **Shift + 点击** = 新开一个（替换"上次那个"的记录）

侧聊里没有「侧聊」按钮——不允许侧聊再开侧聊。

### 启动时看到什么

不是"主对话全文"，而是一份**目录**：

```
## 主对话目录（共 30 轮 · 已挑选 12 行）
> 这是目录，不是全文。开头与最近几轮是原文；其余细节用 search_tutorial 查。
### 开头（原文）        ← 前 3 轮，完整
### 中部（按重要性挑选）  ← 带 ★含报错 / ★含文件改动 的行
### 未列出  第 4–8、10–11 轮未列出（共 20 轮）
### 最近（原文）        ← 最近 5 轮，完整
```

**目录会过期，检索不会**：索引在每次查询前增量对齐，`search_tutorial` 永远读到最新的主对话。

### 让它查主对话

直接说人话，模型会自己选 mode：

- 「第 12 轮那个报错原文是什么」
- 「我们改过哪几个文件」
- 「把第 8–15 轮搬过来」（把原文拉进侧聊上下文，之后可反复对照）
- 「主对话的目录再给我看一遍」

五个模式：`search` 检索 / `read` 取原文 / `files` 列文件 / `catalog` 目录 / `pull` 搬段。

### 把结论带回主对话

侧聊输入框工具行里（模型名左边）的「**带回主对话**」，会把最近**几轮**问答
（默认 3 轮）压成一条参考笔记，注入主对话。

**它不会立刻出现**：排在你主对话的下一条消息之前才落账显示，而且**不会**唤醒主对话开始干活。
这是故意的——带回不该打断主线。

### 主对话更新了目录怎么办

点侧聊里的「**更新目录**」：只追加**新增轮次**的增量目录，并说明"之前那份仍然有效"。
旧目录不会被改写。

## 配置

| 键 | 默认 | 含义 |
|---|---|---|
| `primeMode` | `catalog` | 启动内容：`catalog`（默认）、`digest`（旧的完整摘录）、`none`（不注入） |
| `toolName` | `search_tutorial` | 检索工具名 |
| `searchLimit` | `5` | 每页默认条数 |
| `searchMaxChars` | `4000` | 单次检索返回上限 |
| `pullMaxChars` | `8000` | `pull` 搬入上限（下限 1000） |
| `backflowMaxChars` | `3000` | 带回笔记上限（下限 1200） |
| `backflowTurns` | `3` | 带回最近几轮问答（1–6） |
| `allowShell` | `true` | 允许侧聊跑 `pwsh` / `bash` |
| `allowWeb` | `true` | 允许侧聊联网 |
| `catalogHeadTurns` | `3` | 目录开头全文轮数 |
| `catalogTailTurns` | `5` | 目录结尾全文轮数 |
| `catalogTurnChars` | `1200` | 每轮全文上限 |
| `catalogMaxLines` | `80` | 中部挑选行上限 |
| `catalogMaxChars` | `20000` | 目录总上限 |
| `indexChunkChars` | `3000` | 长消息切块大小 |
| `indexMaxRecords` | `50000` | 索引条数上限 |
| `indexTtlMs` | `2000` | 重建防抖（0 = 每次重建） |
| `indexPendingMax` | `500` | 实时事件缓冲上限，超出全量重读 |
| `maxDocChars` / `maxTurnChars` / `headTurns` | 24000 / 2000 / 6 | 旧 `digest` 模式专用 |

## 权限与安全（重要）

1. **侧聊能用 `pwsh` 跑命令，默认受沙箱约束。** 写工作区外的文件会被拒绝；越界会弹**授权请求**，
   你逐次点同意才放行。准确说法是「**默认被拦、越界要你点头**」，不是「侧聊无法越界」。
2. **侧聊的权限来自你 profile 的默认权限预设**，不是主对话当前的设置。
   默认设成「完全权限」时，侧聊的 shell 也不受限。要安全就把默认设成 `workspace-write`。
3. **侧聊默认允许联网**（`web_search` / `web_fetch`）。不想联网就设 `allowWeb: false`。
4. **数据都在本机**。侧聊是普通会话，日志在 DSH 数据目录下，不上传第三方。

## 已知限制（别当 bug）

- **目录会过期**：它是快照。点「更新目录」或直接问（检索永远最新）。
- **侧聊不会自动同步**：主对话新增的轮次，只有你在侧聊里点「更新目录」才会补进来。
- **一个主对话只记一个侧聊**：Shift+点击替换记录，旧侧聊仍在列表里但按钮不再打开它。
- **目录中部是挑选过的**，不是全部。用工具查。
- **`pull` 的去重信息在重启后丢失**，重复搬同一段会重复占上下文（功能正常）。
- **关闭侧聊不会自动归档**，它还在会话列表里。
- **界面文案目前只有中文**，英文界面是独立批次。
- **版本锁定**：装到 `engines.dsh` 范围以外的版本大概率起不来。

## 卸载

Plugins 里移除 `dsh-sidecar`，然后**完全退出再启动**。

已经产生的侧聊会话**不会被删除**（它们是普通会话）。

## 许可

MIT，见 [LICENSE](LICENSE)。
