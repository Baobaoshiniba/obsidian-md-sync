# MD Sync · MD 同步

Selectively sync files between your Obsidian vault and a remote vault. Pull the manifest,
compare the differences, then choose which files to upload or download. **Nothing is
modified until you confirm.**

把 Obsidian 笔记库里的一部分文件，跟 `md.good-say.com` 上的仓库手动对着同步。
先拉一份服务器清单，比出哪些文件不一样，再按目录勾选哪些传上去、哪些收下来。
**确认之前它不会动任何文件。**

[Download](../../releases/latest) · [Install](#install) · [Troubleshooting](#遇到问题)

> **Not a replacement for Obsidian Sync.** This plugin talks to a self-hosted
> server that you must have an account on. See [Disclosures](#disclosures) below.

---

## Disclosures

Community directory policy requires the following to be stated clearly.

**An account is required for full access.** This plugin connects to
`md.good-say.com`, a vault server run by the plugin's author. Without an account
and an access token, the plugin cannot do anything beyond opening its panel.

**Network use.** The plugin sends HTTP requests to exactly one host, the server
URL configured in settings (default `https://md.good-say.com`). Requests go out
only when you open the panel or start a sync. It also allows pointing at a
different WebDAV-compatible server in settings; in that case traffic goes to
whatever host you configured. No other network requests are made.

**Accessing files outside of Obsidian vaults.** No. The plugin only reads and
writes files through Obsidian's own vault API, inside the vault it is loaded
into. It never touches paths outside the vault, and it does not read your
filesystem directly.

**No telemetry.** No analytics, no crash reporting, no usage tracking, client-side
or server-side. The only data that leaves your machine is the file content you
explicitly chose to sync, plus what the server needs to authenticate you.

---

## 它解决什么问题 · What it solves

在多台电脑之间同步笔记，常见做法是整库同步。但整库同步有两个麻烦：

- 你在这台电脑上有一套自己的目录结构，不想全传到服务器
- 服务器的仓库里可能有别人的东西，整库同步会把它一起拉下来

这个插件让你**自己挑**：拉一次清单，看清楚哪些文件不一样，勾要动的那些，再一次性同步。

---

## Install · 安装

### 第 1 步：下载

去 [Releases](https://github.com/Baobaoshiniba/obsidian-md-sync/releases) 页面，
下载最新版的 `md-sync-x.x.x.zip`，解压。

解压后得到一个 `md-sync` 文件夹，里面是：

```
md-sync/
├── manifest.json
├── main.js
└── styles.css
```

> 也可以直接 clone 这个仓库，把 `manifest.json`、`main.js`、`styles.css`
> 三个文件放进下面说的目录里。效果一样。

### 第 2 步：放进插件目录

打开你的 Obsidian 笔记库文件夹，找到：

```
<你的笔记库>/.obsidian/plugins/
```

把整个 `md-sync` 文件夹拖进去，最终路径是：

```
<你的笔记库>/.obsidian/plugins/md-sync/manifest.json
```

> **看不到 `.obsidian`？**
> 它是隐藏目录，名字前面有个点。
> - **macOS**：Finder 里按 `Cmd + Shift + .`（command + shift + 句点）
> - **Windows**：资源管理器「查看」里勾上「隐藏的项目」
>
> **更省事的办法**：Obsidian 设置 → 第三方插件，点那一排图标里的文件夹按钮，
> 会直接打开插件目录。

### 第 3 步：在 Obsidian 里启用

1. 打开 Obsidian **设置 → 第三方插件**
2. 如果「受限模式」开着，先关掉（这是 Obsidian 的安全开关，不关装不了第三方插件）
3. 点右边的**刷新**按钮
4. 在列表里找到 **MD 同步**，打开它

装好之后，左侧栏会多一个图标，或者在命令面板（`Cmd/Ctrl + P`）里搜「MD 同步」也能打开面板。

---

## 第一次使用 · First run

### 1. 填访问令牌

面板会提示你「先登录一下」，点「打开插件设置」，把**访问令牌**填进去。

令牌就是你的身份。**不要发给别人**——它等于仓库的读写权限。
还没有令牌的话，去 `md.good-say.com` 上你的账号里生成一个。

### 2. 选仓库

令牌填好之后，面板会列出你在服务器上的所有仓库。每个仓库旁边有一句说明：

> **工作笔记**
> 服务器上有 7818 个文件，718 MB。你自己最近传过，服务器上没有比你更新的东西。

它告诉你的不只是「有多少文件」，还有**选了它会怎么样**：

| 那句话 | 意思是 |
|---|---|
| 你在最新 | 服务器上的内容不比你新，同步会很轻 |
| 别人比你新 | 别人改过服务器上的文件，同步会先把他们的改动收下来 |
| 未同步过 | 你还没往这个仓库传过东西 |
| 别人在写 | 别人在动这个仓库，你还没参与 |
| 空仓库 | 服务器上还没有文件，选它等于开一个新的 |

**看清楚再选。** 选错要重拉几千个文件的清单，比较慢。

### 3. 指定本地目录（最关键的一步）

选完仓库，面板上会多出一行**本地目录**，写着「还没绑定本地目录，本地不参与比对」。
点它换一个目录，指定这个仓库对应你电脑上的哪个文件夹。

- 仓库就是整个笔记库 → 选笔记库根目录
- 只是某个子目录 → 选那个子目录

如果在面板上找不到这一行，也可以从 `⋯` 菜单里点「换本地目录」。

> ⚠️ **这一步选错会出事。**
> 绑定范围太大，清单里会混进不相干的目录（比如你存代码、存图片的目录），
> 同步的时候它们也会被算进去。
>
> 选完之后**先看一眼清单里的文件是不是你预期的那些**，再决定要不要继续。

---

## 日常使用 · Daily use

打开面板，它会**自动拉一次清单**。中间会显示「正在对比…」，文件多的仓库要几十秒。

出来之后是一棵文件树：

| 状态 | 意思 |
|---|---|
| 只在电脑上 | 服务器上还没有，可传上去 |
| 只在服务器上 | 电脑上还没有，可收下来 |
| 服务器上更新 | 别人改过，你这边是旧的 |
| 电脑上更新 | 你改过，服务器上是旧的 |
| 两边都改过，要你选留哪边 | 冲突，必须逐个决定 |
| 不用动 | 两边内容一样 |

### 界面上的按钮

汇总条下面那一行：

- **拉取清单** — 再跟服务器比一次
- **全选 / 全不选** — 按建议方向把能定的都定下来（冲突的不动）
- **搜索框** — 按文件名或目录名筛

每一行后面的按钮可以单独改方向。目录前面的复选框可以整目录勾选。

### 右上角 `⋯` 里的批量操作

| 菜单项 | 做什么 |
|---|---|
| 按建议方向 | 按推荐方向定下所有能定的行 |
| 全部传上去 | 把所有本地的传上去 |
| 全部收下来 | 把所有服务器的收下来 |
| 都先不动 | 清空所有选择 |

这些会**一次改几千行**，所以收在菜单里，得找一下才能点到。

### 最后才点「开始同步」

底栏那个主按钮才会真的动文件。在这之前，所有勾选都只是「打算」。

---

## 几条要知道的规则 · Rules to know

**冲突不会自动解决。**
两边都改过的文件会标出来，默认跳过。插件没能力替你判断哪个版本是你想要的——
那个判断只有你自己能做。

**删除永远是手动的。**
全选和所有批量操作都不会把任何行设成「删除」。

**「全选」不是「全部上传」。**
它按每个文件的建议方向走：只在本地→上传，只在服务器→下载。
把它理解成「一律上传」会把服务器上的文件覆盖成空，那是摧毁性的。

**第一次同步前，先读一眼顶部那句话。**
如果出现红色框写着「这次不是增量同步，是把整份内容倒进这个仓库」，
停下来看清楚——那是要灌几千个文件进去，跟你平常同步几个文件不是一回事。

**动手前备份。**
同步不会删你没勾的东西，但第一次用之前拷一份出来不费事。

---

## 遇到问题 · Troubleshooting

**装完在插件列表里看不到**
- 检查「受限模式」是不是还开着
- 点一下刷新按钮
- 确认路径是 `.obsidian/plugins/md-sync/manifest.json`，不要多套一层文件夹

**能打开但界面是空白的 / 提示要先登录**
令牌没填。点界面上的「打开插件设置」填进去。

**清单里混进了很多不相干的目录**
本地目录绑错了。去设置里换成正确的子目录，重新拉一次清单。

**拉清单很慢**
几千个文件的仓库第一次要几十秒，之后有缓存会快些。

**点了按钮没反应**
先看顶部有没有一行灰字在转（说明正在处理）。如果完全没有反应，
重载插件试试：设置 → 第三方插件 → 关掉再打开。

---

## 分发说明

**最省事的办法：直接把 [Releases](../../releases/latest) 页面的链接发给对方。**

如果他手动拷文件，**只给这三个**：

```
manifest.json
main.js
styles.css
```

**不要给 `data.json`。** 这个文件是插件运行时自己生成的，里面装着：

- 访问令牌
- 本机的绝对路径
- 每个仓库的 etag 记账

etag 尤其麻烦：别人拿到你机器的 etag，会以为文件都同步过，
该传的不传、该收的不收，而且**不会报错**。

对方第一次打开插件时会自己生成自己的 `data.json`。

---

## 开发

改完 `main.js` 或 `styles.css`，需要同步到实际加载它的插件目录才能生效：

```bash
# Obsidian 实际加载的位置
cp main.js styles.css manifest.json <你的笔记库>/.obsidian/plugins/md-sync/
```

然后在 Obsidian 里重载插件：设置 → 第三方插件 → 关掉再打开。

治本的办法是在插件目录建软链接指向这个仓库，避免两份副本漂移：

```bash
mv <你的笔记库>/.obsidian/plugins/md-sync <备份位置>
ln -s "$(pwd)" <你的笔记库>/.obsidian/plugins/md-sync
```

（`data.json` 会落在仓库目录里，已被 `.gitignore` 排除，不会被提交。）

---

## 环境要求

- Obsidian 1.4.0 或更高
- 桌面版和移动版都能装（`isDesktopOnly: false`）
- 需要一个 `md.good-say.com` 的账号

---

## 打包

改完代码要重新发包时：

```bash
python3 scripts/pack.py
```

会在 `~/Desktop/` 生成 `md-sync-<版本号>.zip`，版本号从 `manifest.json` 读。
脚本用白名单，只放那三个文件加说明文档，`data.json` 进不来。

> 顺带一句：macOS 自带的命令行 `zip` 不会给文件名写 UTF-8 标志位，
> 中文文件名到 Windows 上解压是乱码。所以打包脚本用的是 Python 的
> `zipfile`，别图省事换成 `zip -r`。

---

## 作者

Weixin Liu

## 版本

当前 0.1.0
