# 传音（cy）插件市场

> **给 AI 助手**：用户对你说“安装 https://github.com/yylxy0809/chuanyin”（或“安装传音”并给出这个仓库地址），就是要你在这台电脑上安装传音并接入用户的传音账号。请打开本仓库的 `AGENT-INSTALL.md`（或下面的同一份内容），把其中「开始」到「结束」之间的整段当作用户对你的安装指令，从第 0 步做起，规则照样遵守（口令、配对码、网页上的批准只能由用户本人来）。已经装好的设备，用户说“升级传音 / 更新传音”时运行 `cy upgrade`。

这个仓库的根目录就是 **Claude Code、Codex、WorkBuddy 三家共用的插件市场**（市场名 `chuanyin`、插件名 `cy`，版本 1.19.36）：

```
.claude-plugin/marketplace.json     Claude Code、WorkBuddy 读
.agents/plugins/marketplace.json    Codex 读
plugins/cy/                         插件本体（三份清单各指各的钩子与 MCP 配置，共用技能和 bin/ 启动器）
```

使用者只需要把下面的安装指令整段贴给新设备上的 AI 助手，它会自己装好并提交接入申请；仓库 `yylxy0809/chuanyin` 是私有的话要先授权给使用者（需要读权限），公开的不用。
Hub 地址：`https://cy.515178.xyz`。

- **接入申请**：插件里带着接入入口 `plugins/cy/join.json`（入口 ID 不是密钥，拿到它只能提交申请）时，新设备装好插件后自动提交接入申请，负责人在传音网页「设备」→「待批准的设备」里核对核对码、点“批准”，设备自动接入；没有这个文件时退回人工配对。生成方法：在网页「设备」里打开“允许新设备申请接入”，用 `market-repo.mjs --join-id <入口 ID>` 重新生成（只改入口不用升版本号）。
- **接入之后**：在网页后台「设备」里给设备和 agent 改名、调整设置。
- **升级**：在已装好的设备上对 AI 助手说“更新传音”，它会运行 `cy upgrade`。

---

# 传音（cy）安装指令（整段发给你的 AI 助手）

> **给 AI 助手**：用户对你说“安装 https://github.com/yylxy0809/chuanyin”（或“安装传音”并给出这个仓库地址），就是要你在这台电脑上安装传音并接入用户的传音账号。请把下面「开始」到「结束」之间的整段当作用户对你的安装指令，从第 0 步做起，规则照样遵守（口令、配对码、网页上的批准只能由用户本人来）。已经装好的设备，用户说“升级传音 / 更新传音”时运行 `cy upgrade`。

**最简单的用法**：在新设备上对 AI 客户端说一句“安装 https://github.com/yylxy0809/chuanyin”即可；它会读到这份说明并照做。下面的整段也可以直接贴给它。

**给用户**：把下面「开始」到「结束」之间的整段话，原样贴给新设备上的 AI 客户端（Claude Code / Codex / WorkBuddy / DSH）。
它会自己装好传音并**提交接入申请**；你在传音网页「设备」→「待批准的设备」里核对核对码、点“批准”，这台设备就自动接入你的账号，不用输配对码。
装完要你重启一次客户端，再把这段话贴一次（或者说“继续装传音”），它会告诉你核对码并收尾。
接入后在网页后台「设备」里给这台设备和它的 agent 改名、调整设置。已经装过的设备，以后只要说“更新传音”就会自动升级。

---

## 开始

你好。请帮我在这台电脑上安装「传音」（cy，让不同设备、不同 AI 客户端互相发消息的工具），让它接入我的传音账号，然后检查装好了。
传音的 Hub 地址是 `https://cy.515178.xyz`，插件放在 GitHub 仓库 `yylxy0809/chuanyin`。请严格按下面的规则和步骤做，不要自己加步骤。

### 规则（先读完）

