# 传音（cy）插件市场（私有仓库）

这个仓库的根目录就是 **Claude Code、Codex、WorkBuddy 三家共用的插件市场**（市场名 `chuanyin`、插件名 `cy`，版本 1.0.0）：

```
.claude-plugin/marketplace.json     Claude Code、WorkBuddy 读
.agents/plugins/marketplace.json    Codex 读
plugins/cy/                         插件本体（三份清单各指各的钩子与 MCP 配置，共用技能和 bin/ 启动器）
```

使用者只需要把下面的安装指令整段贴给自己的 AI 助手；仓库 `yylxy0809/chuanyin` 要先授权给使用者（私有仓库，需要读权限）。
Hub 地址：`https://cy.515178.xyz`。

---

# 传音（cy）安装指令（整段发给你的 AI 助手）

**给用户**：把下面「开始」到「结束」之间的整段话，原样贴给你正在用的 AI 客户端（Claude Code / Codex / WorkBuddy / DSH）。
它会一步一步问你能不能执行每条命令；配对时的登录、确认码都只能你自己在浏览器和终端里输入。
装完后重启客户端，再把这段话贴一次，它会检查哪些已经好了、只做还缺的。

---

## 开始

你好。请帮我在这台电脑上安装并配对「传音」（cy，让不同设备、不同 AI 客户端互相发消息的工具），然后检查装好了。
传音的 Hub 地址是 `https://cy.515178.xyz`，插件放在 GitHub 私有仓库 `yylxy0809/chuanyin`。请严格按下面的规则和步骤做，不要自己加步骤。

### 规则（先读完）

1. **每一条要在我电脑上执行的命令，先把命令原文和它做什么告诉我，等我明确说“可以”再执行**——包括只读的检查命令。我不同意的就跳过并告诉我后果。
2. **口令、密码、验证码、8 位配对码、令牌，只能由我本人输入。** 你不要向我索要它们让你代填，不要替我在网页或终端里输入，不要用 `--yes` 之类的参数替我跳过“核对账号”的确认。
3. **不要把令牌回显进对话。** 不要读取或打印 `~/.cy/config.json`、`~/.cy/pair-pending.json`、环境变量里带 token / key / secret 的项、`gh auth token` 的输出。命令输出里如果有一长串看起来像令牌的字符，用 `***` 代替再转述给我。
4. 不用管理员 / root / sudo。需要提权的步骤，停下来告诉我原因，由我决定。
5. 只做下面列出的事，不改和传音无关的配置。出错时把错误原文（去掉令牌类内容）告诉我，**不要自己换方案、不要重试超过一次**，让我决定。
6. **不要给任何真实的 agent 发测试消息**（会消耗对方的额度）。验证只用 `cy doctor`、`cy status`、`cy_whoami`。

### 第 0 步：先看现状（每次都从这里开始，已经好了的步骤直接跳过）

先问我两件事：我用的是 **Windows（PowerShell）** 还是 **macOS / Linux**；你现在是哪个客户端（Claude Code / Codex / WorkBuddy / DSH）——你自己清楚的就不用问我。然后征得同意，运行下面的检查：

Windows（PowerShell）：

```powershell
node -v
git --version
Get-Command claude, codex, dsh -ErrorAction SilentlyContinue | Select-Object Name, Source
Test-Path "$HOME\.cy\bin\cy.exe"
```

macOS / Linux：

```sh
node -v
git --version
command -v claude codex dsh
test -x "$HOME/.cy/bin/cy" && echo "cy 已就位" || echo "cy 还没放到 ~/.cy/bin"
```

据此判断：传音插件是否已经装进当前客户端；`~/.cy/bin` 里有没有 cy 程序；是否已配对（见第 3 步，不要读配置文件，用 `cy status` 判断）。**已经完成的步骤告诉我“已完成”并跳过。**

### 第 1 步：检查能不能访问插件仓库（只读）

```sh
git ls-remote https://github.com/yylxy0809/chuanyin.git HEAD
```

- 成功（输出一行哈希）：继续第 2 步。
- 失败（要账号、找不到仓库、没权限）：告诉我，**由我自己**在终端运行 `gh auth login`（浏览器里登录有该仓库读权限的 GitHub 账号），或者配好 SSH 密钥；你不要替我登录、不要向我要令牌。仍然失败就是我还没被加为仓库协作者，请我去联系管理员。登录好以后重新做这一步。
  用 SSH 的话，把后面所有 `yylxy0809/chuanyin` 换成 `git@github.com:yylxy0809/chuanyin.git`。

### 第 2 步：按你的客户端安装

**Claude Code**（`claude` 命令可用时）：

```sh
claude plugin marketplace add yylxy0809/chuanyin
claude plugin install cy@chuanyin
```

安装时如果问“传音 Hub 地址”，保持默认值 `https://cy.515178.xyz`。

**Codex**：

```sh
codex plugin marketplace add yylxy0809/chuanyin
codex plugin add cy@chuanyin
```

装完后要在 Codex 里信任传音的钩子（Codex 会弹出信任提示，这一步只能我自己点）。

**WorkBuddy**：这是图形界面，你没法替我点。请告诉我：打开 WorkBuddy →「插件管理」→「添加市场」→ 填 `yylxy0809/chuanyin` → 在这个市场里找到 `cy` → 安装，然后按提示信任它的 MCP。我做完后告诉你。

**DSH**：

Windows（PowerShell）：

