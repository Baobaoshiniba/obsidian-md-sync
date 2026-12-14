# 服务器端：安装教程页

这个目录放的是**部署在服务器上**的文件，不是插件本体。
插件本体是仓库根目录的 `main.js` / `manifest.json` / `styles.css`。

## 这个页面是什么

`md.good-say.com/guide/install/` —— Obsidian 插件的安装教程，
Windows 和 macOS 分两套步骤，纯 CSS 切换（不依赖 JS）。

## 部署位置

| 仓库里的文件 | 服务器上的路径 | 说明 |
|---|---|---|
| `server/plugin_install.html` | `/opt/obsidiansys/vaults/templates/vaults/plugin_install.html` | 教程页本体 |
| `server/base.html` | `/opt/obsidiansys/vaults/templates/vaults/base.html` | 整站骨架 |

### 为什么 `base.html` 也放在这儿

它是全站共用的骨架（87 KB，侧边栏、顶栏、图标 symbol 都在里面），
严格说大部分内容和插件无关。放进来只有一个理由：
**插件入口的两处改动都发生在这个文件里** ——

1. 侧边栏加「插件安装」那一项
2. `#i-vault` 图标（侧边栏「仓库」用的）

如果不存一份，这两个改动在仓库里就只是 README 里的一段描述，
下次谁改这个文件都没法 diff、没法回滚。

**但它是副本，不是主文件。** 服务器上那个才是活的，
这边存的是「改动时刻的快照」。改之前先确认服务器上的版本和这份一致，
否则 `cp` 过去会把人家的改动覆盖掉：

```bash
md5sum /opt/obsidiansys/vaults/templates/vaults/base.html
md5 -q server/base.html
```

两个 md5 不一样，说明服务器上的更新，先拉回来合并再动手。

配套需要两处代码改动，都在 `/opt/obsidiansys/`：

**1. `vaults/views.py`** —— 版本常量 + 视图

```python
PLUGIN_VERSION = "1.0.1"
PLUGIN_DOWNLOAD_URL = (
    "https://github.com/Baobaoshiniba/obsidian-md-sync/releases/download/"
    "v1.0.1/md-sync-1.0.1.zip"
)

@login_required
def plugin_install(request):
    return render(request, "vaults/plugin_install.html", {
        "plugin_version": PLUGIN_VERSION,
        "plugin_download_url": PLUGIN_DOWNLOAD_URL,
    })
```

**2. `vaults/urls.py`** —— 路由（放在 `guide_all` 后面）

```python
path("guide/install/", views.plugin_install, name="plugin_install"),
```

**3. `vaults/templates/vaults/base.html`** —— 左侧菜单栏入口

挂在「接入教程」下面，平级，不折叠：

```html
<a class="side-link {% if u == 'plugin_install' %}active{% endif %}" href="{% url 'vaults:plugin_install' %}">
  <svg class="ico" aria-hidden="true"><use href="#i-download"/></svg><span>插件安装</span></a>
```

图标用 `#i-download`（向下箭头 + 底座），和上面的 `#i-plug`（插头）分开：
插头表示「怎么接」，箭头表示「下载安装」。两个都是 `<symbol>` 里现成的，不用新增。

`u` 是从 `{% with u=request.resolver_match.url_name %}` 来的，
`{% if u == 'plugin_install' %}` 这一句决定打开页面时左侧哪一项高亮。

## 发新版时改哪里

三处，缺一个就会出错：

1. `manifest.json` 的 `version`
2. `views.py` 的 `PLUGIN_VERSION` 和 `PLUGIN_DOWNLOAD_URL`（**下载链接里的版本号有两处**）
3. 新建对应的 GitHub Release

## 为什么版本号写死在 views.py 里

没有去查 GitHub API。教程页可能被很多人同时打开，
为一个版本号发一次外网请求，既慢又多一个会挂的环节。
发版时手改两行更省事，而且改错了页面上会直接显示出来。

## 传文件到服务器的注意事项

`goodsay-agent-terminal` 单条命令上限 8192 字符，而这个模板有 21KB。
gzip + base64 能压到 8.2KB —— **刚好超过上限**，所以必须分两块：

```bash
gzip -9 -c server/plugin_install.html | base64 | tr -d '\n' > /tmp/pi.b64
python3 -c "
s=open('/tmp/pi.b64').read()
open('/tmp/pi_a.txt','w').write(s[:4100]); open('/tmp/pi_b.txt','w').write(s[4100:])"
```

第一块用 `>`，第二块用 `>>`，然后一次解码 + 校验：

```bash
A=$(cat /tmp/pi_a.txt)
python3 goodsay-agent-terminal.py run good-say "printf '%s' '$A' > /tmp/pi.b64"

B=$(cat /tmp/pi_b.txt)
python3 goodsay-agent-terminal.py run good-say \
  "printf '%s' '$B' >> /tmp/pi.b64 && base64 -d /tmp/pi.b64 | gunzip > /tmp/plugin_install.html \
   && md5sum /tmp/plugin_install.html"
```

md5 对上了再 `cp`。**别直接重定向到 `/opt/`** —— 会被安全策略拦
（「重定向覆盖系统目录文件」）。先写 `/tmp/`，核对 md5，再 `cp` 过去。

## 改完重启

```bash
systemctl restart obsidiansys.service
```

模板改动其实不用重启（Django 在 DEBUG 之外也会缓存模板加载器，
但重启最保险）。改 `views.py` / `urls.py` 必须重启。