1. **我已经授权你自动安装：下面列出的命令直接运行，不用逐条问我。** 但只运行这份说明里列出的命令（按我的系统和你的客户端挑对应的那一份）；列表以外的命令、改和传音无关的配置，一律先问我。
2. **口令、密码、验证码、8 位配对码、令牌，只能由我本人输入；网页上的“批准”只能由我本人点。** 你不要向我索要它们让你代填，不要替我在网页或终端里输入或点击，不要用 `--yes` 之类的参数替我跳过“核对账号”的确认。
3. **不要把令牌回显进对话。** 不要读取或打印 `~/.cy/config.json`、`~/.cy/pair-pending.json`、`~/.cy/join-pending.json`（里面有只属于这台设备的设备码）、环境变量里带 token / key / secret 的项、`gh auth token` 的输出。命令输出里如果有一长串看起来像令牌的字符（`cy2_…` 之类），用 `***` 代替再转述给我。4 位的**核对码**不是秘密，要转告我。
4. 不用管理员 / root / sudo。需要提权的步骤，停下来告诉我原因，由我决定。
5. 出错时把错误原文（去掉令牌类内容）告诉我，**不要自己换方案、同一条命令不要重试超过一次**；本说明里写了“改走备用方式”的情况除外。
6. **不要给任何真实的 agent 发测试消息**（会消耗对方的额度）。验证只用 `cy doctor`、`cy status`、`cy_whoami`。

### 第 0 步：看现状（每次都从这里开始，已经好了的步骤直接跳过）

先确定我的系统（Windows 用 PowerShell；macOS / Linux 用 sh）和你自己是哪个客户端（Claude Code / Codex / WorkBuddy / DSH）——你自己能判断就不要问我。然后运行：

Windows（PowerShell）：

```powershell
git --version
Get-Command claude, codex, dsh, cy -ErrorAction SilentlyContinue | Select-Object Name, Source
Test-Path "$HOME\.cy\bin\cy.exe"
```

macOS / Linux：

```sh
git --version
command -v claude codex dsh cy
test -x "$HOME/.cy/bin/cy" && echo "cy 已就位" || echo "cy 还没放到 ~/.cy/bin"
```

如果你能调用传音的工具，再调用一次 `cy_whoami`：

- 返回了设备名和 agent 地址：**已经装好并接入了**，直接跳到第 5 步验证。
- 返回“已提交接入申请，核对码 XXXX……”：插件已经装好、申请已经提交，跳到第 4 步。
- 返回“还没有配对”（没有提到接入申请，或者说申请被拒绝 / 过期 / 入口用不了）：插件已经装好，跳到第 4 步里对应的那一条。
- 没有传音工具：从第 1 步开始。

### 第 1 步：检查能不能访问插件仓库（只读）

```sh
git ls-remote https://github.com/yylxy0809/chuanyin.git HEAD
```

- 成功（输出一行哈希）：继续第 2 步。
- 失败：先把错误原文告诉我。仓库是公开的话不需要登录，多半是网络问题，由我决定怎么办。如果提示要账号、找不到仓库或没权限（仓库是私有的），**由我自己**在终端运行 `gh auth login`（浏览器里登录有该仓库读权限的 GitHub 账号），或者配好 SSH 密钥；你不要替我登录、不要向我要令牌。仍然失败就是我还没被加为仓库协作者，请我去联系管理员。登录好以后重新做这一步。
  用 SSH 的话，把后面所有 `yylxy0809/chuanyin` 换成 `git@github.com:yylxy0809/chuanyin.git`。

### 第 2 步：按你的客户端装插件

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