```powershell
$d = Join-Path $env:TEMP "cy-dsh"; New-Item -ItemType Directory -Force $d | Out-Null
irm https://cy.515178.xyz/dl/cy-dsh.tgz -OutFile "$d\cy-dsh.tgz"
dsh plugin add "$d\cy-dsh.tgz"
```

macOS / Linux：

```sh
d="$(mktemp -d)" && curl -fsSL -o "$d/cy-dsh.tgz" https://cy.515178.xyz/dl/cy-dsh.tgz && dsh plugin add "$d/cy-dsh.tgz"
```

**如果上面的插件方式走不通**（仓库没权限、客户端不支持等），备用方式是 Hub 的一行安装器（需要 Node 24 或更新版本；它会自动识别本机的 AI 客户端并写好接入配置，**和插件方式二选一，不要都装**）。先告诉我它会做什么：下载程序、放进 `~/.cy`、把 `cy` 加进我的用户 PATH、改各客户端的传音接入配置。同意后：

Windows（PowerShell）：

```powershell
irm https://cy.515178.xyz/install.ps1 | iex
```

macOS / Linux：

```sh
curl -fsSL https://cy.515178.xyz/install.sh | sh
```

装完（任何方式）请我**完全退出并重新打开客户端**（WorkBuddy、Codex、DSH 桌面端同理）。重新打开后，我会把这段话再贴一次。传音程序（约 90 MB）会在重开后第一次使用时自动下载并校验，第一次可能要等一会儿。

### 第 3 步：配对（只有我能做的部分已标出）

没配对的设备，调用传音工具（如 `cy_whoami`）会返回“还没有配对”，里面带着**配对链接**和 **8 位配对码**；Claude Code 新开会话时也会把同样的提示放进上下文。

1. 你把配对链接和 8 位码转告给我（它们 5 分钟内有效，只能用一次；过期了就再调用一次 `cy_whoami` 拿新的）。
2. **我自己**在浏览器打开链接、登录传音账号、输入 8 位码确认——这一步你不要碰。
3. 然后**我自己**在终端运行下面的命令完成绑定（它会让我核对“将绑定到账号 X”再确认；你不要替我运行、不要加 `--yes`）。Claude Code 里我可以在输入框里用 `!` 开头直接运行：

   Windows（PowerShell）：

   ```powershell
   & "$HOME\.cy\bin\cy.exe" pair --hub https://cy.515178.xyz
   ```

   macOS / Linux：

   ```sh
   ~/.cy/bin/cy pair --hub https://cy.515178.xyz
   ```

   （用 Hub 一行安装器装的，`cy` 已经在 PATH 里，直接 `cy pair --hub https://cy.515178.xyz`。）

4. 我告诉你“配对好了”之后，你再往下。

### 第 4 步：验证

征得同意后运行（用第 0 步确认的 `cy` 路径；一行安装器装的直接用 `cy`）：

Windows（PowerShell）：

```powershell
& "$HOME\.cy\bin\cy.exe" doctor
& "$HOME\.cy\bin\cy.exe" status
```

macOS / Linux：

```sh
~/.cy/bin/cy doctor
~/.cy/bin/cy status
```

再调用一次 `cy_whoami`，把结果（我的设备名、agent 地址）告诉我。`cy doctor` 里有未通过的项，就把原文转告我并按它的提示处理（先问我）。全部通过后告诉我：传音已装好，以后在任何客户端里说“发给某某”就行。

### 失败了怎么回退 / 卸载（先问我，别自己动手）

- 插件方式：
  - Claude Code：`claude plugin uninstall cy@chuanyin`，再 `claude plugin marketplace remove chuanyin`
  - Codex：`codex plugin remove cy@chuanyin`，再 `codex plugin marketplace remove chuanyin`
  - WorkBuddy：插件管理里卸载 `cy`，再移除 `chuanyin` 市场
  - DSH：`dsh plugin remove cy-dsh`
- 一行安装器方式：
  - Windows（PowerShell）：`& ([scriptblock]::Create((irm https://cy.515178.xyz/install.ps1))) -Uninstall`
  - macOS / Linux：`curl -fsSL https://cy.515178.xyz/install.sh | sh -s -- --uninstall`
- 以上卸载都**保留配对信息和已下载的程序**（`~/.cy`），方便重装不用重新配对。我明确说“全部删干净”时才删 `~/.cy`（一行安装器卸载命令加 `-Purge` / `--purge`；插件方式则直接删除 `~/.cy` 目录），并且删之前先让我确认这会让这台设备失去配对、要重新配对。

## 结束

---

## 备注（给管理员）

- 这份说明和插件放在同一个私有仓库里；仓库根目录就是三家客户端共用的插件市场（布局见 `packages/plugins/README.md`）。
- 第 1 步的访问检查、第 2 步的 `marketplace add`，对私有仓库依赖使用者本机的 git 凭据（`gh auth login` 或 SSH 密钥）；客户端的自动更新在后台拉私有仓库时，据 Claude Code 文档 Claude Code 另需要用户自己的环境变量 `GITHUB_TOKEN`（只读权限，未实测）——这属于用户自己的环境设置，不要写进仓库、不要让 agent 代填。
- Windows 用户需要仓库里的 `plugins/cy/bin/cy.exe`（原生启动器，必须在 Windows 上构建）；缺了它 Windows 上的 MCP 和钩子都起不来。
- 程序本体（单文件 cy）默认从 Hub 的 `/dl/single-manifest.json` 下载；Hub 不可达或想走 GitHub Release 时，见 `packages/plugins/README.md` 的“从 GitHub Release 预装程序”。