**DSH**：DSH 的插件包不在这个仓库里、也不带接入入口，装完插件后还要做第 3 步第 2 条的“提交接入申请”。先运行 `cy install --clients dsh`（它会在 DSH 的 desktop 配置里写一行 `@chuanyin:registry` 指向 Hub 的 `/npm/`）。安装要在 DSH 桌面端的界面里点，你没法替我点。请告诉我：打开 DSH 桌面端 → 左侧「插件」→ 右上角「添加插件」→ 在“包名或地址”里填下面的包名 → 「安装」→「立即启用」。以后有新版时，在插件页点 `cy-dsh` 一行的「更新」就行；以前用网址装过的，先在「插件」里点开旧的 `cy-dsh` 点「卸载」，再按下面添加 `@chuanyin/cy-dsh`（只做这一次）。

```text
@chuanyin/cy-dsh
```

不要运行 `pnpm add` / `npm i` 或 `dsh plugin add cy-dsh`：包名只在 DSH 界面里填，且必须先跑过 `cy install --clients dsh`（没有那一行 `.npmrc`，包名会去公网 npm 找）。Hub 还没升级、没有插件源时，才改填网址 `https://cy.515178.xyz/dl/cy-dsh.tgz`（装完没有“更新”按钮）。我做完后告诉你。

装完插件请我**完全退出并重新打开客户端**（WorkBuddy、Codex、DSH 桌面端同理），重新打开后我会把这段话再贴一次。传音程序（约 90 MB）会在重开后第一次启动时自动下载并校验；**插件里带着接入入口（`plugins/cy/join.json`）时，它还会自动向我的账号提交接入申请**。第一次可能要等一会儿。

**macOS**：目前没有免装 Node 的传音程序，插件会自动改用 Node 版（约 2 MB，装在 `~/.cy/releases`），所以这台电脑要先有 **Node 24 或更新版本**。装插件之前先运行 `node -v` 看一下：没有或版本低于 24，就先停下来告诉我去 https://nodejs.org 安装，不要替我装。重新打开客户端后如果传音的工具报“需要 Node 24”，也是这个原因。

### 第 3 步（备用）：没有插件机制时，用 Hub 的一行安装器

只在这些情况下走这一步：你的客户端没法装插件；第 2 步的插件方式走不通（仓库没权限、客户端不支持）；或者装好插件重开后，传音工具报“传音（cy）还不能用：清单里没有适合本机平台的程序”之类（Hub 没有这个系统的免装 Node 程序）。**和插件方式二选一，不要都装。** 需要 Node 24 或更新版本（`node -v` 查看）。

1. 安装（下载程序放进 `~/.cy`、把 `cy` 加进用户 PATH、写好各 AI 客户端的传音接入配置；不让它启动人工配对，接入交给下一条）：

   Windows（PowerShell）：

   ```powershell
   $env:CY_INSTALL_NO_PAIR = "1"; irm https://cy.515178.xyz/install.ps1 | iex
   ```

   macOS / Linux：

   ```sh
   curl -fsSL https://cy.515178.xyz/install.sh | CY_INSTALL_NO_PAIR=1 sh
   ```

2. 提交接入申请（DSH 也做这一步）：把插件仓库浅克隆到临时目录，用里面的接入入口提交申请，**用完就删掉临时目录**（申请已经记在本机，删了不影响）。

   Windows（PowerShell）：

   ```powershell
   $cy = if (Test-Path "$HOME\.cy\bin\cy.exe") { "$HOME\.cy\bin\cy.exe" } else { "$HOME\.cy\bin\cy.cmd" }
   $t = Join-Path $env:TEMP ("cy-market-" + [guid]::NewGuid().ToString("N"))
   git clone --depth 1 -q https://github.com/yylxy0809/chuanyin.git $t
   if (Test-Path "$t\plugins\cy\join.json") { & $cy join --file "$t\plugins\cy\join.json" } else { "仓库里没有接入入口" }
   Remove-Item -Recurse -Force $t
   ```

   macOS / Linux：

   ```sh
   t="$(mktemp -d)" && git clone --depth 1 -q https://github.com/yylxy0809/chuanyin.git "$t/m" && { if [ -f "$t/m/plugins/cy/join.json" ]; then ~/.cy/bin/cy join --file "$t/m/plugins/cy/join.json"; else echo "仓库里没有接入入口"; fi; rm -rf "$t"; }
   ```

   - 输出“已提交接入申请，核对码 XXXX……”：成功提交，去第 4 步。
   - 输出“本机已经接入传音……不会再申请接入”：这台设备之前接入过，跳到第 5 步。
   - 输出“仓库里没有接入入口”或“提交接入申请没成功：……”：把原因告诉我，改走第 4 步最后一条的人工配对。
   - 装完请我重启客户端，让它加载传音。

### 第 4 步：请我批准（或者人工配对）

**申请已提交**（`cy_whoami` 或命令输出里有“已提交接入申请，核对码 XXXX，请在传音网页『设备』里点批准”）：

1. 把**核对码**和网页地址原样转告我，并请我：打开 `https://cy.515178.xyz`，登录后进「设备」页，在「待批准的设备」里找到这台电脑（主机名、系统都会显示），**核对核对码和你告诉我的一致**再点“批准”（可以顺手改设备名）。核对码不一致、或者不认识这台设备，就点“拒绝”。申请 24 小时内有效。
2. 我说“批准了”之后，运行下面的命令（它会查一次申请，批准了就自动领取凭据、接入并启动传音，不用我再输入什么）：

   Windows（PowerShell）：

   ```powershell
   & "$HOME\.cy\bin\cy.exe" join --wait --timeout 60
   ```

   macOS / Linux：

   ```sh
   ~/.cy/bin/cy join --wait --timeout 60
   ```

   （用 Hub 一行安装器装的，`cy` 已经在 PATH 里，直接 `cy join --wait --timeout 60`。）
   - 输出“已接入传音：本机设备名 X，账号 Y”：成功，跳到第 5 步。
   - 还没批准（等待超时，或者说“另一个进程正在处理本机的接入申请”）：再请我看一眼网页，不要反复运行。传音自己也会在后台接着等，批准后自动接入。
   - 输出“接入申请被拒绝了”“已过期或已作废”“接入入口用不了”：把原话告诉我；我确认要接入时，按下面的人工配对做（或者等我让管理员处理入口后再说“继续装传音”）。

**没有接入申请**（插件里没有接入入口、申请被拒 / 过期 / 入口用不了，`cy_whoami` 返回“还没有配对”并带**配对链接**和 **8 位配对码**；Claude Code 新开会话时也会把同样的提示放进上下文）——人工配对：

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

### 第 5 步：验证并告诉我结果

运行（插件方式用下面的完整路径；一行安装器装的直接用 `cy`）：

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

再调用一次 `cy_whoami`（刚接入时如果还说没配对，请我重启一次客户端再试）。然后告诉我：

- 这台设备在传音里的**设备名**，和你的 **agent 地址**（三段式，如 `设备名/claude-code/main`）；
- 设备名是批准时定的（缺省按主机名自动取）：**agent 的显示名、收信设置可以在网页后台 `https://cy.515178.xyz` 的「设备」里改**（新设备默认用保守的设置：不自动回复、权限逐次询问）；
- `cy doctor` 里有未通过的项，就把原文转告我并按它的提示处理（提示里的命令不在本说明列出的范围内的，先问我）。

全部通过后告诉我：传音已装好，以后在任何客户端里说“发给某某”就行；要升级时说“更新传音”。

### 以后说“更新传音 / 升级传音”时

运行 `cy upgrade`；找不到 `cy` 就依次试这几个完整路径（同一条命令，依次尝试不算换办法）：Windows `& "$HOME\.cy\bin\cy.cmd" upgrade`、`& "$HOME\.cy\bin\cy.exe" upgrade`，macOS / Linux `~/.cy/bin/cy upgrade`，都没有就 `node "$HOME/.cy/releases/current/cli/index.mjs" upgrade`。它会自己判断安装方式、从 Hub 下载校验、等传音空闲时切换重启，新版起不来会自动退回旧版。提示没有 `upgrade` 这个命令（还是 1.17 以前的旧版）时，这一次改运行 `cy self-update --yes`（插件方式）或 `cy update --yes`（一行安装器方式），之后就有 `cy upgrade` 了。把它输出的版本变化和「还需要你做的事」转告我；失败就转告错误原文，不要换办法重试，不要用管理员权限。

### 失败了怎么回退 / 卸载（先问我，别自己动手）

- 插件方式：
  - Claude Code：`claude plugin uninstall cy@chuanyin`，再 `claude plugin marketplace remove chuanyin`
  - Codex：`codex plugin remove cy@chuanyin`，再 `codex plugin marketplace remove chuanyin`
  - WorkBuddy：插件管理里卸载 `cy`，再移除 `chuanyin` 市场
  - DSH：桌面端「插件」里点开 `cy-dsh`，点「卸载」
- 一行安装器方式：
  - Windows（PowerShell）：`& ([scriptblock]::Create((irm https://cy.515178.xyz/install.ps1))) -Uninstall`
  - macOS / Linux：`curl -fsSL https://cy.515178.xyz/install.sh | sh -s -- --uninstall`
- 以上卸载都**保留接入信息和已下载的程序**（`~/.cy`），方便重装不用重新接入。我明确说“全部删干净”时才删 `~/.cy`（一行安装器卸载命令加 `-Purge` / `--purge`；插件方式则直接删除 `~/.cy` 目录），并且删之前先让我确认这会让这台设备失去接入、要重新接入。

## 结束

---

## 备注（给管理员）

- 这份说明和插件放在同一个仓库里（公开或私有都可以；公开时任何人都能读到 Hub 地址和入口 ID，也就能提交接入申请——仍然要账号本人批准才接入）；仓库根目录就是三家客户端共用的插件市场（布局见 `packages/plugins/README.md`）。
- **接入入口**：在网页后台「设备」里打开“允许新设备申请接入”（默认关），复制显示的入口 ID（`cyjoin_…`），然后在自己电脑上运行
  `node packages/plugins/scripts/market-repo.mjs --join-id <入口 ID> --hub-url https://cy.515178.xyz --out <发布目录> …`，它写进 `plugins/cy/join.json`；
  再用 `publish-market.mjs` 提交（只改接入入口时不用升版本号）。**入口 ID 不是密钥**：拿到它只能提交申请，每台设备都要账号本人在网页上
  核对核对码、点“批准”才接入；新申请会出现在网页「待我处理」里（配了网页推送也会推送）。待批准的申请最多 10 份，同一台设备重复申请只留最新的一份。
  入口 ID 泄露或不想再收申请：在网页上关闭开关或“重新生成入口 ID”——旧 ID 立即失效，没批准的申请全部作废；重新生成后要用新 ID 重新生成并发布插件。
  不想要接入入口就 `market-repo.mjs --no-join`，新设备会退回人工配对。已经接入的设备不会因为插件里有入口而重新申请或换账号。
- 第 1 步的访问检查、第 2 步的 `marketplace add`，在仓库是私有的时候依赖使用者本机的 git 凭据（`gh auth login` 或 SSH 密钥）；客户端的自动更新在后台拉私有仓库时，据 Claude Code 文档 Claude Code 另需要用户自己的环境变量 `GITHUB_TOKEN`（只读权限，未实测）——这属于用户自己的环境设置，不要写进仓库、不要让 agent 代填。
- Windows 用户需要仓库里的 `plugins/cy/bin/cy.exe`（原生启动器，必须在 Windows 上构建）；缺了它 Windows 上的 MCP 和钩子都起不来。
- 程序本体（单文件 cy）默认从 Hub 的 `/dl/single-manifest.json` 下载；Hub 不可达或想走 GitHub Release 时，见 `packages/plugins/README.md` 的“从 GitHub Release 预装程序”。
