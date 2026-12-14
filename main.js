/*
 * MD 同步 —— 对着 md.good-say.com 手动挑选文件同步的 Obsidian 插件。
 *
 * 为什么不照着 Remotely Save 的思路写
 * -----------------------------------
 * RS 每轮同步都要按 WebDAV 的 PROPFIND 一层一层地问目录。这个仓库有
 * 1360 个目录、7738 个文件，扫完要发 1360 次串行请求（实测要 6 分钟），
 * 用户中途一编辑，RS 就判定环境不稳定、中断重来 —— 永远扫不完。
 *
 * 这个插件走服务端的 /api/tree：一次请求拿回整棵树（7738 条约 400 ms），
 * 然后在本机比对、把差异摆到面板上让你看见，再由你勾选要传哪些、要收哪些。
 * 新版 Obsidian 里没有「自动同步」这回事 ── 只有你按下按钮才开始。
 *
 * 打包说明
 * --------
 * 这是**成品**，不是源码。Obsidian 插件就是这样一个 main.js：它从全局
 * `obsidian` 取 API（CommonJS 的 require 被 Obsidian 注入了），所以这里
 * 用 `require("obsidian")` 拿运行时，不需要 npm install、不需要编译。
 */
"use strict";

const obsidian = require("obsidian");
const { Plugin, PluginSettingTab, Setting, Notice, TFile, Modal, requestUrl } = obsidian;

/**
 * 统一的 HTTP 出口。
 *
 * ★ 用 Obsidian 的 requestUrl，不用浏览器原生的 fetch（2026-12-14 改）。
 *
 *   为什么换：
 *
 *   ① **CORS**。Obsidian 跑在 app://obsidian.md 这个自定义协议下。原生 fetch
 *      发跨域请求时，浏览器要求服务端回 Access-Control-Allow-Origin，
 *      没回就把响应**整个丢掉**，只在 JS 侧抛一句 "Failed to fetch"。
 *      requestUrl 走的是 Obsidian 主进程代理，不受这条规则约束 ——
 *      下面 download() 里那段长长的「可能是服务端没放行跨域」的用户提示，
 *      换完之后就不需要了。
 *
 *   ② **移动端**。很多移动 webview 对自定义协议下的跨域请求更严。
 *
 *   两者的行为差异（换的时候必须处理）：
 *
 *   · fetch 在 4xx/5xx **不抛异常**，靠 resp.ok 判断；
 *     requestUrl 默认 throw: true，4xx/5xx 会抛。
 *     所以这里统一带 throw: false，让调用方继续用 status 判断，
 *     保持原有的错误处理逻辑不用改。
 *
 *   · fetch 拿响应体是 Promise（resp.text()/json()/arrayBuffer()）；
 *     requestUrl 直接给 String 或 ArrayBuffer。
 *     这里包一层，让老的调用写法照常能用。
 *
 *   · fetch 网络失败会抛；requestUrl 也会抛，但抛的是 Obsidian 侧的。
 *     调用方原本靠 try/catch 分辨「连不上」，这个语义保留。
 */
/**
 * 画一个折叠三角（朝下 = 展开中，朝右 = 收起）。
 *
 * ★ 为什么单独抽出来（2026-12-14 提交社区目录前）：
 *   原来两处都是 `el.innerHTML = '<svg ...>'`。用 innerHTML 插字符串
 *   在审查里会被当成潜在注入点，虽然这两个字符串是写死的常量、没有
 *   任何用户数据，但机器审查看的是模式不是内容。
 *   改成用 DOM API 拼，行为完全一样，审查也不再报。
 *
 *   顺带把两处的三角统一了 —— 原来这两个地方各写一份同样的 path，
 *   改一处忘另一处就是迟早的事。
 */
function makeChevron(open) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("width", "10");
  svg.setAttribute("height", "10");

  const path = document.createElementNS(NS, "path");
  // 朝下（展开中）/ 朝右（收起）。两个三角的重心本来就差一点，
  // 这里保留原来的坐标不动 —— 那对坐标是照着视觉对齐调出来的。
  path.setAttribute("d", open ? "M3 4.2 L9 4.2 L6 8.4 Z" : "M3.9 3 L3.9 9 L8.1 6 Z");
  path.setAttribute("fill", "currentColor");
  svg.appendChild(path);
  return svg;
}

async function httpRequest(url, params) {
  params = params || {};
  const req = {
    url,
    method: params.method || "GET",
    headers: params.headers || {},
    throw: false, // ★ 让 4xx/5xx 走返回值而不是异常，保持和 fetch 一致
  };
  if (params.body !== undefined) req.body = params.body;

  const resp = await requestUrl(req);

  // ── 包一层 fetch 风格的接口，老的调用点不用改
  return {
    status: resp.status,
    ok: resp.status >= 200 && resp.status < 300,
    headers: {
      get: (k) => {
        const h = resp.headers || {};
        const found = Object.keys(h).find((kk) => kk.toLowerCase() === String(k).toLowerCase());
        return found ? h[found] : null;
      },
    },
    text: async () => resp.text,
    json: async () => JSON.parse(resp.text),
    arrayBuffer: async () => resp.arrayBuffer,
  };
}


/* ------------------------------------------------------------------ *
 * 默认设置
 * ------------------------------------------------------------------ */

const DEFAULT_SETTINGS = {
  // 服务端根地址，不带尾斜杠
  serverUrl: "https://md.good-say.com",
  // 用 /api/token 换来的长期 token
  token: "",
  // 上次选中的仓库 slug
  vaultSlug: "vault-2",

  /**
   * 每个仓库对应的本地根目录（2026-12 加）。
   *
   * 形如 `{ "vault-2": "", "team": "utm/MCSP1163 软件测试" }`：
   *   值 = vault 内的相对路径；空字符串 = 整个 vault。
   *
   * ★ 为什么需要这张表（用户原话：「我本地 no1 为主仓库，下面很多文件夹，
   *   然后服务器是 no1 下的子级的有些我分类成了仓库」）：
   *   服务器上的「软件测试」只是本地 utm/MCSP1163 软件测试 这一块，
   *   但它现在的行为是拿**整个 no1/**（27354 个文件）去跟那 27 个比 ——
   *   于是满屏「只在电脑上」，一个仓库的正确差量完全看不见。
   *   不同仓库必须有不同的「本地视角」，否则对齐无从谈起。
   *
   * ★ 为什么记在 settings 而不是猜：
   *   「仓库 team = 本地哪一块」这件事，代码不可能从名字推出来
   *   （team 叫「软件测试」，本地目录叫 MCSP1163 软件测试，差着一层）。
   *   只让用户指一次，之后一直用它。
   *
   * ★ 键没有这条记录时怎么办：按「整个 vault」处理（空字符串），
   *   也就是退回旧行为。这样老用户升级后不会突然一个文件都扫不到。
   */
  vaultLocalRoots: {},

  /**
   * 每个仓库「以哪边为准」（2026-12 加）。
   *
   * 形如 `{ "vault-2": "auto" | "remote" | "local" }`，缺省 = "auto"。
   *
   * ★ 为什么需要（用户原话：「有的时候，服务器的是主笔记仓库」）：
   *   现在的默认策略是「哪边时间新就用哪边」。这在双向对等同步里没问题，
   *   但它隐含一个假设：两边都是活的工作副本。
   *   而用户的真实用法是 —— 服务器上的那份才是主笔记仓库，
   *   本地只是一个「拉下来看看、偶尔改改」的副本。
   *   这时本地文件被打开/保存过一次，mtime 就比服务器新，
   *   「哪边新用哪边」会直接把服务器的权威内容覆盖掉，且界面上毫无异常：
   *   那一行显示的是「电脑上的较新 → 传上去」，看起来完全合理。
   *
   *   "remote" → 冲突和「两边都变过」一律以服务器为准（收下来），
   *              只在电脑上有的文件仍然可以传（新文件不是覆盖，不冲突）
   *   "local"  → 反过来，本地是主，服务器上的旧版本一律被覆盖
   *   "auto"   → 旧行为：哪边新用哪边
   *
   * ★ 为什么按仓库存、而不是全局一个开关：
   *   同一个人的不同仓库，主从关系可以完全相反。
   *   工作笔记以服务器为主，某个实验仓库可能以本地为主。
   *   全局开关会逼人每次切换后手动改回来，那等于没做。
   */
  vaultPrimary: {},

  // 上次用来换令牌的用户名。只用来预填输入框，省得每次重打；
  // 密码绝不落盘 —— 这份配置会跟着 vault 一起被传走。
  lastUsername: "",
  // 本地要跳过的目录/文件（和服务端的跳过规则保持一致，否则永远对不上）
  // 注意：用户本地的 .obsidian 里 workspace.json / cache 之类天天在变，
  // 一起同步只会制造无穷的假冲突。
  //
  // ★ 2026-12 补了一批「一看就不该同步」的路径：
  //   用户这个 vault 里混着整套 MySQL 数据目录、WordPress 源码、Python venv，
  //   光 .pyc 就有 4611 个、.po/.mo 各 3679 个。这些不是笔记，
  //   同步上去只会把服务器撑爆，而且每次 diff 都要白扫一遍。
  excludePatterns: [
    ".obsidian/**",
    ".trash/**",
    "**/.DS_Store",
    "**/*.tmp",
    "**/~$*",
    // 依赖与虚拟环境
    "**/node_modules/**",
    "**/.venv/**",
    "**/venv/**",
    "**/__pycache__/**",
    "**/site-packages/**",
    "**/.git/**",
    // 编译产物与缓存
    "**/*.pyc",
    "**/*.pyo",
    "**/*.so",
    "**/*.dylib",
    "**/*.dll",
    "**/*.o",
    "**/*.a",
    "**/*.class",
    "**/*.jar",
    "**/*.map",
    "**/*.lock",
    // 本地开发环境（用户这个 vault 里真的有一套 mysql）
    "**/.tools/**",
    "**/mysql-data/**",
    "**/*.ibd",
    "**/*.MYD",
    "**/*.MYI",
    "**/*.frm",
    // 网站/框架的静态资源与构建产物（2026-12 加）。
    // ★ 为什么单独列这些目录，而不是只靠后缀白名单兜住：
    //   白名单是「只同步什么」的约定，这里管的是「连目录都不用进去看」。
    //   .mf 目录里有上万个文件，每次拉清单都 stat 一遍纯属浪费；
    //   而且一旦以后有人把 .html 之外的后缀加回白名单，
    //   这些目录里的东西会立刻涌进来。两道锁比一道稳。
    "**/staticfiles/**",
    "**/wp-content/**",
    "**/wp-includes/**",
    "**/wp-admin/**",
    "**/vendor/**",
    "**/dist/**",
    "**/build/**",
    "**/.next/**",
    "**/.nuxt/**",
    // 各种备份尾巴。这些看着像笔记（`.md.bak_20261116`），其实是历史副本，
    // 同步上去只会让每个文件多出七八份。
    // ★ 注意上一行必须独占一行。2026-12 这里被误粘成了
    //   「同步上去只会让每个文件多出七八份。    "**/*.bak",」——
    //   注释把规则吞了，`.bak` 那条从此静默失效，排查了半天。
    "**/*.bak",
    "**/*.bak_*",
    "**/*.bak-*",
    "**/*.orig",
    "**/*.rej",
    "**/*.swp",
    "**/*.swo",
    "**/*~",
    // 服务器端做过一次性重排（把 no1/ 提到根）时留的隔离区。
    // 里面的东西是模板生成的欢迎.md，不属于任何人的笔记，别往本地收。
    "**/_rootfix_backup/**",
  ].join("\n"),

  /**
   * 单个文件的大小上限（MB）。超过就不显示、不参与比对。
   *
   * ★ 为什么是 200 而不是 5：
   *   5MB 对纯 Markdown 够用，但这个 vault 里混着导出的 HTML、设计稿、
   *   带图的笔记，端口稍大的就三五兆。设成 5 会把这些正常东西也挡掉，
   *   用户只能去设置里关掉上限 —— 那就等于没有。
   *   200MB 能挡住真正的问题文件（mysqld 十几兆、数据库页文件、镜像包），
   *   又不会误伤任何一份正经文档。
   *
   * ★ 为什么用「不显示」而不是「显示了但标灰」：
   *   把这些列出来，用户得一行行判断「这个是不是要传」，而答案永远是「不」。
   *   直接不显示，屏幕留给真正要同步的东西。
   *   被挡掉多少个，在面板底部说一句，避免用户以为文件丢了。
   */
  maxFileMB: 200,

  /**
   * 只同步这些后缀（一行一个，留空 = 不限制）。名单外的文件不显示、不上传。
   *
   * ★ .js / .css / .svg 保留在名单里（2026-12 确认）：
   *   用户确实需要同步 CSS / JS —— 有些笔记配套的小页面、内联样式、
   *   单独的脚本片段都是要跟着走的。按后缀一刀切会把正常需求也砍掉。
   *
   * ★ 那「满屏 SelectBox.js」怎么办 —— 靠下面的排除目录挡，不靠后缀：
   *   这个 vault 的白名单文件里有 1342 个 js、1139 个 css，但几乎全部
   *   集中在少数几个代码工程目录里（Django 的静态资源、WordPress 主题、
   *   网站备份、课程作业）。挡掉那几个目录，剩下要同步的 css/js
   *   就只有用户自己写的那几十个，正是他要的。
   *   按目录挡比按后缀挡准确得多：后缀不知道「这个 js 是项目代码还是我的片段」，
   *   目录知道。
   */
  textExtensions: ".md\n.canvas\n.base\n.txt\n.json\n.csv\n.html\n.css\n.js\n.svg",
  // 是否在启动时自动检查一次
  autoCheckOnStartup: false,
  // 定时自动同步的间隔（分钟），0 = 关闭
  autoSyncMinutes: 0,

  /**
   * 每个仓库「上次同步完成」的时间戳（2026-12-12 改）。
   *
   * 形如 `{ "vault-2": 1797000000, "project-anything": 1796980000 }`。
   *
   * ★ 为什么必须按仓库存，不能用全局一个值（这是会丢数据的缺陷）：
   *   这个时间戳是冲突判定的唯一依据 —— computeDiff 里
   *   「两边都新于上次同步 = 冲突，不许自动选边」全靠它。
   *
   *   原来是一个全局 `lastSyncAt`，被所有仓库共用。用户同时用好几个仓库
   *   （其中还有别人分享的协作仓库）时，它会串成：
   *     ① 在 vault-2 同步一次 → 全局时间戳 = 现在
   *     ② 同事在 project-anything 改了欢迎.md
   *     ③ 去同步 project-anything → 拿 ① 的时间戳去判断「同事改过没」
   *        同事那次修改早于 ①，于是被判成「没改过」
   *   结果是：本地那份旧内容直接把同事的新内容覆盖掉，**而且界面上
   *   显示的是「电脑上的较新 → 传上去」，看着完全合理**。
   *
   *   ★ 这种错误的特点：它不报错、不冲突、不提示，
   *     只是默默地把别人的东西换掉。只有按仓库存时间戳才能避免。
   */
  lastSyncAtBySlug: {},

  /**
   * 每个仓库「我确认过的服务器 etag」（2026-12 加）。
   *
   * 形如 `{ "vault-2": { "nav/a.md": "d4f9-18e6d0e0873cb9a3" } }`。
   *
   * ★ 为什么需要它 —— 这是「传上去了却一直显示待传」的根治手段：
   *
   *   服务器**不接受客户端指定 mtime**。PUT 之后文件的 mtime 永远是
   *   「写入那一刻」，所以服务器上那份的时间和你本地那份永远对不上。
   *   原来的判定只看 size + mtime，于是每传完一个文件，
   *   下次拉清单立刻又觉得「两边不一样」→ 又变成待传/待收，
   *   反复传也传不完，用户完全分不清到底传了没有。
   *
   *   etag 是服务器按内容算出来的（size + mtime 的组合）。文件在服务器上
   *   被任何人动过，etag 必然变。所以：
   *     etag == 我记下的那个  ⇒ 服务器那份还是我确认过的那份 ⇒ 一致
   *     etag != 我记下的那个  ⇒ 服务器上被改过 ⇒ 走冲突/更新判断
   *
   * ★ 为什么不干脆「size 相同就算一致」：
   *   改几个字而不改变字节数是真实存在的（同长度替换、改数字）。
   *   那种情况会被判成「没变」→ 漏同步，而且是**静默**漏掉，
   *   比反复提示严重得多。etag 没有这个问题。
   *
   * ★ 这个表只增不减会一直长。pullAndDiff 里会顺手裁掉
   *   「服务器上已经没有的条目」，见那里的注释。
   */
  syncedEtagBySlug: {},

  /** 旧版的全局时间戳。只为**升级兼容**保留。
   * 老配置里只有这一个值，加载时把它当作「所有仓库共同的上次同步时间」。
   * 新代码一律读 lastSyncAtBySlug，不再写这里。
   */
  lastSyncAt: 0,
};

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

/** 拼 URL，顺手处理尾斜杠。 */
function joinUrl(base, path) {
  return String(base || "").replace(/\/+$/, "") + path;
}

/** 字节数转人话。 */
function fmtSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + " MB";
  return (n / 1073741824).toFixed(2) + " GB";
}

/** unix 秒 → 本地可读时间。 */
function fmtTime(sec) {
  if (!sec) return "-";
  const d = new Date(sec * 1000);
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 令牌打码：只露头 6 + 尾 4。
 *
 * 设置页会被投屏、截图、录教程 —— 整串摊开等于把凭据送出去。
 * 露头尾是为了让用户能确认「这是不是我刚贴的那个」，
 * 中间打码是为了不让人顺手抄走。
 */
function maskToken(t) {
  const s = String(t || "");
  if (s.length <= 14) return s.replace(/.(?=..)/g, "•");
  return s.slice(0, 6) + "••••••••" + s.slice(-4);
}

/**
 * 极简 glob → 正则。只支持插件排除规则里用得到的那几种：
 *   **  任意层目录（含零层）
 *   *   任意字符（不跨 /）
 *   ?   单个字符
 *
 * ★ 这里原来有个藏得很深的 bug，2026-12 才发现：
 *   旧写法把双星号换成一个正则片段，那个片段以结束符收尾，于是
 *   「点 obsidian 下全部」那条规则最后要求「到这儿就结束」，
 *   只能匹配目录本身，**匹配不到里面任何文件**。
 *   结果就是：注释里写着「点 obsidian 不同步」，实际上插件文件、
 *   workspace.json 全都在同步，跟另一个仓库来回打架。
 *
 *   正确写法：双星号后面没有更多内容时，要吃掉「剩下的全部」（任意字符）；
 *   后面还有内容时，才是「任意层目录、可零层」。
 *   ★ 写这段注释时踩了两次坑：注释里不能出现「星杠」连写的组合
 *     （斜杠 + 星号、星号 + 斜杠），会提前结束块注释。所以这里只用文字描述。
 */
function globToRegExp(pattern) {
  let src = String(pattern).trim();
  if (!src) return /$^/; // 永不匹配

  const tail = "\u0001"; // 占位：双星号位于结尾
  const mid = "\u0002"; // 占位：双星号后面还有东西
  src = src
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    // ★ 只吃双星号本身，不能连它后面那条斜杠一起吃掉。
    //   吃掉的话 `.obsidian/` + 占位符 就变成 `.obsidian` + 占位符，
    //   中间那条分隔线丢了，`.obsidian/app.json` 就再也匹配不上。
    .replace(/\*\*$/, tail) // 结尾的双星号
    .replace(/\*\*\/?/g, mid) // 中间的双星号（可带一条杠）
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    // 结尾的双星号要匹配「这一项本身」和「它下面的一切」：
    //   前面的斜杠是可选的（`.obsidian/` 末尾那条 / 要能被吃掉），
    //   后面接任意内容。
    .replace(new RegExp("/?" + tail, "g"), "(?:/.*)?")
    .replace(new RegExp(mid, "g"), "(?:.*/)?");

  return new RegExp("^" + src + "$");
}

function compileExcludes(text) {
  const out = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    try {
      out.push(globToRegExp(line));
    } catch (e) {
      /* 写错的规则忽略，不要让一条笔误让整个同步崩掉 */
    }
  }
  return out;
}

function isExcluded(path, rules) {
  for (const re of rules) {
    if (re.test(path)) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * 文件筛选：哪些文件压根不该出现在面板上
 * ------------------------------------------------------------------ */

/** 取小写后缀（不含点）。没有后缀返回空串。 */
function extOf(path) {
  const base = String(path || "").split("/").pop() || "";
  const i = base.lastIndexOf(".");
  // 开头的点不算后缀（.gitignore 的「后缀」是空的）
  if (i <= 0) return "";
  return base.slice(i + 1).toLowerCase();
}

/** 单个文件大小上限（字节）。0 或负数 = 不限制。 */
function maxBytesOf(settings) {
  const mb = Number(settings.maxFileMB) || 0;
  return mb > 0 ? mb * 1024 * 1024 : 0;
}

/**
 * 这份配置允许同步哪些后缀。空设置 = 不限制（返回 null）。
 *
 * 用 Set 而不是正则：文件几千个，每个都跑一次正则不值当。
 */
function allowedExtSet(settings) {
  const raw = String(settings.textExtensions || "").trim();
  if (!raw) return null;
  const set = new Set();
  for (const line of raw.split(/\r?\n/)) {
    for (const piece of line.split(/[,，\s]+/)) {
      const e = piece.trim().replace(/^\./, "").toLowerCase();
      if (e) set.add(e);
    }
  }
  return set.size ? set : null;
}

/**
 * 一个文件该不该出现在面板上。
 *
 * 返回 null 表示「显示」；否则返回被挡掉的原因，用来统计。
 *
 * ★ 三个判据的先后有讲究：
 *   1) 路径排除（用户明确拉黑）  —— 最便宜，先判
 *   2) 后缀白名单              —— 也便宜，能挡掉绝大多数垃圾文件
 *   3) 大小上限                —— 要读 stat，放最后
 *   先便宜后贵，几千个文件快很多。
 */
function filterReason(path, size, settings, rules) {
  if (isExcluded(path, rules)) return "excluded";

  const exts = allowedExtSet(settings);
  if (exts) {
    const e = extOf(path);
    // 没后缀的文件（LICENSE、Makefile）按「不在名单里」处理：
    // 用户既然设了白名单，就是想要「只同步这几类」的确定性。
    if (!e || !exts.has(e)) return "ext";
  }

  const max = maxBytesOf(settings);
  if (max && Number(size) > max) return "big";

  return null;
}

/** 给人看的体积。 */
function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

/* ------------------------------------------------------------------ *
 * 与服务器通信
 * ------------------------------------------------------------------ */

class SyncClient {
  constructor(settings) {
    this.settings = settings;
  }

  headers(extra) {
    const h = Object.assign({}, extra || {});
    if (this.settings.token) h["Authorization"] = "Bearer " + this.settings.token;
    return h;
  }

  async request(method, path, opts) {
    opts = opts || {};
    const url = joinUrl(this.settings.serverUrl, path);
    const params = {
      method,
      headers: this.headers(opts.headers),
    };
    if (opts.body !== undefined) params.body = opts.body;

    let resp;
    try {
      resp = await httpRequest(url, params);
    } catch (e) {
      // 走到这里只有一种情况：真的没连上（断网 / 证书 / 服务挂了）。
      // 4xx / 5xx 不会进这个 catch —— httpRequest 带了 throw: false，
      // 它们从下面的 status 判断处理。
      throw new Error("连不上服务器：" + (e && e.message ? e.message : e));
    }

    // ★ 304 必须排在 !resp.ok 前面（2026-12-14 修）。
    //   304 是「没变化」，但它不在 200-299 里，resp.ok 是 false。
    //   原来这一句写在 !resp.ok 后面，等于永远走不到 —— 每次带 since 拉树
    //   都会被当成错误抛出，应得的那次「省流量的空响应」从来没生效过。
    if (resp.status === 304) return { notModified: true };

    if (resp.status === 401) throw new Error("token 无效或已过期，请在设置里重新登录");
    if (resp.status === 403) throw new Error("这个账号没有该仓库的权限");
    if (resp.status === 404) throw new Error("接口不存在（检查服务器地址，或服务端版本太旧）");
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`服务器返回 ${resp.status}${text ? "：" + text.slice(0, 200) : ""}`);
    }

    // 204 / 205 是「成功但没有消息体」，没有 JSON 可解析
    if (resp.status === 204 || resp.status === 205) return null;

    return await resp.json();
  }

  /** 用户名密码换 token。 */
  async login(username, password) {
    const body = new URLSearchParams();
    body.set("username", username);
    body.set("password", password);
    const url = joinUrl(this.settings.serverUrl, "/api/token");
    const resp = await httpRequest(url, { method: "POST", body });
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new Error(resp.status === 401 ? "用户名或密码错误" : `登录失败 ${resp.status} ${t.slice(0, 120)}`);
    }
    return await resp.json();
  }

  /** 能访问哪些仓库。 */
  whoami() {
    return this.request("GET", "/api/whoami");
  }

  /** 整棵树。since 给了就只拿变化的。 */
  tree(slug, since) {
    let path = "/api/tree/" + encodeURIComponent(slug);
    if (since) path += "?since=" + encodeURIComponent(since);
    return this.request("GET", path);
  }

  /**
   * 全部仓库的总览：文件数、体积、服务器最后改动（谁/何时/哪个文件）、我自己最后上传。
   *
   * ★ 为什么不拿 6 次 /api/tree 自己算（2026-12-14）：
   *   工作笔记一个仓库 7818 个文件，tree 返回 1 MB 上下、服务端要扫 685 MB 目录，
   *   六个仓库串起来十几秒；而总览是服务端一趟 scandir + 一条 SQL，实测 0.5 秒。
   *   面板一打开就要看见这张表，几秒的空白是致命的。
   */
  overview() {
    return this.request("GET", "/api/overview");
  }

  /**
   * 下载单个文件内容。
   *
   * ★ 走标准 WebDAV GET，不用网页的 /v/<slug>/raw/：那条路只认 session cookie，
   *   插件里拿不到。WebDAV 现在同时认 Basic 和 Bearer token（服务端改过），
   *   所以存 token 也能读写，不必在插件配置里放密码。
   *
   * ★ fetch 抛异常时必须改写成人能看懂的话（2026-12，用户报「Failed to fetch」）：
   *   `fetch` 本身抛错（网络断开、DNS、证书、被拦截）时，错误消息就是
   *   "Failed to fetch" —— 这是浏览器给的**原生英文**，没头没尾，
   *   用户看到 4 行一模一样的 "Failed to fetch"，既不知道是哪一端的问题，
   *   也不知道下一步该干什么。
   *   所以这里：
   *     ① 网络层失败 → 说清「连不上」并建议检查网络/服务器地址
   *     ② HTTP 404 → 说清「服务器上没有这个文件了，清单是旧的，重拉一次」
   *        （这不是空话：清单和实际内容之间会漂 —— 别人删了文件、
   *          你换了仓库、或者上一次拉取留了缓存，都会这样）
   */
  async download(slug, relPath) {
    const url =
      joinUrl(this.settings.serverUrl, "/dav/" + encodeURIComponent(slug) + "/") +
      relPath.split("/").map(encodeURIComponent).join("/");

    let resp;
    try {
      resp = await httpRequest(url, { headers: this.headers() });
    } catch (e) {
      // ★ 以前这里是两条完全不同的原因挤在一句 "Failed to fetch" 里
      //   （2026-12-12 实测过）：
      //     ① 真的连不上（断网 / 证书 / 服务挂了）
      //     ② 服务端没给 /dav/ 回 CORS 头，浏览器把响应整个丢掉
      //
      //   第 ② 种极具迷惑性：curl 测返回 200、内容完全正确，因为 CORS 是
      //   浏览器的规则，curl 不执行它。
      //
      //   ★ 换成 requestUrl 之后 ② 就不存在了 —— 它走主进程代理，不受
      //     CORS 约束。所以那句「可能是服务端没放行跨域」的提示可以删掉：
      //     留着只会让人去查一个已经不可能发生的原因。
      //     现在这个 catch 里剩下的，就真的只有「连不上」。
      throw new Error(
        `连不上服务器，下载不了「${relPath}」（${(e && e.message) || e}）。\n` +
          "检查一下网络，或者确认服务器地址填对了。"
      );
    }

    if (resp.status === 404) {
      throw new Error(
        `服务器上已经没有「${relPath}」了（404）。清单是旧的，点一次「拉取清单」刷新后再同步。`
      );
    }
    if (!resp.ok) throw new Error(`下载失败 ${resp.status}：${relPath}`);
    return await resp.arrayBuffer();
  }

  /** 上传一个文件（WebDAV PUT）。父目录得先存在，这里顺手补 MKCOL。 */
  async upload(slug, relPath, data) {
    const parts = relPath.split("/");
    const dirSegs = parts.slice(0, -1);
    if (dirSegs.length) {
      // 逐级 MKCOL。已存在时服务端回 405，忽略即可 ——
      // 不能因为「目录早就有了」把整次上传判成失败。
      for (let i = 1; i <= dirSegs.length; i++) {
        const dirPath = dirSegs.slice(0, i).join("/");
        const dirUrl =
          joinUrl(this.settings.serverUrl, "/dav/" + encodeURIComponent(slug) + "/") +
          dirPath.split("/").map(encodeURIComponent).join("/") +
          "/";
        await httpRequest(dirUrl, { method: "MKCOL", headers: this.headers() }).catch(() => {});
      }
    }
    const url =
      joinUrl(this.settings.serverUrl, "/dav/" + encodeURIComponent(slug) + "/") +
      relPath.split("/").map(encodeURIComponent).join("/");
    const resp = await httpRequest(url, {
      method: "PUT",
      headers: this.headers({ "Content-Type": "application/octet-stream" }),
      body: data,
    });
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new Error(`上传失败 ${resp.status}：${relPath}${t ? " " + t.slice(0, 120) : ""}`);
    }

    // ★ 把服务器给的 ETag 带回去（2026-12 加）。
    //   调用方要用它记账 —— 服务器不接受客户端指定 mtime，PUT 之后
    //   文件的 mtime 永远是「写入那一刻」，所以 mtime 没法作为
    //   「这个内容我确认过了」的凭据，ETag 可以（它在服务器上被改就会变）。
    //
    //   ★ 拿不到也不报错：不是所有 WebDAV 实现都在 PUT 响应里带 ETag。
    //     拿不到就返回 null，调用方会退回「本轮显示一致、下轮再比」的老路。
    //     为了一个响应头让整个上传失败是本末倒置。
    const etag =
      resp.headers.get("ETag") ||
      resp.headers.get("etag") ||
      null;
    return { resp, etag: etag ? etag.replace(/^W\//, "").replace(/^"|"$/g, "") : null };
  }

  /** 删除远端文件（WebDAV DELETE）。 */
  async remove(slug, relPath) {
    const url =
      joinUrl(this.settings.serverUrl, "/dav/" + encodeURIComponent(slug) + "/") +
      relPath.split("/").map(encodeURIComponent).join("/");
    const resp = await httpRequest(url, { method: "DELETE", headers: this.headers() });
    if (!resp.ok && resp.status !== 404) throw new Error(`删除失败 ${resp.status}：${relPath}`);
    return resp;
  }
}

/* ------------------------------------------------------------------ *
 * 差异计算
 * ------------------------------------------------------------------ */

/**
 * 算一段字节的 MD5（十六进制小写）。
 *
 * ★ 用 Web Crypto（`crypto.subtle.digest`）而不是 require("crypto")
 *   （2026-12-14）：Obsidian 插件跑在 Electron 渲染进程里，
 *   `require("crypto")` 能拿到 Node 的模块，但那是**未公开依赖** ——
 *   Obsidian 哪天换成纯浏览器环境就会直接崩。Web Crypto 是标准 API。
 *
 * ★ 平台安全检查：`crypto.subtle` 只在安全上下文（https / app://）里存在。
 *   Obsidian 桌面版是 app://，有；万一没有，就返回 null 让调用方退化处理
 *   （把这一条当成「没法核对」，保持原判定），而不是抛错。
 *
 * ★ 为什么是 MD5 而不是 SHA-256：
 *   这里只用来判断「两段字节是不是同一份」，不涉及任何安全需求，
 *   抗碰撞性不是目标。MD5 在浏览器里一样快，结果也够短（32 字符），
 *   存几千条进 data.json 不会明显变大。要防恶意构造才需要 SHA-256，
 *   而这个场景里对方就是用户自己的服务器。
 */
async function md5Hex(arrayBuffer) {
  try {
    const subtle =
      (typeof crypto !== "undefined" && crypto.subtle) ||
      (typeof window !== "undefined" && window.crypto && window.crypto.subtle) ||
      null;
    if (!subtle) return null;
    const buf = arrayBuffer instanceof ArrayBuffer ? arrayBuffer : new Uint8Array(arrayBuffer).buffer;
    const digest = await subtle.digest("MD5", buf);
    const bytes = new Uint8Array(digest);
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
    return out;
  } catch (e) {
    // 有些运行时不支持 MD5（FIPS 模式会禁掉），退化成「没法核对」。
    return null;
  }
}

/**
 * 比较本地与远端，产出一个扁平的条目表。
 *
 * 每个条目：
 *   path     相对路径（用 / 分隔）
 *   state    onlyLocal | onlyRemote | remoteNewer | localNewer | same
 *   dir      设为 true 表示这是目录聚合出来的占位
 *   local    本地 { size, mtime, file } 或 null
 *   remote   远端 { size, mtime, etag } 或 null
 *   action   upload | download | skip | delete
 *   deleteTarget  "local" | "remote" | null。只有非 null 时才允许选「✕ 删除」
 *
 * ★ 冲突的判定标准（用户明确要求「严格」）：
 *   两边都有、etag 不同、并且**两边的时间都新于上次同步时间** → conflict。
 *   这时绝不自动选边，必须由用户在面板上手点。
 *
 * ★ 删除为什么只给「只在一边有」的行：
 *   删除是不可逆的，所以先问清楚「删哪里」，再决定给不给这个按钮。
 *     onlyLocal  → 本地有、远端没有。删 = 删本地，等于「我不传了」。
 *     onlyRemote → 远端有、本地没有。删 = 删远端，等于「我不下载了」。
 *     两边都有（same / newer / conflict）→ **不给删**。
 *       这种行删哪一边都会让「留着的那一边」下次同步时复活它，
 *       「删除」在这里根本不是终态，给了只会让人误以为删干净了。
 *       要删这种文件，就去一边删掉、再同步（删掉的那边会成为 onlyXxx 行，
 *       那时才能选 ✕）。少一个按钮，换「删除」这两个字不含歧义。
 */
function computeDiff(localFiles, remoteFiles, lastSyncAt, syncedEtag) {
  // ★ 配对用 key，显示和执行用真实路径（2026-12 重写）。
  //
  //   背景：本地路径和服务器路径**天然不一样**，而且用户明确要求两边都别改：
  //     本地   no1/utm/MCSP1163 软件测试/Meeting 1/a.md
  //     服务器 team 仓库里的 Meeting 1/a.md
  //
  //   要让它们配成一对，可以有三种做法：
  //     ① 改本地路径 —— 用户否了（「本地的不要去变」）
  //     ② 改服务器路径 —— 用户否了（「服务器上面也不要去变」）
  //     ③ 保留两条真实路径，另用一个 key 配对 ← 就是这里
  //
  //   localFiles 的每一项带 path(=服务器视角的 key) 和 localPath(=本地真实路径)；
  //   remoteFiles 的每一项 path 就是服务器上的真实路径，也就是天然同构的 key。
  //   ★ 注意：这里 localFiles[i].path 已经是「配对用的 key」，
  //     由调用方用 toRemotePath() 算好；真实本地路径放在 localPath 里。
  //     这样 computeDiff 只关心「两边怎么配对」，完全不碰路径改写。
  const localMap = new Map();
  for (const f of localFiles) localMap.set(f.path, f);
  const remoteMap = new Map();
  for (const f of remoteFiles) remoteMap.set(f.path, f);

  const allKeys = new Set([...localMap.keys(), ...remoteMap.keys()]);
  const items = [];

  // ★ 统一用一个工厂造条目，保证每条的字段永远一致：
  //   原来四处 items.push 手写字段，加 path/localPath/remotePath 这种
  //   「每条都必须有」的东西时很容易漏掉一处 —— 漏的那一类会在
  //   同步时取到 undefined 路径，报出来还是个看不懂的错。
  const push = (key, state, local, remote, action, deleteTarget) => {
    items.push({
      key,
      // path 保留成「配对键」，界面上显示目录树、搜索、排序都用它（稳定、两边同构）
      path: key,
      // 两条真实路径。执行时各取所需，谁都不用迁就谁。
      localPath: local ? local.localPath || local.path : null,
      remotePath: remote ? remote.path : null,
      state,
      local,
      remote,
      action,
      deleteTarget,
    });
  };

  for (const key of Array.from(allKeys).sort()) {
    const local = localMap.get(key) || null;
    const remote = remoteMap.get(key) || null;

    if (local && !remote) {
      push(key, "onlyLocal", local, null, "upload", "local");
      continue;
    }
    if (!local && remote) {
      push(key, "onlyRemote", null, remote, "download", "remote");
      continue;
    }

    // 两边都有：先看 size 是否一样。size 不同必然不同，省一次比较。
    const sameSize = Number(local.size) === Number(remote.size);
    const sameTime = Math.abs(Number(local.mtime) - Number(remote.mtime)) <= 2; // 容忍 2 秒时区/精度差

    if (sameSize && sameTime) {
      push(key, "same", local, remote, "skip", null);
      continue;
    }

    // ★ size 一样、时间不一样，但「这个内容我已经传过/收过了」 → 判一致（2026-12 修）。
    //
    //   这是「传上去了却一直显示待传／待收」的根因，也是最容易踩的坑：
    //   服务器**不接受客户端指定 mtime**。PUT 之后那个文件的 mtime 一定是
    //   「写入那一刻」，跟本地那份永远对不上（实测差几个月都正常）。
    //   而判定「一致」原来只看 size + mtime，于是每传完一个文件，
    //   下一次拉清单又看到「size 相同、时间不同」→ 立刻又变成待传/待收，
    //   传一百遍也传不完，用户根本分不清到底传了没有。
    //
    //   ★ 为什么不能简单粗暴地「size 相同就算一致」：
    //     改几个字而不改变字节数的文件确实存在（同长度替换、改数字），
    //     那会被判成没变 → 漏同步。这比反复提示更糟，因为它是**静默的**。
    //
    //   ★ 所以改记账：syncedEtag 里存「这条内容我确认过的服务器 etag」。
    //     第 4 个参数就是它（形如 { "nav/a.md": "d4f9-18e6d0e..." }）。
    //     服务器的 etag 由 size + mtime 组成，文件在服务器上被任何人改过，
    //     etag 必然变 —— 拿它比对，比拿 mtime 比对可靠得多：
    //       etag 没变 ⇒ 服务器上那份还是我确认过的那份 ⇒ 内容一致
    //       etag 变了 ⇒ 服务器上被改过 ⇒ 老老实实走下面的冲突/更新判断
    //     size 不同时**绝不**走这条：字节数都不一样了，一定不是同一份内容。
    //
    //   ★ 条件里带 `localQuiet`（本地在上次同步后没动过）：
    //     本地要是刚被改过，哪怕 etag 对得上也不能判一致 ——
    //     那正是「本地新改动要上传」的情况，必须让它冒出来。
    if (sameSize && syncedEtag && lastSyncAt) {
      const known = syncedEtag[key];
      const localQuiet = Number(local.mtime) <= lastSyncAt;
      if (known && localQuiet && known === remote.etag) {
        push(key, "same", local, remote, "skip", null);
        continue;
      }
    }

    // 两边都改过：都晚于上次同步，且互相不同 → 冲突
    const localChanged = !lastSyncAt || Number(local.mtime) > lastSyncAt;
    const remoteChanged = !lastSyncAt || Number(remote.mtime) > lastSyncAt;
    if (lastSyncAt && localChanged && remoteChanged) {
      push(key, "conflict", local, remote, "skip", null);
      continue;
    }

    // 只有一边新 → 单向覆盖，但仍标成黄，用户可以点掉。
    // 这两种两边都有文件，deleteTarget 一律 null（见上面「删除为什么只给只在一边有的行」）。
    if (Number(remote.mtime) > Number(local.mtime)) {
      push(key, "remoteNewer", local, remote, "download", null);
    } else if (Number(local.mtime) > Number(remote.mtime)) {
      push(key, "localNewer", local, remote, "upload", null);
    } else {
      // 时间一样但 size 不同：内容差，按远端为准更安全（服务端是共享真相）
      push(key, "remoteNewer", local, remote, "download", null);
    }
  }

  return items;
}

/** 按目录把扁平条目折成树，供面板渲染。 */
function buildTree(items) {
  const root = { name: "", path: "", dirs: new Map(), items: [], counts: null };
  for (const it of items) {
    const parts = it.path.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const name = parts[i];
      if (!node.dirs.has(name)) {
        node.dirs.set(name, {
          name,
          path: node.path ? node.path + "/" + name : name,
          dirs: new Map(),
          items: [],
          counts: null,
        });
      }
      node = node.dirs.get(name);
    }
    node.items.push(it);
  }
  // 自底向上统计每个目录内各状态的数量
  function tally(node) {
    const c = { upload: 0, download: 0, del: 0, conflict: 0, same: 0, total: 0 };
    for (const it of node.items) {
      c.total++;
      if (it.state === "conflict") c.conflict++;
      else if (it.action === "upload") c.upload++;
      else if (it.action === "download") c.download++;
      else if (it.action === "delete") c.del++;
      else c.same++;
    }
    for (const child of node.dirs.values()) {
      const cc = tally(child);
      c.total += cc.total;
      c.upload += cc.upload;
      c.download += cc.download;
      c.del += cc.del;
      c.conflict += cc.conflict;
      c.same += cc.same;
    }
    node.counts = c;
    return c;
  }
  tally(root);
  return root;
}

/* ------------------------------------------------------------------ *
 * 面板（一个可以挂到任意容器的渲染器）
 * ------------------------------------------------------------------ */

/**
 * 同步面板。
 *
 * ★ 为什么不再是 ItemView：
 *   原来它挂在右侧边栏（`getRightLeaf`），用户得在编辑器旁边那一窄条里
 *   上千行往下翻、左右拉着看，很难受。现在改成一个**弹窗**——
 *   点一下盖在编辑器上，关掉就消失，不占侧栏位置、也不用拖着分栏。
 *
 *   为了两种位置都能用，这个类只剩「往一个容器里画」这一件事，
 *   容器是谁给的不管（Modal 的 contentEl、还是别的什么）。
 *   视图生命周期（开、关、重绘）交给调用方。
 */
class SyncPanel {
  constructor(plugin, containerEl) {
    this.plugin = plugin;
    this.containerEl = containerEl;
    this.items = [];
    this.tree = null;
    this.expanded = new Set();
    this.filter = "";
    this.busy = false;
    this.statusText = "";
    this.progress = null; // { done, total, current }
    // 被筛选规则挡掉的文件数，底部据此说一句（见 renderSkippedHint）
    this.skipped = null;
    // 本地参与比对的条数，顶部「这台电脑」那一侧要显示
    this.localCount = 0;
    // 两边的顶层目录集合，用来提示「这仓库里有你本地没有的目录」
    this.localTopDirs = new Set();
    this.topDirsOfRemote = null;
    this.onRequestClose = null;
    // 仓库表是否展开（2026-12-14 深夜）。
    // ★ 默认收起。用户的原话是「主体是什么呢？其他东西是不是都是功能键？」——
    //   仓库表对「这次要传哪些文件」这个主体任务来说是个配角，
    //   它该在需要判断「这个仓库该不该同步」的时候才展开，
    //   而不是每次打开面板都先占掉四分之一屏。
    this.vaultTableOpen = false;

    // ── 門箱状态（2026-12-14 深夜第二轮）
    //
    // ★ 用户的原话：
    //   「那些按钮什么也不见了」「要在那个上面选择服务器仓库，有一些文字说明」
    //   「中间拉取就是等待一下就好了，然后自动拉取」
    //
    //   上一轮把所有控件收进「⋯」，收得太彻了：用户打开面板
    //   看不到任何一个可点的东西，不知道下一步该干什么。
    //   现在分三档：
    //     ● 主动作（拉取清单 / 开始同步）—— 永远露在外面，带文字
    //     ● 次动作（全选 / 搜索 / 换目录 / 关闭）—— 一行小按钮，露在外面
    //     ● 危险动作（批量方向）—— 仍在「⋯」里，它们会一次改几千行
    this.busyText = "";
    // 正在用哪个阶段的文案。拉取中要在中间显示等待，而不是一片空白。
    this.pulling = false;

    // 窗口关掉后置 true，render() 据此不再往死掉的 DOM 上画。
    // 同步循环本身照常跑完 —— 关窗口只停界面，不停任务。
    this.destroyed = false;
  }

  /**
   * 整页重绘。
   *
   * ★ 为什么要先记住滚动位置（2026-12 修）：
   *   这个方法的第一行是清空整个容器。清空的连带后果是滚动容器
   *   自己也被销毁重建 —— 滚动位置是挂在 DOM 元素上的，元素没了
   *   位置就归零。所以用户点了第 800 行的一个复选框，界面立刻
   *   跳回第一行，等于每勾一个都要重新往下滚一次。
   *
   *   现在画之前记下位置，画完立刻摆回去。因为恢复发生在同一帧内
   *   （中间没有 await，也没有让浏览器绘制），屏幕上看不到闪动。
   */
  render() {
    // ★ 面板已经随窗口销毁了，就什么都别画（2026-12 加）。
    //   为什么必须有这一行：同步循环每一轮都会调 render() 报告进度。
    //   用户中途关掉弹窗时，containerEl 已经被清空、从文档上摘掉了，
    //   继续往里写要么抛异常、要么画到一个看不见的地方。
    //   更糟的是异常抛在 try 之外，会把整个 for 循环打断 ——
    //   剩下几百个文件一个都不会同步，而用户以为自己只是「关了个窗口」。
    //   有这行以后，关窗口不影响后台继续跑完，只是不再更新界面。
    if (this.destroyed) return;

    const root = this.containerEl;
    const scroll = this.captureScroll(root);
    const focus = this.captureFocus(root);
    root.empty();
    root.addClass("mds-root");

    this.renderHeader(root);

    // ── 第一档：还没选仓库（或还没登录）—— 直接把选择器摆在面前
    //
    // ★ 为什么不再是一句「还没有清单」：
    //   那句话告诉用户「你还没拉」，但没告诉他「你得先选一个仓库」。
    //   他看到的是一片空白 + 一个不知道能点不能点的顶栏。
    //   现在直接给他一列可点的仓库，每个都带一句说明。
    if (!this.plugin.settings.token) {
      this.renderNeedLogin(root);
      return;
    }
    if (!this.plugin.settings.vaultSlug) {
      this.renderVaultPicker(root);
      return;
    }

    // ── 第二档：正在拉取—— 中间给亚等待，别让人对着空白猜
    if (this.pulling && !this.tree) {
      this.renderPulling(root);
      return;
    }

    if (!this.tree) {
      const empty = root.createDiv({ cls: "mds-empty" });
      empty.createDiv({ cls: "mds-empty-t", text: "还没有对比过" });
      empty.createDiv({
        cls: "mds-empty-s",
        text: "点下面的「拉取清单」，跟服务器比一次。",
      });
      this.renderFooter(root);
      return;
    }

    // ★ 顺序变了（2026-12-14 深夜）。
    //   原来：header → toolbar（全选+搜索+4个按钮）→ summary → tree → footer
    //   工具栏整个进菜单之后，这里只剩「统计 → 列表 → 底栏」三步，
    //   列表因此拿到剩余的全部高度 —— 这才是主体该有的待遇。
    //
    //   ★ 统计行保留在原工具栏的位置，是因为它回答的是
    //   「这一屏有多少东西要动」，是打开面板后第一个要看懂的数。
    //   但它只有一行，不再是那个塞了十个元素的横条。
    this.renderSummary(root);
    this.renderActionBar(root);
    this.renderTree(root);
    this.renderFooter(root);
    this.restoreScroll(root, scroll);
    this.restoreFocus(root, focus);
  }

  /**
   * 记下「哪个输入框有焦点、光标在第几个字」。
   *
   * ★ 搜索框每敲一个字都会触发 input 事件 → render() → 整个界面重建。
   *   重建后输入框是个新元素，没有焦点、光标在 0 —— 用户打「部署」两个字，
   *   第二个字会插到第一个字前面去，而且得重新点一下才能继续打。
   *   记下来在画完之后原样摆回去，输入体验才和普通输入框一样。
   */
  captureFocus(root) {
    const el = document.activeElement;
    if (!el || !root.contains(el)) return null;
    const cls = Array.from(el.classList).filter((c) => c.startsWith("mds-")).join(".");
    if (!cls) return null;
    let selStart = null, selEnd = null;
    try {
      selStart = el.selectionStart;
      selEnd = el.selectionEnd;
    } catch (_) {
      // 有些元素（比如数字输入框的某些浏览器实现）取 selection 会抛，忽略
    }
    return { cls, selStart, selEnd };
  }

  restoreFocus(root, f) {
    if (!f) return;
    const el = root.querySelector("." + f.cls);
    if (!el || typeof el.focus !== "function") return;
    el.focus({ preventScroll: true }); // 带 preventScroll，别为了抢焦点又把树滚走
    if (f.selStart != null) {
      try {
        el.setSelectionRange(f.selStart, f.selEnd);
      } catch (_) {}
    }
  }

  /**
   * 记下滚动位置。除了文件树本体，输入框的输入位置、光标也一并记着 ——
   * 否则在筛选框里打字时每敲一个字光标就跑到开头。
   *
   * 选择器写宽一点，将来加了别的可滚动区域也能自动兜住。
   */
  captureScroll(root) {
    const pos = {};
    const sel = ".mds-tree, .mds-body, .mds-scroll";
    root.querySelectorAll(sel).forEach((el) => {
      // 用 class 列表拼一个稳定的键；同一个容器每次 render 都会有这个键
      const key = Array.from(el.classList).filter((c) => c.startsWith("mds-")).join(".");
      if (key) pos[key] = { top: el.scrollTop, left: el.scrollLeft };
    });
    return pos;
  }

  restoreScroll(root, pos) {
    if (!pos) return;
    for (const [key, p] of Object.entries(pos)) {
      if (!p.top && !p.left) continue;
      // 键里可能不止一个类，逐个试，命中第一组就用
      const el = root.querySelector("." + key.split(".").join("."));
      if (el) {
        el.scrollTop = p.top;
        el.scrollLeft = p.left;
      }
    }
  }

  /**
   * 仓库表格：一屏看全部仓库的状态，点一行就切过去。
   *
   * ★ 为什么换掉原来的 <select>（2026-12-14）：
   *   用户原话：
   *     「就是哪个仓库，然后选仓库，然后提示最后修改时间和上传时间。
   *       然后是否一致，或者被谁修改了，然后是否同步，然后选择以后同步，
   *       这样子就可以，这样子就清楚明了，
   *       想同步或者想下载覆盖什么的弄清楚。」
   *
   *   原下拉框只回答「我现在在哪个仓库」，回答不了「**这个仓库该不该同步**」。
   *   后者才是他每次打开面板要判断的事。要判断就得看到：
   *     多少文件 / 服务器最后什么时候被改 / 是谁改的 / 我自己什么时候传过
   *   这四样放不进一个 <option> 里，只能摊成表格。
   *
   * ★ 数据来源是 /api/overview（我在服务端新加的），不是逐个拉 /api/tree：
   *   6 个仓库全拉 tree 是几 MB、几十秒；总览是 0.5 秒。
   *   拿不到就退回只显示名字 —— 表格不能因为接口挂了就变空白。
   */
  renderVaultTable(head) {
    const wrap = head.createDiv({ cls: "mds-vtable-wrap" });
    const stats = this.plugin.overview || null;

    if (!stats || !stats.length) {
      // 接口还没回来 / 挂了：给一行占位，别让用户对着空白猜
      const ph = wrap.createDiv({ cls: "mds-vtable-empty" });
      ph.setText(this.plugin.overviewLoading ? "正在读取各仓库状态…" : "仓库状态还没加载（点右上角「刷新」重试）");
      return;
    }

    const t = wrap.createDiv({ cls: "mds-vtable" });

    const cur = this.plugin.settings.vaultSlug;
    const now = Math.floor(Date.now() / 1000);
    const me = this.plugin.overviewUser;

    /*
     * 时长 → 人话。抽出来是因为两处要用：
     *   ① 主行的「34 分钟前」—— 传的是 now - ts
     *   ② 副行的「比你的新 23 天」—— 传的是两个时间戳的差
     * 之前只有 ①，「相差多少」那处想复用就借 fmtAgo(now - gap)，
     * 而 gap 是「秒数差」不是「时间戳」，算出来是 1970 年附近，直接是错的。
     */
    const fmtDur = (sec) => {
      const d = Math.max(0, Math.floor(sec || 0));
      if (d < 60) return "刚刚";
      if (d < 3600) return `${Math.floor(d / 60)} 分钟`;
      if (d < 86400) return `${Math.floor(d / 3600)} 小时`;
      if (d < 86400 * 30) return `${Math.floor(d / 86400)} 天`;
      return `${Math.floor(d / 86400 / 30)} 个月`;
    };
    const fmtAgo = (ts) => {
      if (!ts) return "从没用过";
      const d = now - ts;
      if (d < 60) return "刚刚";
      return fmtDur(d) + "前";
    };
    const fmtAbs = (ts) => {
      if (!ts) return "";
      const dt = new Date(ts * 1000);
      const p = (n) => String(n).padStart(2, "0");
      return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())} ${p(dt.getHours())}:${p(dt.getMinutes())}`;
    };

    /*
     * ★ 重做（2026-12-14 晚）。上一版被用户一句「为什么这么丑啊」否掉。
     *
     *   上一版是五列：仓库 / 文件 / 服务器最后改动 / 我最后上传 / 状态。
     *   丑的根子不是配色，是**信息结构错了**：
     *
     *   ① 两列在说同一件事。工作笔记那行，「服务器最后改动」=「我 34 分钟前」，
     *      「我最后上传」=「34 分钟前」—— 同一个时间印了两遍。用户看到的是
     *      「这表是不是没对齐」，其实是我把一列硬拆成了两列。
     *      真正需要并列的时候只有一种：**别人比你新**。那种情况才补一行
     *      「你 23 天前」做对比。所以合成一列，按需给副行。
     *
     *   ② 状态徽标左对齐、宽度随文字变，右边缘参差。一列里五个不同宽度的
     *      色块贴左边排下来，看起来像没做完。改成右对齐 + 固定最小宽度。
     *
     *   ③ 「7818 · 684.9 MB」用中点连写。数字和单位糊成一句，扫不出量级。
     *      拆成「7818」大字 +「685 MB」小字，上下两行。
     *
     *   ④ 表头和内容一样重。11px + text-faint 在暗色主题下几乎隐形，
     *      但那行灰底又很显眼 —— 又轻又吵。改成不放在表里，作为整块的小标题。
     *
     *   ⑤ 行高 6px 内边距，五行挤在一起像日志。给到 9px，行与行能分开。
     *
     *   现在的结构是四列：仓库 / 规模 / 最近动静 / 结论。
     *   列少了，但每一列都各说一件事，不再重复。
     */

    // 小标题不放进表格 —— 表头单独一行会更干净（见 ④）
    const cap = wrap.createDiv({ cls: "mds-vtable-cap" });
    cap.createSpan({ cls: "mds-vtable-cap-t", text: "仓库" });

    // 当前仓库排第一，省得用户在一堆行里找那个「当前」。
    // 用新数组，不改 plugin.overview 本身 —— 那是共享数据，别的渲染也在读。
    const rows = stats.slice();
    const at = rows.findIndex((v) => v.slug === cur);
    if (at > 0) rows.unshift(rows.splice(at, 1)[0]);

    for (const v of rows) {
      const lc = v.last_change;
      const isCur = v.slug === cur;
      const mineNewest = !lc || lc.user === me;

      // ── 结论：调统一的 vaultStatusOf，不在这里再写一遍判据。
      //   （两处判据不一致过一次：顶栏说「未同步过」表格说「别人在写」。）
      const st = this.vaultStatusOf(v);
      const label = st.label, cls = st.cls, hint = st.hint;

      const row = t.createDiv({ cls: "mds-vt-row" + (isCur ? " mds-vt-cur" : "") });
      row.setAttr("role", "button");
      row.setAttr("tabindex", "0");
      row.setAttr("title", hint);

      // ① 仓库名
      const c1 = row.createDiv({ cls: "mds-vt-c mds-vt-name" });
      c1.createSpan({ cls: "mds-vt-nm", text: v.name || v.slug });
      if (isCur) c1.createSpan({ cls: "mds-vt-here", text: "当前" });
      if (v.can_write === false) c1.createSpan({ cls: "mds-vt-ro", text: "只读" });

      // ② 规模：数字在上、体积在下（见 ③）
      const c2 = row.createDiv({ cls: "mds-vt-c mds-vt-num" });
      c2.createSpan({ cls: "mds-vt-count", text: String(v.files || 0) });
      c2.createSpan({ cls: "mds-vt-unit", text: v.bytes ? fmtSize(v.bytes) : "—" });

      // ③ 最近动静：谁 + 多久前；只在「别人比你新」时补一行你上次传的时间（见 ①）
      const c3 = row.createDiv({ cls: "mds-vt-c mds-vt-when" });
      if (lc) {
        const who = mineNewest ? "我" : lc.user;
        c3.createSpan({
          cls: "mds-vt-who" + (mineNewest ? " me" : " other"),
          text: who,
        });
        c3.createSpan({ cls: "mds-vt-ago", text: " " + fmtAgo(lc.at) });
        // 对比行只在真的需要对比时出现。
        // ★ 讲「差多少」而不是「你上次是什么时候」（2026-12-14）：
        //   原来写「你上次传是 23 天前」，可是主行已经说了「lixixi 16 小时前」，
        //   用户还得自己做减法才知道差多少。直接把差算出来摆着。
        if (cls === "warn" && v.own_change) {
          const sub = c3.createDiv({ cls: "mds-vt-sub" });
          sub.setText(`比你的新 ${fmtDur(lc.at - v.own_change)}`);
        } else {
          row.setAttr("title", `${fmtAbs(lc.at)}\n${lc.path || ""}\n${hint}`);
        }
      } else {
        c3.createSpan({ cls: "mds-vt-dim", text: "无改动记录" });
      }

      // ④ 结论：右对齐（见 ②）
      const c4 = row.createDiv({ cls: "mds-vt-c mds-vt-stcell" });
      c4.createSpan({ cls: "mds-vt-st mds-vt-st-" + cls, text: label });

      // 点行 = 切到这个仓库
      const pick = async () => {
        if (v.slug === cur) return;
        this.plugin.settings.vaultSlug = v.slug;
        await this.plugin.saveSettings();
        this.tree = null;
        this.items = [];
        this.skipped = null;
        this.statusText = "";
        this.expanded.clear();
        this.justSwitched = { from: cur, to: v.slug };
        if (this.plugin.settings.token) {
          this.plugin.pullAndDiff(this).catch(() => {});
        } else {
          this.render();
        }
      };
      row.addEventListener("click", pick);
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          pick();
        }
      });
    }
  }

  /**
   * 顶部：一条细栏（仓库名 + 状态），下面是可展开的仓库表。
   *
   * ★ 重排（2026-12-14 深夜，用户第五次说不好用）。
   *
   *   用户原话：
   *     「不够实用啊，你到底在干什么呀？主体是什么呢？
   *       其他东西是不是都是功能键？」
   *
   *   这句话把问题说穿了。**这个面板的主体是文件列表** ——
   *   用户打开它，唯一想做的事是「看清楚哪些要传、哪些要收，然后按一下」。
   *   可是之前文件列表只占不到一半高度，还被上面七块东西挤得只剩七行。
   *
   *   现在：
   *     · 仓库表**默认收起**，收起来就是一行：「▸ 工作笔记 (别人比你新) 7818 个文件」
   *     · 「本地目录」「拉取清单」「关闭」「批量操作」「搜索」全收进「⋯」菜单
   *     · 「这台电脑 ⟷ 服务器」目标线只在展开仓库表时出现
   *
   *   结果：从面板顶端到文件列表，只剩一行。
   */
  renderHeader(root) {
    const head = root.createDiv({ cls: "mds-head" });

    // ★ 不再写「MD 同步」标题（弹窗外壳已经有一行，写两遍是第一眼「没做完」的主因）。
    this.renderTopBar(head);

    // 展开状态下才画完整的仓库表 + 目标线
    if (this.vaultTableOpen) {
      this.renderVaultTable(head);
      this.renderTargetLine(head);
    }
  }

  /**
   * 一条细栏：仓库名 + 状态 + 文件数，右边一个「⋯」菜单。
   *
   * 点左边整块 = 展开/收起仓库表；点「⋯」= 批量选择、搜索、拉取清单、换目录、关闭。
   * 这两件事分得很开：一个管「我在哪」，一个管「做什么」。
   */
  renderTopBar(head) {
    const bar = head.createDiv({ cls: "mds-topbar" });

    const cur = (this.plugin.overview || []).find(
      (v) => v.slug === this.plugin.settings.vaultSlug
    );

    const picker = bar.createDiv({ cls: "mds-topbar-vault" });
    picker.setAttr("role", "button");
    picker.setAttr("tabindex", "0");
    picker.setAttr(
      "title",
      this.vaultTableOpen ? "收起仓库列表" : "展开仓库列表（看各仓库状态 / 换仓库）"
    );

    // 折叠箭头用 SVG（和树里那个三角同一套画法，尺寸和基线确定）
    const chev = picker.createSpan({ cls: "mds-topbar-chev" });
    // ★ 用 DOM 构造，不用 innerHTML（审查会把 innerHTML 当注入点报）
    chev.appendChild(makeChevron(this.vaultTableOpen));

    picker.createSpan({
      cls: "mds-topbar-name",
      text: cur ? cur.name : this.plugin.settings.vaultSlug || "未选仓库",
    });

    // 状态徽标 + 规模：只在收起时显示。
    // 展开时表里已经有了，顶栏再写一遍就是同一个信息出现两次。
    if (cur && !this.vaultTableOpen) {
      const st = this.vaultStatusOf(cur);
      picker.createSpan({ cls: "mds-vt-st mds-vt-st-" + st.cls, text: st.label });
      if (cur.files) {
        picker.createSpan({ cls: "mds-topbar-meta", text: `${cur.files} 个文件` });
      }
    }

    const toggle = () => {
      this.vaultTableOpen = !this.vaultTableOpen;
      this.render();
    };
    picker.addEventListener("click", toggle);
    picker.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    });

    const more = bar.createEl("button", { cls: "mds-btn mds-btn-icon", text: "⋯" });
    more.setAttr("title", "更多：批量选择、搜索、拉取清单、换本地目录、关闭");
    more.addEventListener("click", (e) => {
      e.stopPropagation();
      new PanelMenu(this).open(e.clientX, e.clientY);
    });
  }

  /* ══════════════════════════════════════════════════════════════
   * 三个过渡界面：还没登录 / 还没选仓库 / 正在拉取
   *
   * ★ 为什么要三个而不是一个「空状态」（2026-12-14 深夜）：
   *   这三种情况对用户来说完全不同，他要做的事也完全不同：
   *     没登录  —— 要去设置里填 token，面板上做不了任何事
   *     没选仓库 —— 要从列表里选一个，面板上就能做
   *     拉取中  —— 什么都不用做，等就行
   *   把它们合成一个「还没有清单」，等于把三件不同的事叫同一个名字。
   * ══════════════════════════════════════════════════════════════ */

  /** 还没登录（没 token）。面板上什么都做不了，只能去设置。 */
  renderNeedLogin(root) {
    const box = root.createDiv({ cls: "mds-stage" });
    box.createDiv({ cls: "mds-stage-t", text: "先登录一下" });
    box.createDiv({
      cls: "mds-stage-s",
      text: "这个插件要一个访问令牌才能读你的仓库。去设置里填上就行。",
    });
    const btn = box.createEl("button", { cls: "mds-btn mds-btn-primary", text: "打开插件设置" });
    btn.addEventListener("click", () => {
      // 让 Obsidian 自己打开「第三方插件 → MD 同步」那一页
      this.plugin.app.setting.openTabById(this.plugin.manifest.id);
    });
  }

  /**
   * 还没选仓库：把服务器上的仓库列出来让他选。
   *
   * ★ 为什么每一行都要带一句说明：
   *   只给仓库名的话，用户选的依据是「名字看起来像不像」。
   *   保存之后才发现选错了，得再拉一遍 —— 7818 个文件要扫几十秒。
   *   把「几个文件 / 谁最近动过 / 你与它的关系」摆在选择的那一眼，
   *   选错的概率就不一样了。
   */
  renderVaultPicker(root) {
    const box = root.createDiv({ cls: "mds-stage mds-stage-pick" });

    box.createDiv({ cls: "mds-stage-t", text: "选一个仓库" });
    box.createDiv({
      cls: "mds-stage-s",
      text: "仓库都在服务器上。选中一个之后，会自动拉清单跟你电脑里的文件对一次。",
    });

    const list = this.plugin.overview;
    if (this.plugin.overviewLoading && !list) {
      const w = box.createDiv({ cls: "mds-stage-wait", text: "正在读你的仓库列表…" });
      w.setAttr("role", "status");
      return;
    }
    if (!list || !list.length) {
      const w = box.createDiv({ cls: "mds-stage-wait" });
      w.createDiv({ text: "没读到仓库列表。" });
      const again = w.createEl("button", { cls: "mds-btn mds-btn-text", text: "重试" });
      again.addEventListener("click", () => this.plugin.loadOverview().catch(() => {}));
      return;
    }

    const wrap = box.createDiv({ cls: "mds-pick-list" });
    for (const v of list) {
      const st = this.vaultStatusOf(v);
      const row = wrap.createDiv({ cls: "mds-pick-row" });
      row.setAttr("role", "button");
      row.setAttr("tabindex", "0");
      row.setAttr("title", st.hint);

      const main = row.createDiv({ cls: "mds-pick-main" });
      const l1 = main.createDiv({ cls: "mds-pick-l1" });
      l1.createSpan({ cls: "mds-pick-name", text: v.name || v.slug });
      l1.createSpan({ cls: "mds-vt-st mds-vt-st-" + st.cls, text: st.label });
      if (v.can_write === false) l1.createSpan({ cls: "mds-vt-ro", text: "只读" });

      // 第二行就是那句「文字说明」——它回答的是
      // 「选了它会发生什么」，不是「它本身是什么」。
      main.createDiv({ cls: "mds-pick-why", text: this.vaultPickWhy(v, st) });

      const go = row.createSpan({ cls: "mds-pick-go", text: "选这个" });
      go.setAttr("aria-hidden", "true");

      const pick = () => this.chooseVault(v.slug);
      row.addEventListener("click", pick);
      row.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          pick();
        }
      });
    }

    const refresh = box.createEl("button", { cls: "mds-btn mds-btn-text", text: "重新读一遍仓库列表" });
    refresh.addEventListener("click", () => this.plugin.loadOverview().catch(() => {}));
  }

  /**
   * 一个仓库选下去会怎么样。用一句完整的人话说完。
   *
   * ★ 不拼短语（如「7818 个 · 718MB · 别人比你新」）：
   *   中间那个点一上就把三件不同的事连成一句，读的时候得自己断句。
   *   三件事各自一句、读完就知道该不该选它。
   */
  vaultPickWhy(v, st) {
    if (!v.files) return "服务器上还没有文件。选它就等于开一个新的。";
    const size = v.bytes ? fmtSize(v.bytes) : "";
    const head = `服务器上有 ${v.files} 个文件${size ? "，" + size : ""}。`;
    const lc = v.last_change;
    if (!v.own_change) {
      return head + (lc ? `${lc.user} 最近动过，你还没往这里传过东西。` : "你还没往这里传过东西。");
    }
    if (st.cls === "warn") {
      return head + `你上次传是更早的时候，别人后来又改了。同步会先收下他们的改动。`;
    }
    return head + "你自己最近传过，服务器上没有比你更新的东西。";
  }

  /** 选定一个仓库，存起来，然后立刻自动拉一次。 */
  async chooseVault(slug) {
    const plugin = this.plugin;
    if (plugin.settings.vaultSlug === slug) {
      // 选的就是当前这个：不用存，但仍要拉一次（他可能只是想刷新）
      plugin.pullAndDiff(this).catch(() => {});
      return;
    }
    plugin.settings.vaultSlug = slug;
    await plugin.saveSettings();

    // 换仓库 = 换了一整套要比对的文件，旧清单和勾选全部作废。
    this.tree = null;
    this.items = [];
    this.skipped = null;
    this.expanded.clear();
    this.statusText = "";
    this.render();

    // 自动拉。不再需要用户另外点一下。
    plugin.pullAndDiff(this).catch(() => {});
  }

  /** 正在拉取：中间给一个安静的等待。 */
  renderPulling(root) {
    const box = root.createDiv({ cls: "mds-stage mds-stage-wait-c" });
    // 三个涩定的小圆点，不用 spinner 图标（商业界面，不用 emoji）
    const dots = box.createDiv({ cls: "mds-stage-dots" });
    for (let i = 0; i < 3; i++) dots.createSpan({ cls: "mds-stage-dot" });
    box.createDiv({ cls: "mds-stage-t", text: this.busyText || "正在对比…" });
    box.createDiv({
      cls: "mds-stage-s",
      text: "正在读服务器上的清单，再跟这台电脑里的文件对一遍。字数多的仓库可能要几十秒。",
    });
  }

  /**
   * 一个仓库该显示成什么状态。**非常重要：这是唯一口径**。
   *
   * ★ 抽出来的理由（2026-12-14 深夜）：
   *   顶栏一行和展开后的仓库表都要说“这个仓库怎么了”。
   *   两处各写一遍导致了一个真实的 bug：顶栏说「未同步过」而表格说「别人在写」——
   *   两边的判据不一样（一个看 others_recent，一个只看 own_change）。
   *   同一件事只能有一个答案，否则用户不知道该信哪一行。
   *
   * 返回 { label, cls, hint }：hint 是悬浮提示里那句解释。
   */
  vaultStatusOf(v) {
    const me = this.plugin.overviewUser;
    const lc = v.last_change;
    if (!v.files) return { label: "空仓库", cls: "dim", hint: "服务器上还没有文件" };
    if (!v.own_change) {
      return v.others_recent > 0
        ? { label: "别人在写", cls: "other", hint: "你还没往这里传过东西" }
        : { label: "未同步过", cls: "dim", hint: "你还没往这里传过东西" };
    }
    if (lc && lc.user !== me && lc.at > v.own_change) {
      return { label: "别人比你新", cls: "warn", hint: "同步会先收下别人的改动" };
    }
    return { label: "你在最新", cls: "ok", hint: "服务器上的内容不比你新" };
  }


  /**
   * 「本地目录」下拉：指定当前仓库在本地对应哪一块。
   *
   * ★ 交互上的取舍（2026-12）：
   *   用 dropdown 而不是让用户在设置页手打路径 —— 打错一个字符就变成
   *   「本地 0 个文件」，而他不会知道自己打错了，只会觉得同步坏了。
   *   从 vault 里**列出真实存在的目录**让他挑，不可能挑错。
   *
   * ★ 为什么第一项是「整个 vault」而不是把空目录也列出来：
   *   「整个 vault」在数据层就是空字符串，它和「根目录 /」是同一个意思，
   *   列两次纯属噪音。把它做成第一项、并写明用途，
   *   用户一眼就知道「不想限范围就选它」。
   *
   * ★ 只列一层到两层目录足够吗 —— 不够。
   *   用户的 utm/MCSP1163 软件测试 是第二层，goodsay/mac 也是第二层。
   *   干脆把所有目录都列出来（Obsidian 的 getAllLoadedFiles 能拿到），
   *   按路径排序，深层的自然会排在它父目录后面，扫一眼就能找到。
   *   数量上：这个 vault 有几百个目录，原生 select 扛得住。
   */
  renderLocalRootPicker(row) {
    const wrap = row.createDiv({ cls: "mds-rootpick" });
    const label = wrap.createSpan({ cls: "mds-rootpick-k", text: "本地目录" });
    label.setAttr(
      "title",
      "这个仓库对应你本地的哪一块。\n" +
        "点了会打开树形选择器：只有顶层目录默认展开，可以逐层点进去，\n" +
        "也可以直接在上面搜目录名。"
    );

    // ★ 从 <select> 改成「按钮 + 弹窗」（2026-12，用户要求）。
    //   原因：这个 vault 有 1300 多个目录，原生 select 展开后是一列几十屏，
    //   父目录和子目录看不出从属关系 —— 用户原话「本地目录不应该全部显示出来，
    //   可以用结构的那种选择方法」。
    //
    //   ★ 按钮上必须直接写出**当前选中了什么**，不能只写「选择…」。
    //     这个按钮在头部那一行里，用户扫一眼就要知道「我现在绑的是哪一块」。
    //     写个「选择…」等于让他每次都点开才知道现在是什么状态。
    const cur = this.plugin.localRoot();
    const rootBound = this.plugin.isRootBound();
    const vaultName = this.plugin.app.vault.getName();

    let curText;
    let isBad = false;
    if (rootBound) {
      curText = `整个 ${vaultName}`;
    } else if (cur) {
      // 显示末级目录名 + 父级淡色，窄面板里才放得下
      const segs = cur.split("/");
      curText = segs[segs.length - 1];
      // 配置里记的目录已经不在了 —— 按钮上就标红，别等点开才发现
      const all = this.plugin.allFolders();
      if (!all.includes(cur)) isBad = true;
    } else {
      curText = "未绑定";
    }

    const btn = wrap.createEl("button", {
      cls: "mds-select mds-select-root mds-rootpick-btn",
      text: curText,
    });
    if (isBad) wrap.addClass("mds-rootpick-bad");
    btn.setAttr(
      "title",
      (rootBound
        ? `绑定到整个 ${vaultName} 根目录，本地全部文件都参与比对。\n`
        : cur
        ? `绑定到「${cur}」，只比对这一块里面的文件。\n`
        : "还没绑定本地目录，本地不参与比对。\n") + "点一下换一个目录。"
    );

    btn.addEventListener("click", () => {
      new FolderPickerModal(this.plugin.app, {
        title: `「${vaultName}」里哪一块属于这个仓库？`,
        folders: this.plugin.allFolders(),
        current: rootBound ? "/" : cur,
        rootName: vaultName,
        onPick: (value) => this.applyLocalRoot(value),
      }).open();
    });
  }

  /**
   * 落地一次「本地目录」的修改。面板按钮和设置页共用这一段。
   *
   * ★ 为什么抽出来：两处的后续动作完全一样 —— 存配置、清旧清单、重新拉。
   *   之前设置页那份是复制粘贴的，改了一处另一处就漏（这次「（不存在）」的
   *   bug 就有一半是复制粘贴造成的）。
   */
  async applyLocalRoot(value) {
    const plugin = this.plugin;
    const slug = plugin.settings.vaultSlug;
    if (!plugin.settings.vaultLocalRoots) plugin.settings.vaultLocalRoots = {};
    plugin.settings.vaultLocalRoots[slug] = value;
    await plugin.saveSettings();

    // ★ 保存后立刻回读核对（2026-12 加）。
    //   用户报的症状是「页面也绑定不能设置吗」—— 下拉能点、能选，
    //   但重渲染又跳回未绑定。这类「点了没效果」的根因通常不是 UI，
    //   而是写进内存的那一下被别的路径覆盖了（比如设置页保存了整份旧 settings，
    //   把面板刚写的这张表盖回去）。静默失败最伤人：界面看着一切正常。
    const back = (plugin.settings.vaultLocalRoots || {})[slug];
    if (back !== value) {
      new Notice(
        `本地目录没保存成功（想存「${value || "未绑定"}」，读回来是「${back || "未绑定"}」）。\n` +
          "如果设置页开着，先关掉它再试。",
        10000
      );
      return;
    }

    // 换了扫描范围 = 换了一整套待比对的文件，旧的清单和勾选全部作废。
    // 不清干净会出现「这个范围的条目上挂着上个范围的选择」，同步时张冠李戴。
    this.tree = null;
    this.items = [];
    this.skipped = null;
    this.statusText = "";
    this.expanded.clear();

    // 立刻重拉：范围变了，用户要马上看到「现在有几个文件」，而不是一片空白
    if (plugin.settings.token) {
      plugin.pullAndDiff(this).catch(() => {});
    } else {
      this.render();
    }
  }


  /**
   * 「这些内容要放到哪里」那一行。
   *
   * 写清楚几件事：本地是哪个目录、目标仓库叫什么、同步定向、**那个仓库里现在有什么**。
   *
   * ★ 为什么要写「双向」：用户切换到一个空仓库时看到
   *   「远端 4 个，本地 4045 个」，很容易以为「它要把我的文件全推过去」。
   *   实际是：本地多出来的会传上去，服务器多出来的会收下来。
   *   方向说反了，人就以为要出事。
   *
   * ★ 为什么必须显示目标仓库的存量（2026-12，用户明确要求）：
   *   点同步之前，人得先知道「我要倒进去的这个仓库，现在是空的还是已经在用的」。
   *   空仓库 → 相当于整份拷贝，没什么风险；
   *   有几千个别人的文件 → 混进去就麻烦了，得先看清楚。
   *   只写仓库名字是不够的，名字不告诉你里面装了多少东西。
   *
   * ★ 三个数字各有含义，不能只给一个：
   *   仓库总数 —— 服务端 `count`，是**过滤前**的原始量（含 .git、图片等一切）；
   *   参与比对 —— 过了后缀白名单和排除规则之后，真正会出现在列表里的；
   *   你本地没有 —— 这次「收下来」的规模，也就是「要往你电脑里写多少」。
   *   只给「总数」，用户会拿它跟本地面板数量直接比，然后就对不上、开始怀疑。
   *
   * ★ 名字必须和下拉框、和实际拉取的仓库**同一个来源**：
   *   都读 this.plugin.settings.vaultSlug。这三个地方只要有一个
   *   走了别的来源（比如缓存在别处的旧值），用户就会看到
   *   「下拉框是 A、这里写 B、实际拉的又是 C」——
   *   那正是他说的「切换了它，显示的还是原来那个，怪怪的」。
   */
  renderTargetLine(head) {
    const line = head.createDiv({ cls: "mds-target" });

    // 唯一真源：配置里的 slug。下拉框的 selected、这里显示的名字、
    // 拉清单时用的 slug，三者全部从这里取。
    const slug = this.plugin.settings.vaultSlug;
    const v = this.plugin.vaults.find((x) => x.slug === slug);
    const name = v ? v.name : slug || "（未选择）";

    // 「这台电脑 no1」→「工作笔记」
    const left = line.createSpan({ cls: "mds-target-side" });
    left.createSpan({ cls: "mds-target-k", text: "这台电脑" });
    // ★ 绑了子目录时，显示「no1/utm/MCSP1163 软件测试」而不是只说 no1
    //   （2026-12）。只说 no1 会让人以为整个 vault 都在参与比对，
    //   然后困惑「我 utm 里明明有 860 个文件，怎么只显示 20 个」。
    //
    // ★ 绑了 vault 根（哨兵 "/"）时**不能拼**，否则显示成「no1//」——
    //   用户截图里看到的正是「no1/」，多出来那一个斜杠会让他怀疑配置坏了。
    const localRoot = this.plugin.localRoot();
    const rootBound = this.plugin.isRootBound();
    const localName =
      this.plugin.app.vault.getName() +
      (rootBound ? "（整个）" : localRoot ? "/" + localRoot : "");
    const localNameEl = left.createSpan({ cls: "mds-target-v", text: localName });
    if (rootBound) {
      localNameEl.setAttr(
        "title",
        "这个仓库绑定到整个 vault 根目录，本地全部文件都参与比对。\n" +
          "服务器路径 = 本地路径，不加前缀。"
      );
    }

    if (!localRoot && !rootBound && this.skipped) {
      // ★ 未绑定：本地这一侧要如实说「没参与」，不能显示一个 0 让人以为文件没了
      //   （2026-12）。同时在旁边写出「拉下来会放到哪」，
      //   这样他看到「待收 27 个」时，先知道这些会落到哪儿。
      const nb = left.createSpan({ cls: "mds-target-n mds-target-n-empty", text: "未绑定" });
      nb.setAttr(
        "title",
        "这个仓库还没绑定本地目录。\n" +
          "本地文件不参与比对（不知道本地哪一块对应它，瞎比只会得出一堆假差量）。\n" +
          "同步时服务器上的内容会整个收下来。"
      );
      const drop = left.createSpan({
        cls: "mds-target-drop",
        text: `→ ${this.plugin.unboundDropRoot(slug)}`,
      });
      drop.setAttr(
        "title",
        `拉下来的文件会放进「${this.plugin.unboundDropRoot(slug)}」。\n` +
          "拉完会自动把这个目录记成绑定，下次就只在它里面比对。"
      );
    } else if (this.skipped && this.items.length) {
      // 本地参与比对的数量：这样两边能对称着看
      const ln = left.createSpan({ cls: "mds-target-n", text: `本地 ${this.localCount}` });
      ln.setAttr("title", `这台电脑上有 ${this.localCount} 个文件参与本次比对`);
    }

    // ★ 中间那个箭头现在是**可点的「以哪边为准」开关**（2026-12）。
    //   用户原话：「有的时候，服务器的是主笔记仓库」。
    //   这件事必须有一个看得见、点得到的位置 —— 藏进设置页等于没有：
    //   它改变的是「同一个文件两边不同时听谁的」，属于每次同步都可能要确认的事，
    //   而不是一次配好就不管了的偏好。
    //
    //   ★ 为什么做成点箭头切换，而不是再加一个下拉框：
    //     头部那一行已经有两组文字 + 两个下拉了，再塞一个会挤成一团。
    //     箭头本来就位于「电脑 ⟷ 服务器」之间，正是「方向」这个信息的
    //     天然位置 —— 点它切换方向，语义和位置完全对得上。
    //
    //   ★ 但光有箭头不行（2026-12 用户反馈「页面也绑定不能设置吗」时发现）：
    //     一对方块里的 ‹⟷› 长得跟装饰符号一模一样，没人会想到能点。
    //     一个控件如果必须靠 hover 才暴露「我能点」，那它在静态截图里就是不可见的。
    //     所以补上文字：箭头 + 三个字的状态名，宽度也只多出几像素。
    const primary = this.plugin.vaultPrimaryOf(slug);
    const arrowText = primary === "remote" ? "←" : primary === "local" ? "→" : "⟷";
    const arrow = line.createSpan({ cls: "mds-target-arrow mds-target-arrow-btn", text: arrowText });
    arrow.setAttr("role", "button");
    arrow.setAttr("tabindex", "0");
    const arrowTip =
      primary === "remote"
        ? "以服务器为准：两边都有但内容不同时，一律收服务器上的版本覆盖电脑。\n点一下切换。"
        : primary === "local"
        ? "以电脑为准：两边都有但内容不同时，一律拿电脑上的版本覆盖服务器。\n点一下切换。"
        : "双向自动：哪边改动时间新就用哪边。\n点一下切换成「以服务器为准」。";
    arrow.setAttr("title", arrowTip);

    // 状态名跟着箭头一起显示。这里不用「双向自动 / 以服务器为准」全称 ——
    // 那一行已经够长了，四个字会把它挤到换行。两个字足够让人认出这是个开关。
    const arrowLabel = primary === "remote" ? "听服务器" : primary === "local" ? "听电脑" : "自动";
    const arrowWord = line.createSpan({ cls: "mds-target-arrowword", text: arrowLabel });
    arrowWord.setAttr("title", arrowTip);
    arrowWord.setAttr("role", "button");
    arrowWord.setAttr("tabindex", "0");

    const cyclePrimary = async () => {
      const next = primary === "auto" ? "remote" : primary === "remote" ? "local" : "auto";
      const map = this.plugin.settings.vaultPrimary || (this.plugin.settings.vaultPrimary = {});
      map[slug] = next;
      await this.plugin.saveSettings();

      // 主从一变，「建议方向」就全变了 —— 已经勾好的选择是按旧规则算的，
      // 留着它们等于用旧方向执行，必须重算一遍。
      // 只重算仍是「建议」的那些：用户手动点过的行保留他的选择，
      // 否则改一次主从会把他精心挑的几十个决定一次抹平。
      this.plugin.reapplyRecommended(this);

      const label = next === "remote" ? "以服务器为准" : next === "local" ? "以电脑为准" : "双向自动";
      new Notice(`「${name}」改为：${label}`);
      this.render();
    };
    const onArrowKey = (e) => {
      // 键盘可达：这是个真按钮，不能只认鼠标
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        cyclePrimary();
      }
    };
    // 箭头和文字是同一个开关的两半，点哪边都得生效 ——
    // 只给箭头绑事件的话，用户点「自动」这两个字会毫无反应，
    // 而它们紧挨着、看起来就是同一个东西。
    arrow.addEventListener("click", cyclePrimary);
    arrow.addEventListener("keydown", onArrowKey);
    arrowWord.addEventListener("click", cyclePrimary);
    arrowWord.addEventListener("keydown", onArrowKey);

    const right = line.createSpan({ cls: "mds-target-side" });
    right.createSpan({ cls: "mds-target-k", text: "服务器" });
    right.createSpan({ cls: "mds-target-v mds-target-vault", text: name });

    // 仓库存量。还没拉过清单就明确说「未知」，不要留白让人以为仓库是空的。
    if (this.skipped) {
      const total = this.skipped.remoteTotal || 0;
      const used = this.skipped.remoteUsed || 0;
      const missing = this.skipped.remoteOnly || 0;

      const pill = right.createSpan({
        cls: "mds-target-n" + (used === 0 ? " mds-target-n-empty" : ""),
        text: used === 0 ? "空仓库" : `${used} 个`,
      });
      pill.setAttr(
        "title",
        `这个仓库里现在就这些：\n` +
          `  ${total} 个文件（服务端总数，含所有类型）\n` +
          `  ${used} 个参与本次比对（其余被后缀清单或排除规则挡掉）\n` +
          `  ${missing} 个你电脑上没有，选中「收下来」就会写进本地`
      );

      // 只有真的会往本地写东西时才提「要收 N 个」，
      // 否则每行都挂着个 0 很吵
      if (missing > 0) {
        const down = right.createSpan({ cls: "mds-target-down", text: `↓${missing}` });
        down.setAttr("title", `有 ${missing} 个文件只存在于服务器上，收到本地才会出现`);
      }

      // ★ 仓库里已经有「别人的东西」时要说一声（2026-12）。
      //   实测「Project anything」里只有 4 个文件，全在 limingxuan/ 下 ——
      //   那不是用户自己的目录。他要往里倒 4000 多个笔记的话，
      //   等于把自己的东西混进别人的仓库，而界面上看不出任何异常。
      //   判据很朴素：列出顶层目录，跟本地 vault 名比对，都不是本地有的就提一句。
      //   不阻止操作，只是让他知道自己在干什么。
      if (used > 0 && this.topDirsOfRemote) {
        const alien = this.topDirsOfRemote.filter((d) => !this.localTopDirs.has(d));
        if (alien.length && alien.length <= 3) {
          const tip = right.createSpan({
            cls: "mds-target-ro",
            text: `里面有 ${alien.map((d) => d + "/").join("、")}`,
          });
          tip.setAttr(
            "title",
            "这个仓库里已有的顶层目录，你本地都没有。\n" +
              "往这里同步会把你的文件并进去，不会覆盖它们，但会混在一起。"
          );
        }
      }
    } else {
      const unk = right.createSpan({ cls: "mds-target-n", text: "未知" });
      unk.setAttr("title", "还没拉过清单，不知道这个仓库里有什么。点「拉取清单」看看");
    }

    // 仓库列表还没拉到（刚启动、或 whoami 失败）—— 如实说，
    // 别拿 slug 冒充名字让人以为这就是仓库名。
    if (!this.plugin.vaults.length) {
      const wait = line.createSpan({ cls: "mds-target-ro", text: "仓库列表未加载" });
      wait.setAttr("title", "还没拿到你的仓库列表，点「拉取清单」会先拉一次");
    } else if (v && v.can_write === false) {
      // 只读仓库要显眼地说 —— 不然用户勾了一堆，点同步才发现传不上去
      const ro = line.createSpan({ cls: "mds-target-ro", text: "只读，不会改服务器" });
      ro.setAttr("title", "你在这个仓库里没有写权限，只能把内容收下来");
    }
  }

  /**
   * 一行看得见的按钮。**这一行是上一轮改坏的地方。**
   *
   * ★ 用户原话（原样）：「那些按钮什么也不见了」。
   *   我上一轮把整个工具栏塞进了「⋯」菜单，理由是「文件列表才是主体」。
   *   那个理由对，但做法错了：把「主体占更多空间」理解成了
   *   「把别的东西全藏起来」。一个面板上一个可见的操作都没有，
   *   那不叫「主体突出」，叫「没做完」。
   *
   * 分档标准：**这个动作会不会改数据**
   *   只读（拉取清单 / 全选 / 搜索） —— 露在这里，随手点，点错了也不会事
   *   写数据（开始同步）        —— 底栏实心主按钮，最重
   *   一次改几千行（批量方向） —— 留在「⋯」，它得找一下才能点
   */
  renderActionBar(root) {
    const bar = root.createDiv({ cls: "mds-acts-row" });

    const pull = bar.createEl("button", { cls: "mds-btn mds-act2", text: "拉取清单" });
    pull.setAttr("title", "跟服务器再比一次，看有没有新变化");
    pull.addEventListener("click", () => {
      this.plugin.loadOverview().catch(() => {});
      this.plugin.pullAndDiff(this);
    });

    const all = this.overallSelection();
    const pick = bar.createEl("button", {
      cls: "mds-btn mds-act2",
      text: all.all ? "全不选" : "全选",
    });
    pick.setAttr(
      "title",
      all.all
        ? "把每一行都改成「不动」"
        : `按建议方向把能定的都定下来（${all.total} 个），冲突不动`
    );
    pick.addEventListener("click", () => this.toggleAll(!all.all));

    const search = bar.createEl("input", {
      cls: "mds-search mds-act2-search",
      attr: { type: "search", placeholder: "搜文件或目录…" },
    });
    search.value = this.filter;
    search.addEventListener("input", () => {
      this.filter = search.value.trim();
      this.render();
    });

    if (this.busy) {
      pull.setAttr("disabled", "1");
      pick.setAttr("disabled", "1");
      search.setAttr("disabled", "1");
    }

    // 右侧说明：正在忙，就说正在忙什么
    if (this.busy) {
      bar.createSpan({ cls: "mds-acts-hint", text: this.statusText || "处理中…" });
    } else if (this.filter) {
      const n = this.items.filter((it) => it.path.toLowerCase().includes(this.filter.toLowerCase())).length;
      bar.createSpan({ cls: "mds-acts-hint", text: `筛出 ${n} 个` });
    }
  }

  /**
   * 顶部一句话：这一屏到底在干什么。
   *
   * ★ 为什么要有这一行：
   *   原来的界面丢给用户一堆 ↑↓ 和一个「只在本地」，得先学会这套符号才敢点。
   *   人不需要读图例，人需要有人先告诉他「你现在有 8250 个文件要传上去」。
   *   数字用大字、动作用动词，先结论后细节。
   */
  renderSummary(root) {
    const c = this.counts();
    const box = root.createDiv({ cls: "mds-summary" });

    // ── 操作按钮栏（靠右，2026-12-14 深夜第二轮）
    //
    // ★ 用户原话：「那些按钮什么也不见了」。
    //   上一轮把工具栏整个收进「⋯」，收得太彻 —— 用户打开面板
    //   看不到任何一个可点的东西，只能去猜「然后呢？」。
    //
    //   分档的标准是「这个动作会不会改数据」：
    //     拉取清单 / 全选 / 搜索  —— 只读，露在外面，随手点
    //     开始同步                 —— 会写两边，主按钮，在底栏
    //     批量方向（全部传上去等）  —— 一次改几千行，留在「⋯」


    const total = c.total;
    if (!total) return;

    // ★ 先判断「这不是同步，是倒库」（2026-12 加）。
    //   用户原话是一个「不是啊」—— 他说得对：界面上那句
    //   「共 4086 个文件，其中 4045 个要传上去」听起来像一次很正常的双向同步，
    //   实际发生的是：一个几乎空的、里面还有别人目录的仓库，
    //   要被灌进四千多个文件。这不是「同步」这个词能盖住的量级，
    //   点「开始同步」和点「把你的整个 vault 复制到别人仓库」是同一件事。
    //   界面必须自己说出这件事，否则每一行都显示得温良无害，
    //   用户只能靠数数字才发现不对。
    const danger = this.assessBulk(c, total);
    if (danger) this.renderBulkWarning(box, danger);

    const bits = [];
    if (c.upload) bits.push({ n: c.upload, w: "个要传上去", cls: "mds-sum-up" });
    if (c.download) bits.push({ n: c.download, w: "个要收下来", cls: "mds-sum-down" });
    if (c.del) bits.push({ n: c.del, w: "个要删除", cls: "mds-sum-del" });
    if (c.conflict) bits.push({ n: c.conflict, w: "个两边都改过要你定", cls: "mds-sum-conf" });

    const line = box.createDiv({ cls: "mds-sum-line" });
    if (!bits.length) {
      line.createSpan({ cls: "mds-sum-idle", text: `${total} 个文件两边已经完全一样，不用做任何事。` });
    } else {
      // ★ 从「一句话」改成「一组小卡片」（2026-12-14 晚）。
      //   原来整行都是 12px 同色文字，只有数字加粗 —— 用户得逐字读才知道
      //   「147 要传，1172 要收」。现在每个数字单独成块：数字大字在上色，
      //   动作小字在下，扫一眼就知道这一屏要动多少东西。
      line.createSpan({ cls: "mds-sum-total", text: `共 ${total} 个文件` });
      for (const b of bits) {
        const chip = line.createSpan({ cls: "mds-sum-chip " + b.cls });
        chip.createSpan({ cls: "mds-sum-n", text: String(b.n) });
        chip.createSpan({ cls: "mds-sum-w", text: b.w.replace(/^个/, "") });
      }
    }

    // 冲突要单独给一句怎么处理 —— 这是唯一「系统不敢替你决定」的情况
    if (c.conflict) {
      box.createDiv({
        cls: "mds-sum-hint",
        text: "标红的文件两边都改过，默认不会动它们。展开目录，点「用电脑上的」或「用服务器上的」来选。",
      });
    }
  }

  /**
   * 判断这次是不是「拿本地整份去灌一个空仓库」。
   *
   * ★ 为什么要有这个判断（2026-12）：
   *   用户切到「Project anything」，那是别人的仓库，里面只有 4 个文件
   *   （全在 limingxuan/ 下）。界面照常显示「共 4045 个文件，其中 4045
   *   个要传上去」，看起来和同步自己的「工作笔记」没有任何区别。
   *   但两者的含义差着一个数量级：一个是「补几个改动」，一个是
   *   「把整个 vault 撒进别人的目录里，和他们 4 个文件并排」。
   *   界面不能说谎 —— 它必须把这句实话喊出来。
   *
   * ★ 判据不是「上传多」，而是「**上传多 且 对面几乎没有东西**」：
   *   正常同步自己的仓库，上传 2000 个也正常（第一次全量就是这个样子）；
   *   那种情况下对面已经有了同样的 2000 个，`remoteUsed` 不会接近于 0。
   *   所以真正的信号是**失衡**：要被创建的文件数远大于仓库现有量。
   *   分母取 `remoteUsed`（过了白名单、真正参与比对的），
   *   不取服务端总数 —— 总数里混着 .git、图片，会把失衡掩盖掉。
   *
   * 返回 null 表示「没到要说重话的程度」，返回对象表示要说。
   */
  assessBulk(c, total) {
    if (!this.skipped) return null; // 没拉过清单，什么都不知道
    const remoteUsed = this.skipped.remoteUsed || 0;
    const remoteTotal = this.skipped.remoteTotal || 0;

    // 新建文件 = 仓库里原本没有的、且这次真的会被传上去的。
    //
    // ★ 为什么不用 c.up（2026-12）：
    //   c.up 是「按建议方向」的统计，还没考虑用户在面板里改过什么。
    //   他完全可能手动把一批「只在本地」的行改成「不动」。
    //   横幅说的是「**这次**会新建多少」，就必须按实际勾选的来数，
    //   否则会出现「横幅喊 4045，实际只传了 30 个」—— 那种提示比不提示更糟，
    //   它会训练用户以后无视这个红框。
    //   c.up 留着做兜底：items 还没出来的时候（理论上不会）用它。
    let created = 0;
    let counted = false;
    for (const it of this.items || []) {
      if (it.state === "onlyLocal") {
        if (it.action === "upload") created++;
        counted = true; // 只要 items 里有 onlyLocal，就说明能按实际勾选来数
      }
    }
    if (!counted) created = c.up || 0;

    // ★ 两道门槛，缺一不可（2026-12 修）：
    //
    //   ① 绝对量：新建少于 200 个，一律不说重话。
    //      测试抓到的反例：仓库 4 个、你要新建 30 个 —— 比值 7.5 倍，
    //      「失衡」判据是成立的，可 30 个文件就是一次普通的补内容。
    //      比值只说明「对面比这边少」，不说明「这次动作很大」。
    //      没有这道绝对量门槛，任何往小仓库里传几十个文件的人都会被红框拦一次，
    //      拦三五次之后他就学会无视红框了 —— 那这个框就白做了。
    //
    //   ② 相对量：要新建的远多于仓库现有的（3 倍以上）。
    //      这条挡的是另一种误报：自己的仓库里已有 3000 个，这次补 1000 个，
    //      量不小，但对面不再「空」，属于正常的首次补量，不是倒库。
    //      但空仓库（remoteUsed=0）时比值无意义，直接算失衡 —— 那正是最该说的情况。
    const BIG = 200;
    if (created < BIG) return null;
    const unbalanced = remoteUsed === 0 || created > remoteUsed * 3;
    if (!unbalanced) return null;

    // 本地文件几乎全都要传 = 整份复制，不是增量同步
    const localTotal = this.localCount || 0;
    const whole = localTotal > 0 && created >= localTotal * 0.9;

    // 仓库里有没有「你本地完全没有」的顶层目录
    const alien = (this.topDirsOfRemote || []).filter((d) => !this.localTopDirs.has(d));

    const slug = this.plugin.settings.vaultSlug;
    const v = this.plugin.vaults.find((x) => x.slug === slug);
    const name = v ? v.name : slug || "（未选择）";

    return { created, remoteUsed, remoteTotal, localTotal, whole, alien, name };
  }

  /**
   * 那条红色横幅。内容分三段：发生了什么、落到哪里、文档会不会丢。
   *
   * ★ 为什么还要提「不会删服务器上的东西」：
   *   红边框一出来人就紧张，会立刻担心「点下去是不是把别人的文件冲掉了」。
   *   事实是上传只增不覆盖（同名同路径才会覆盖），别人的目录原样留着。
   *   把这条写清楚，人才有判断依据去选「继续」还是「切回去」；
   *   只吓唬不给事实，人只会关掉窗口，什么也没学到。
   */
  renderBulkWarning(box, d) {
    const wrap = box.createDiv({ cls: "mds-warn" });
    wrap.createDiv({ cls: "mds-warn-title", text: "这次不是增量同步，是把整份内容倒进这个仓库" });

    const body = wrap.createDiv({ cls: "mds-warn-body" });

    // 第一句：仓库现在是空的/近空的，而你要往里建东西
    //
    // ★ 这里只报「新建」，不重复报总数（2026-12 定稿）：
    //   下面那行总结已经说了「共 4049 个，其中 4045 个要传上去」，
    //   而且那里是按方向配色的（上传=绿）。横幅再报一次 4045，
    //   还是红的，同一个数一处绿一处红，人会以为是两件事。
    //   横幅该说的是「这跟平常不一样在哪」，不是把下面的数抄一遍：
    //   平常是对面已经有你的东西、只补改动；这次是对面几乎空的、整份灌进去。
    const l1 = body.createDiv({ cls: "mds-warn-line" });
    l1.createSpan({ text: "这个仓库里现在只有 " });
    l1.createSpan({ cls: "mds-warn-n", text: String(d.remoteUsed) });
    l1.createSpan({ text: " 个文件，这次却要往它里面新建 " });
    l1.createSpan({ cls: "mds-warn-n", text: String(d.created) });
    l1.createSpan({ text: " 个" });
    if (d.whole) l1.createSpan({ text: "（等于你整个 vault）" });
    l1.createSpan({ text: " —— 平常那种「补几个改动」的量级，不是现在这个。" });

    // 第二句：落到哪儿 + 和谁并排
    if (d.alien.length) {
      const l2 = body.createDiv({ cls: "mds-warn-line" });
      l2.createSpan({ text: "而且仓库里已经有 " });
      l2.createSpan({ cls: "mds-warn-n", text: d.alien.map((x) => x + "/").join("、") });
      l2.createSpan({
        text: " —— 这些目录你本地没有，看起来不是你的。你的文件会跟它们并排铺在仓库根上。",
      });
    } else {
      body.createDiv({
        cls: "mds-warn-line",
        text: `你的文件会以当前的目录结构铺在这个仓库的根目录下。`,
      });
    }

    // 第三句：不会删，但会覆盖同名
    body.createDiv({
      cls: "mds-warn-line mds-warn-ok",
      text:
        "上传只会新增和覆盖同路径文件，不会删掉服务器上已有的东西 —— " +
        "上面那些目录在任何情况下都会保留。",
    });

    // 结论：两句截然不同的话，取决于是不是本意
    const verdict = wrap.createDiv({ cls: "mds-warn-verdict" });

    // ★ 先解释工具栏那个绿色的「传上去 4045」（2026-12 加）。
    //   屏幕上同一个数出现了两次、颜色相反：工具栏是绿的，这里是红的。
    //   用户没法知道该信哪个。绿色在那里本来是「上传方向」的图例色，
    //   不带褒贬；但在这个局面里它读起来像「好事，传吧」。
    //   与其改工具栏配色（那是全局图例，改了别处就乱），
    //   不如在这里点名解释一次 —— 一句话就能把冲突消掉。
    verdict.createDiv({
      cls: "mds-warn-verdict-note",
      text: `右上方那个「传上去 ${d.created}」就是这件事本身：数字没错，方向也没错，只是量级不是平常的量级。`,
    });

    verdict.createDiv({
      text: `如果你的本意就是「把本地整份复制到「${d.name}」」，那没问题，确认仓库选对了就可以继续。`,
    });
    verdict.createDiv({
      text: "如果你只是想同步自己的笔记，那目标仓库选错了：点上面的仓库下拉，换回你平时用的那个。",
    });
  }

  /** 勾选一个条目时默认走哪个方向。删除永不作默认值 —— 勾一下不该删东西。 */
  /**
   * 「什么都不想的时候」这个文件该往哪边走。
   *
   * ★ same 必须返回 skip，不能返回 upload（2026-12 改）。
   *   原来只有一行三元判断，凡是不是「服务器较新」的都答 upload ——
   *   于是「两边一样」被答成「上传」，也就是拿本地内容去覆盖服务器。
   *   内容相同的时候覆盖本身无害，但它是错的语义：这行会被算进
   *   「要传 N 个」的计数里，用户看到数字莫名其妙变大，
   *   而且一旦哪天比对判得不准（比如只比了 size + mtime），
   *   这个 upload 就是真的在拿旧内容盖新内容。
   *   same 就该是 skip，没有第二种答案。
   */
  defaultAction(it) {
    if (it.state === "same" || it.state === "conflict") return "skip";

    // ★ 先分流「只在一边有」—— 这一类**不受主从影响**（2026-12）。
    //     只在电脑上的：服务器根本没有这个文件，收下来无从收起，只能上传。
    //                   上传是「新建」，不会覆盖服务器上任何已有内容。
    //     只在服务器上的：本地没有，传上去等于拿空覆盖对方，绝对不行。
    //                   只能收下来，而收下来是把服务器内容写进本地，
    //                   同样不构成「覆盖掉本地更权威的版本」。
    //   主从方向回答的是「同一个文件两边都有、内容不同时听谁的」，
    //   不是「这个文件该不该传」—— 混在一起就全乱了。
    if (it.state === "onlyRemote") return "download";
    if (it.state === "onlyLocal") return "upload";

    // ★ 两边都有、内容不同：这时才看这个仓库以哪边为准。
    //   用户原话：「有的时候，服务器的是主笔记仓库」。
    //   服务器是主的时候，本地副本哪怕 mtime 更新，也只是被"碰过"，
    //   不代表内容更权威 —— 必须收下来，不能反过来覆盖服务器。
    const primary = this.plugin.vaultPrimaryOf(this.plugin.settings.vaultSlug);
    if (primary === "remote") return "download";
    if (primary === "local") return "upload";

    // auto（缺省）：旧行为，哪边新用哪边
    return it.state === "remoteNewer" ? "download" : "upload";
  }

  /**
   * 整屏的勾选情况。
   *
   * ★ 和 dirSelection 一样的口径：分母只算「能动的」（排除 same / conflict）。
   *   冲突故意不算 —— 它必须逐个挑边，批量勾选在这里没有正确答案，
   *   把它算进分母只会让全选框永远到不了「全选」，看着像坏了。
   */
  overallSelection() {
    let total = 0;
    let count = 0;
    for (const it of this.items) {
      if (it.state === "conflict" || it.state === "same") continue;
      total++;
      if (it.action !== "skip") count++;
    }
    return { count, total, all: total > 0 && count === total, some: count > 0 && count < total };
  }

  /**
   * 全选 / 全不选。
   *
   * ★ 全选时按「建议方向」逐项定，而不是一律上传：
   *   只在服务器上的文件一律上传等于把服务器上的东西覆盖成空（本地根本没这文件），
   *   那是摧毁性的。建议方向才是「什么都不想的正确做法」。
   * ★ 也不动已经手动设成删除的项：删不删是逐个决定的，全选不该把它冲掉。
   */
  toggleAll(on) {
    for (const it of this.items) {
      if (it.state === "conflict" || it.state === "same") continue;
      if (on) {
        if (it.action !== "delete") it.action = this.defaultAction(it);
      } else {
        it.action = "skip";
      }
    }
    // ★ 必须自己重绘（2026-12-14 深夜第三轮）。
    //
    //   用户原话：「我点全选全部选点都点不动。」
    //
    //   这不是按钮坏了，按钮点得到、数据也改了 —— 就是没人重画。
    //   面板是一次性建出来的 DOM，render() 不跑，屏幕上一个字都不会变。
    //   于是「点了没反应」和「按钮禁用」在用户眼里是同一件事。
    //
    //   责任放在这里，不放在调用方。改状态的函数自己负责收尾，
    //   否则每多一个入口（底栏、「⋯」菜单、快捷键）就多一次漏掉重绘的机会。
    //   bulkSet 一直是这么写的，toggleAll 当初漏了。
    this.render();
  }

  /** 按状态批量设方向，只影响明确能定的那些。 */
  bulkSet(action) {
    for (const it of this.items) {
      if (it.state === "conflict") continue; // 冲突永远不批量改
      if (it.state === "same") continue;
      if (action === "recommended") {
        // 已经手选删除的别动
        if (it.action !== "delete") it.action = this.defaultAction(it);
        continue;
      }
      if (action === "upload" && (it.state === "onlyLocal" || it.state === "localNewer")) {
        it.action = "upload";
      }
      if (action === "download" && (it.state === "onlyRemote" || it.state === "remoteNewer")) {
        it.action = "download";
      }
    }
    this.render();
  }

  counts() {
    const c = { upload: 0, download: 0, del: 0, conflict: 0, same: 0, total: this.items.length };
    for (const it of this.items) {
      if (it.state === "conflict") c.conflict++;
      else if (it.action === "upload") c.upload++;
      else if (it.action === "download") c.download++;
      else if (it.action === "delete") c.del++;
      else c.same++;
    }
    return c;
  }

  renderTree(root) {
    const box = root.createDiv({ cls: "mds-tree" });
    const rules = compileExcludes(this.plugin.settings.excludePatterns);
    const filter = this.filter.toLowerCase();

    const walk = (node, depth) => {
      // 目录
      for (const dir of Array.from(node.dirs.values()).sort((a, b) => a.name.localeCompare(b.name))) {
        if (filter && !dir.path.toLowerCase().includes(filter)) {
          // 过滤器命中子项时也要展开，所以这里不能直接 continue
          const anyChild = this.dirHasMatch(dir, filter);
          if (!anyChild) continue;
        }
        const row = box.createDiv({ cls: "mds-dir" });
        // ★ 缩进从 14px 加到 20px（2026-12-14 深夜）。
        //   14px 对一级目录来说太小：展开之后，子项和父目录只错开 14px，
        //   而左边还有一个 12px 的展开箭头占位——
        //   箭头不存在的那一列反而让子项看起来和父级对齐了。
        //   20px 下，子项的类型徽标正好落在父级名字的左缘附近，层级才读得出来。
        row.style.paddingLeft = 8 + depth * 20 + "px";
        const open = this.expanded.has(dir.path) || filter;
        // ★ 折叠图标用内联 SVG，不用 ▸ / ▾ 字符（2026-12 改）。
        //   那两个字符在中文字体里回退到不同的字体，实际字宽和基线都不一样，
        //   靠 CSS 的 width:12px 强行框住以后，展开的那个显得大、收起的显得小，
        //   一级二级目录看着像两套图标。SVG 的尺寸和居中是完全确定的。
        //   两条路径分别画「三角向右」和「三角向下」，同一个 viewBox，
        //   切换时只有形状变，占位不动 —— 不会因为换图标而让后面的文字横跳。
        const caret = row.createSpan({ cls: "mds-caret" });
        // ★ 两个三角形必须完全等大、重心重合（2026-12）。
        //   画法统一成「同一个三角形旋转 90 度」：
        //     向下：底边 6 宽（x 3→9）、高 4.2（y 4.2→8.4），重心 (6, 6.3)
        //     向右：底边 6 高（y 3→9）、宽 4.2（x 3.9→8.1），重心 (6, 6)
        //   ★ 向右那个的 x 为什么是 3.9→8.1 而不是 4.2→9：
        //     三角形的重心在底边的 1/3 处，不是外接框的中心。
        //     要让它看起来和向下那个一样「稳」，得按重心对齐，不是按框对齐。
        //     这也是之前为什么总觉得「向右的偏了一点」——它没错位，是重心的锅。
        caret.appendChild(makeChevron(open));
        caret.setAttr("title", open ? "收起这个目录" : "展开这个目录");
        caret.addEventListener("click", (e) => {
          e.stopPropagation();
          if (this.expanded.has(dir.path)) this.expanded.delete(dir.path);
          else this.expanded.add(dir.path);
          this.render();
        });

        // ★ 目录复选框原来有三个问题：
        //   1) 勾了不显示 —— 每次 render 都是新建的 input，从来没回写过 checked
        //   2) 点了没感觉 —— 目录里的文件在下一层，数字变了但眼睛看不见
        //   3) 半选状态缺失 —— 只勾了部分文件时，复选框看着像没勾
        //   下面三个一起补上。
        const cb = row.createEl("input", { attr: { type: "checkbox" } });
        const sel = this.dirSelection(dir);
        cb.checked = sel.all;
        if (sel.some && !sel.all) cb.indeterminate = true;
        cb.addEventListener("click", (e) => {
          e.stopPropagation();
          // 点的时候 input 的 checked 已经被浏览器翻转了，用它当目标态：
          // 半选时点一下 → 变成全勾（checked=true）→ 全选；再点 → 全不选
          const target = cb.indeterminate ? true : cb.checked;
          // ★ 勾完自动展开：目录如果是收着的，勾完之后界面上一行文字都不变，
          //   用户只能看到「已选 N 个」这个数字，看不到底下文件到底怎么定的。
          //   展开让他当场核对，尤其是要检查有没有冲突文件被漏掉的时候。
          if (target) this.expanded.add(dir.path);
          // ★ 用 toggleDirAndRender：它在改完数据之后自己收尾重绘，
          //   不再需要在外面补一次 this.render()。
          this.toggleDirAndRender(dir, target);
        });
        row.createSpan({ cls: "mds-name", text: dir.name });

        const cc = dir.counts;
        const bits = [];
        // 已选数量优先显示 —— 这是勾完之后唯一能看见的回应
        if (sel.count) bits.push({ t: `已选 ${sel.count} 个`, c: "mds-dircount-sel" });
        if (cc.upload) bits.push({ t: `${cc.upload} 个待传`, c: "mds-dircount-up" });
        if (cc.download) bits.push({ t: `${cc.download} 个待收`, c: "mds-dircount-down" });
        if (cc.del) bits.push({ t: `${cc.del} 个待删`, c: "mds-dircount-del" });
        if (cc.conflict) bits.push({ t: `${cc.conflict} 个待定`, c: "mds-dircount-conf" });
        for (const b of bits) row.createSpan({ cls: "mds-dircount " + b.c, text: b.t });

        if (open) walk(dir, depth + 1);
      }

      // 文件
      for (const it of node.items) {
        if (filter && !it.path.toLowerCase().includes(filter)) continue;
        if (isExcluded(it.path, rules)) continue;
        const row = box.createDiv({ cls: "mds-file mds-state-" + it.state });
        row.style.paddingLeft = 8 + (depth + 1) * 20 + "px";

        // 一句话说明「这文件现在什么情况」。用大白话，不用 onlyLocal 这种词。
        const desc = this.describe(it);
        const nameEl = row.createSpan({ cls: "mds-name", text: it.path.split("/").pop() });
        nameEl.setAttr("title", it.path);

        // 后缀徽标：一行里塞了 md / canvas / pdf / png 各色文件，
        // 光看名字分不清哪类。放在名字后面、状态词前面，一眼扫得到。
        const ext = extOf(it.path);
        if (ext) {
          const badge = row.createSpan({ cls: "mds-ext mds-ext-" + ext, text: ext });
          badge.setAttr("title", "文件类型：" + ext);
        }

        row.createSpan({ cls: "mds-state-word " + desc.cls, text: desc.word });

        // 体积：只在大文件附近才有意义，超过 200KB 才标出来，免得每行都躺着个「12 B」
        const sz = it.local ? it.local.size : it.remote ? it.remote.size : 0;
        if (sz >= 200 * 1024) {
          row.createSpan({ cls: "mds-size", text: fmtSize(sz) });
        }

        // 动作区：先给推荐动作（主按钮），再给「不要这个文件」（次按钮）。
        // 用词都是「动词 + 对象」，点之前就知道会发生什么。
        const seg = row.createDiv({ cls: "mds-seg" });
        const mkBtn = (label, val, cls, primary) => {
          const b = seg.createEl("button", {
            cls: "mds-act " + (cls || "") + (primary ? " mds-act-primary" : ""),
            text: label,
          });
          if (it.action === val) b.addClass("on");
          b.addEventListener("click", () => {
            it.action = val;
            this.render();
          });
          return b;
        };

        if (it.state === "same") {
          // 两边一样就没什么可做的，别给按钮
          row.createSpan({ cls: "mds-quiet", text: "不用动" });
          continue;
        }

        if (it.state === "conflict") {
          // 冲突是最需要人拿主意的情况：两个动作都必须写全，避免猜
          mkBtn("用电脑上的", "upload", "mds-act-up", true);
          mkBtn("用服务器上的", "download", "mds-act-down");
          mkBtn("先不动", "skip", "mds-act-skip");
          continue;
        }

        // 非冲突：主动作 + 放弃 + （能删时）删除
        if (it.state === "onlyLocal" || it.state === "localNewer") {
          mkBtn("传上去", "upload", "mds-act-up", true);
        } else {
          mkBtn("收下来", "download", "mds-act-down", true);
        }
        mkBtn("不动", "skip", "mds-act-skip");

        // 删除：只在「只在一边有」的行给。文字直接写「删掉电脑上的」/「删掉服务器的」，
        // 不用 ✕ —— 一个叉号不会让人知道删的是哪一边。
        const canWrite = this.plugin.canWriteCurrent();
        if (it.deleteTarget === "local") {
          mkBtn("删掉电脑上的", "delete", "mds-act-del");
        } else if (it.deleteTarget === "remote") {
          if (canWrite) {
            mkBtn("删掉服务器的", "delete", "mds-act-del");
          } else {
            const b = seg.createEl("button", {
              cls: "mds-act mds-act-del mds-act-off",
              text: "删掉服务器的",
            });
            b.setAttr("disabled", "1");
            b.setAttr("title", "这个仓库你只有读权限，不能删服务器上的文件");
          }
        }
      }
    };

    walk(this.tree, 0);
  }

  /**
   * 把内部状态翻译成一句人话。
   *
   * ★ 为什么值得单独写个函数：
   *   `onlyLocal` / `remoteNewer` 是给代码看的。用户看到「只在本地」还得分两步想：
   *   哪个是本地？本地是这台电脑吗？那我该干嘛？
   *   一句「这文件只在电脑上，服务器还没有」直接把结论给了，不用翻译。
   */
  describe(it) {
    // 已经选了动作的，状态词跟着换成「将要做什么」—— 让人确认自己选对了
    if (it.action === "delete") {
      return it.deleteTarget === "remote"
        ? { word: "将要删掉服务器上的", cls: "mds-word-del" }
        : { word: "将要删掉电脑上的", cls: "mds-word-del" };
    }
    switch (it.state) {
      case "onlyLocal":
        return { word: "只在电脑上，服务器还没有", cls: "mds-word-up" };
      case "onlyRemote":
        return { word: "只在服务器上，电脑还没有", cls: "mds-word-down" };
      case "localNewer":
        return { word: `电脑上更新（${fmtTime(it.local.mtime)} 改过）`, cls: "mds-word-up" };
      case "remoteNewer":
        return { word: `服务器上更新（${fmtTime(it.remote.mtime)} 改过）`, cls: "mds-word-down" };
      case "conflict":
        return { word: "两边都改过，要你选留哪边", cls: "mds-word-conf" };
      default:
        return { word: "两边一样", cls: "mds-word-same" };
    }
  }

  /**
   * 一个目录里「能动的」文件选了几个。
   *
   * ★ 为什么只数能动的（排除 same / conflict）：
   *   这两类本来就不参与批量选择（toggleDir 里会跳过），
   *   把它们算进分母，「5509 个里选了 3 个」永远到不了全选，
   *   复选框会一直停在半选状态，用户会以为没点成功。
   */
  dirSelection(dir) {
    let total = 0;
    let count = 0;
    const walk = (node) => {
      for (const it of node.items) {
        if (it.state === "conflict" || it.state === "same") continue;
        total++;
        if (it.action !== "skip") count++;
      }
      for (const d of node.dirs.values()) walk(d);
    };
    walk(dir);
    return {
      count,
      total,
      all: total > 0 && count === total,
      some: count > 0 && count < total,
    };
  }

  dirHasMatch(dir, filter) {
    for (const it of dir.items) if (it.path.toLowerCase().includes(filter)) return true;
    for (const d of dir.dirs.values()) if (this.dirHasMatch(d, filter)) return true;
    return false;
  }

  /**
   * 勾选/取消整个目录。
   *
   * ★ 重绘放在「最外层调用处」，不放在函数体里（2026-12-14 深夜第三轮）。
   *
   *   这个函数是递归的：一个目录下面还有子目录。如果把 this.render()
   *   写在函数体末尾，勾一次「goodsay」会按子目录数量重绘几十上百次，
   *   而每次 render 都要重建整棵树 —— 点一下卡半秒，仓库大了直接卡死。
   *
   *   所以拆成两个：toggleDir 只改数据（可递归、无副作用），
   *   外层的 toggleDirAndRender 负责收尾。所有 UI 入口都走后者。
   */
  toggleDir(dir, on) {
    const apply = (item) => {
      if (item.state === "conflict" || item.state === "same") return;
      // ★ 勾目录时跳过已经手动设成删除的项 —— 删不删是逐个决定的，
      //   批量勾一下把删除冲掉，用户排好的删除清单就白做了。
      if (on) {
        if (item.action !== "delete") item.action = this.defaultAction(item);
      } else {
        item.action = "skip";
      }
    };
    for (const it of dir.items) apply(it);
    for (const d of dir.dirs.values()) this.toggleDir(d, on);
  }

  /** 勾整个目录并重绘 —— UI 入口只用这个，别直接调 toggleDir。 */
  toggleDirAndRender(dir, on) {
    this.toggleDir(dir, on);
    this.render();
  }

  renderFooter(root) {
    const foot = root.createDiv({ cls: "mds-foot" });
    const c = this.counts();    const todo = c.upload + c.download + c.del;

    // ★ 底栏分两区（2026-12-14 晚）：
    //   左 = 状态/警告/跳过说明（灰字、可长可短）
    //   右 = 主按钮（固定宽度，不再横跨整屏）
    //
    //   原来主按钮 width:100%，在 1180px 的弹窗里是一根 40px 高的紫色长条，
    //   又笨又抢；而它上面的三块说明文字全是 11px 灰字叠在一起，像日志。
    //   现在按钮收到右侧、固定 200px 上下（长度仍随文案），左边那片空出来
    //   放说明 —— 说明文字有了自己的位置，就不会再堆成一坨。
    const status = foot.createDiv({ cls: "mds-foot-status" });
    const action = foot.createDiv({ cls: "mds-foot-action" });

    // ── 右：主按钮
    // 按钮上直接写会发生什么：「传 8250 个、收 4 个」比「执行（8254 个）」有用得多
    const acts = [];
    if (c.upload) acts.push(`传 ${c.upload}`);
    if (c.download) acts.push(`收 ${c.download}`);
    if (c.del) acts.push(`删 ${c.del}`);
    const label = this.busy
      ? "正在同步…"
      : todo === 0
        ? "没有要做的事"
        : `开始同步 · ${acts.join(" / ")}`;

    const btn = action.createEl("button", { cls: "mds-btn mds-btn-primary mds-btn-big", text: label });
    if (this.busy || todo === 0) btn.setAttr("disabled", "1");
    btn.addEventListener("click", () => this.plugin.runSync(this));

    // ── 左：警告与说明（按严重程度排序：删除 > 冲突 > 跳过 > 状态）
    // 删除这一栏单独说清楚：删几个、删在哪边。它和上传下载不是一回事。
    if (c.del) {
      let toRemote = 0;
      let toLocal = 0;
      for (const it of this.items) {
        if (it.action !== "delete") continue;
        if (it.deleteTarget === "remote") toRemote++;
        else toLocal++;
      }
      const parts = [];
      if (toRemote) parts.push(`服务器上的 ${toRemote} 个`);
      if (toLocal) parts.push(`这台电脑上的 ${toLocal} 个`);
      // ★ 用 mds-note-del 而不是 mds-warn（2026-12-14 深夜第二轮）。
      //   .mds-warn 是那个「这次不是同步，是倒库」的红色大框，
      //   它要拦的是一次可能灌进四千个文件的误操作 —— 重量必须和后果相称。
      //   而底栏这句是每次有删除都会出现的常规提醒，用一个红框包住一行小字，
      //   每次都跳出来，三五次之后人就学会无视红框了。
      status.createDiv({
        cls: "mds-note mds-note-del",
        text: `会删掉${parts.join("、")}。删除前还会再问你一次。`,
      });
    }

    if (c.conflict) {
      status.createDiv({
        cls: "mds-note mds-note-conf",
        text: `还有 ${c.conflict} 个两边都改过的文件没定，这次会跳过它们。`,
      });
    }

    // ★ 被挡掉的文件必须说一句。
    //   不然用户扫一眼「本地 300 个」，可他明明有 28000 个文件，会以为同步坏了。
    this.renderSkippedHint(status);

    if (this.busy && this.progress) {
      const p = status.createDiv({ cls: "mds-progress" });
      const bar = p.createDiv({ cls: "mds-progress-bar" });
      const pct = this.progress.total ? (this.progress.done / this.progress.total) * 100 : 0;
      bar.style.width = pct.toFixed(1) + "%";
      p.createDiv({
        cls: "mds-progress-text",
        text: `${this.progress.done}/${this.progress.total}  ${this.progress.current || ""}`,
      });
    } else if (this.statusText) {
      status.createDiv({ cls: "mds-status", text: this.statusText });
    }
  }

  /**
   * 底部那句「有多少文件被规则挡掉了、为什么」。
   *
   * ★ 这个提示不是可选的锦上添花。用户 vault 里 28000 个文件，
   *   面板上只出现几百个 —— 不给解释，第一反应必然是「同步漏了」。
   *   说清楚「有 27000 个不是笔记（.pyc / node_modules / 大文件），
   *   按规则没列出来」，他才知道这是设定好的行为，不是故障。
   */
  renderSkippedHint(host) {
    const s = this.skipped;
    if (!s) return;
    const parts = [];
    const sum = (o) => (o ? (o.ext || 0) + (o.big || 0) + (o.excluded || 0) : 0);

    const lb = s.local || {};
    if (sum(lb)) {
      const bits = [];
      if (lb.ext) bits.push(`${lb.ext} 个类型不在名单里`);
      if (lb.big) bits.push(`${lb.big} 个超过 ${this.plugin.settings.maxFileMB} MB`);
      if (lb.excluded) bits.push(`${lb.excluded} 个在排除路径里`);
      parts.push(`电脑上跳过 ${sum(lb)} 个（${bits.join("，")}）`);
    }

    const rb = s.remote || {};
    if (sum(rb)) {
      const bits = [];
      if (rb.ext) bits.push(`${rb.ext} 个类型不在名单里`);
      if (rb.big) bits.push(`${rb.big} 个超过 ${this.plugin.settings.maxFileMB} MB`);
      if (rb.excluded) bits.push(`${rb.excluded} 个在排除路径里`);
      parts.push(`服务器上跳过 ${sum(rb)} 个（${bits.join("，")}）`);
    }

    if (!parts.length) return;
    host.createDiv({
      cls: "mds-skipped",
      text: parts.join("；") + "。这些不参与同步，要改规则去插件设置。",
    });
  }

  /** 供 plugin 回调刷新界面用。 */
  setData(items, statusText) {
    this.items = items;
    this.tree = buildTree(items);
    if (statusText) this.statusText = statusText;
    this.render();
  }

  setBusy(on, progress) {
    this.busy = on;
    this.progress = progress || null;
    // ★ 收尾时一并清掉 pulling（2026-12-14 深夜）。
    //   pulling 的作用是「还没清单的时候显示等待页」，
    //   拉完了这个标记就没意义了。如果不清，下一次
    //   打开面板时 tree 为 null 会又把等待页画出来，
    //   而实际上并没有任何请求在跑 —— 用户会永远卡在那里。
    if (!on) this.pulling = false;
    this.render();
  }
}

/**
 * 「⋯」弹出菜单：把批量选择、搜索、拉取清单、换本地目录、关闭都收在这里。
 *
 * ★ 为什么要一个菜单（2026-12-14 深夜）。
 *
 *   用户原话：
 *     「不够实用啊，你到底在干什么呀？主体是什么呢？
 *       其他东西是不是都是功能键？」
 *
 *   他说得对。面板的主体是**文件列表**，可是之前这一堆东西全摊在
 *   列表上面：全选框、搜索框、四个批量按钮、本地目录下拉、拉取清单、
 *   关闭 —— 七件工具把主体挤到只剩七行可见。
 *
 *   这些东西确实都要有（批量会选择真实有用），但它们**不是每次都用到**。
 *   所以收进一个菜单，需要的时候点一下，不需要的时候一键都看不见。
 *
 * ★ 为什么不用 Obsidian 的 Menu 类：
 *   那个是原生的右键菜单，样式不受插件控制，也没法放搜索框。
 *   这里自己画一个小浮层，用绝对定位挂在鼠标位置，点外面就关。
 */
class PanelMenu {
  constructor(panel) {
    this.panel = panel;
    this.el = null;
    this.onDocClick = null;
  }

  open(x, y) {
    this.close();
    const panel = this.panel;

    const el = document.createElement("div");
    el.className = "mds-menu";
    this.el = el;

    // ── 搜索
    const searchRow = el.createDiv({ cls: "mds-menu-search" });
    const input = searchRow.createEl("input", {
      cls: "mds-search",
      attr: { type: "search", placeholder: "搜文件名或路径…" },
    });
    input.value = panel.filter;
    // 输入即时生效，但菜单不关 —— 用户可能还要接着点批量按钮
    input.addEventListener("input", () => {
      panel.filter = input.value.trim();
      panel.render();
    });

    // ── 批量选择
    el.createDiv({ cls: "mds-menu-sep" });
    el.createDiv({ cls: "mds-menu-label", text: "会改动很多行" });
    const mk = (label, sub, fn, cls) => {
      const item = el.createDiv({ cls: "mds-menu-item" + (cls ? " " + cls : "") });
      const top = item.createDiv({ cls: "mds-menu-item-t", text: label });
      if (sub) item.createDiv({ cls: "mds-menu-item-s", text: sub });
      item.addEventListener("click", () => {
        fn();
        this.close();
      });
      return item;
    };

    // ★ 「全选」不在这里了（2026-12-14 深夜第二轮）。
    //   它已经在明处的按铮行上，两处都有只会让人猜「这两个是不是一回事」。
    //   菜单里只留**会一次改几千行**的那一档。
    //   —— 上面那个 label 也改成了「会改动很多行」，因为这就是它们的共同特征。
    mk("按建议方向", "只在电脑上的传上去、只在服务器上的收下来，冲突不动", () => {
      panel.bulkSet("recommended");
    }, "mds-menu-item-rec");
    mk("全部传上去", "会覆盖服务器上的同名文件", () => {
      panel.bulkSet("upload");
    });
    mk("全部收下来", "会覆盖这台电脑上的同名文件", () => {
      panel.bulkSet("download");
    });
    mk("都先不动", "清空所有选择，什么都不做", () => {
      for (const it of panel.items) it.action = "skip";
      panel.render();
    });

    // ── 清单与目录
    el.createDiv({ cls: "mds-menu-sep" });
    el.createDiv({ cls: "mds-menu-label", text: "设置" });
    mk("换本地目录", "指定这个仓库对应硬盘上哪一块", () => {
      const vaultName = panel.plugin.app.vault.getName();
      new FolderPickerModal(panel.plugin.app, {
        title: `「${vaultName}」里哪一块属于这个仓库？`,
        folders: panel.plugin.allFolders(),
        current: panel.plugin.isRootBound() ? "/" : panel.plugin.localRoot(),
        rootName: vaultName,
        onPick: (value) => panel.applyLocalRoot(value),
      }).open();
    });

    // ── 关闭
    if (panel.onRequestClose) {
      el.createDiv({ cls: "mds-menu-sep" });
      mk("关闭面板", "不会取消已经做的选择", () => panel.onRequestClose());
    }

    document.body.appendChild(el);

    // ── 定位：贴着鼠标，但别超出视口
    const pad = 8;
    const r = el.getBoundingClientRect();
    let left = x - r.width + 8; // 右对齐到按钮（「⋯」在右上角）
    let top = y + 6;
    if (left < pad) left = pad;
    if (left + r.width > window.innerWidth - pad) left = window.innerWidth - r.width - pad;
    if (top + r.height > window.innerHeight - pad) top = Math.max(pad, y - r.height - 6);
    el.style.left = left + "px";
    el.style.top = top + "px";

    input.focus();

    // ── 点外面 / 按 Esc 关掉。
    //   用 setTimeout 延迟挂载：这一次点击本身会立刻冒泡到 document，
    //   不延迟的话菜单刚开就被自己关掉。
    window.setTimeout(() => {
      this.onDocClick = (ev) => {
        if (!el.contains(ev.target)) this.close();
      };
      document.addEventListener("mousedown", this.onDocClick);
    }, 0);

    this.onKey = (ev) => {
      if (ev.key === "Escape") {
        // 只要有搜索词，Esc 先清搜索；没有才关菜单。
        // 这是搜索框的常见习惯，也避免误关。
        if (panel.filter) {
          panel.filter = "";
          input.value = "";
          panel.render();
          return;
        }
        this.close();
      }
    };
    document.addEventListener("keydown", this.onKey);
  }

  close() {
    if (this.onDocClick) {
      document.removeEventListener("mousedown", this.onDocClick);
      this.onDocClick = null;
    }
    if (this.onKey) {
      document.removeEventListener("keydown", this.onKey);
      this.onKey = null;
    }
    if (this.el && this.el.parentNode) this.el.parentNode.removeChild(this.el);
    this.el = null;
  }
}

/* ------------------------------------------------------------------ *
 * 弹窗外壳
 * ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ *
 * 弹窗外壳
 * ------------------------------------------------------------------ */

/**
 * 「选本地目录」的树形选择器（2026-12 加）。
 *
 * ★ 为什么必须换掉原生 <select>（用户原话：「本地目录不应该全部显示出来，
 *   可以用结构的那种选择方法」）：
 *   这个 vault 有 1300 多个目录，扁平列表展开后是**一列几十屏**：
 *     _agent / _agent/__pycache__ / _agent/历史 / _inbox / 1 / 1/历史 / ...
 *   每个子目录都单列一行，父目录和子目录看不出从属关系，
 *   想找「utm/MCSP1163 软件测试」得在几百行里肉眼扫描。
 *
 *   原生 select 做不到层级（<optgroup> 只能一层，且不可折叠、不可搜索）。
 *
 * ★ 三个设计取舍：
 *   1. **默认只展开一层**：先看到的是顶层那十几个目录，
 *      而不是一次性铺开 1300 行。想深入就点箭头。
 *   2. **顶部有搜索框**：目录名记得一半时直接敲字，
 *      它会同时匹配路径和末级名字（输「测试」能命中 MCSP1163 软件测试）。
 *   3. **点箭头 = 展开，点行 = 选中**：两个动作必须分开 ——
 *      用户想展开看看里面有什么，不代表他想绑这一层。
 */
class FolderPickerModal extends Modal {
  constructor(app, opts) {
    super(app);
    // { title, folders: string[], current: string, rootName, onPick(value) }
    this.opts = opts;
    this.filter = "";
    // ★ 展开集合。默认**全部折叠**（2026-12 定）。
    //
    //   本来想「默认展开第一层」，但第一层的数量本身就不受控：
    //   用户这个 vault 顶层有几十个目录（_agent / _inbox / 1 / …），
    //   全展开等于换一种方式的「铺满一屏」，只是从 1300 行变成 80 行，
    //   而且上下滚动的距离和层级关系反而更乱。
    //
    //   全部折叠时首屏就是干净的「目录名列表」，每个带 ▸ 和子目录数，
    //   用户一眼能扫完顶层，想进哪层点哪层 —— 这才是「结构化」的样子。
    this.expanded = new Set();
    // 如果当前选中项在深层，把它所有祖先都展开，否则用户看不见自己选了什么
    if (opts.current && opts.current !== "/" && opts.current !== "") {
      const parts = opts.current.split("/");
      let acc = "";
      for (const seg of parts.slice(0, -1)) {
        acc = acc ? acc + "/" + seg : seg;
        this.expanded.add(acc);
      }
    }
  }

  onOpen() {
    const { contentEl, titleEl } = this;
    // ★ setText 而不是直接赋值：Obsidian 主题对标题有样式，
    //   直接写 textContent 会丢掉 .modal-title 那一套排版。
    if (titleEl) titleEl.setText(this.opts.title || "选择本地目录");
    contentEl.addClass("mds-folderpick-modal");

    // ---- 搜索框 ----
    const searchWrap = contentEl.createDiv({ cls: "mds-fp-search" });
    const input = searchWrap.createEl("input", {
      cls: "mds-fp-input",
      attr: { type: "text", placeholder: "输入目录名筛选（回车选第一个）" },
    });
    input.addEventListener("input", () => {
      this.filter = input.value.trim();
      this.renderList(listEl);
    });

    // ---- 快捷项：未绑定 / 整个 vault ----
    const quick = contentEl.createDiv({ cls: "mds-fp-quick" });
    const mkQuick = (label, value, tip) => {
      const b = quick.createEl("button", { cls: "mds-fp-qbtn", text: label });
      if (value === this.opts.current) b.addClass("is-current");
      if (tip) b.setAttr("title", tip);
      b.addEventListener("click", () => this.pick(value));
      return b;
    };
    mkQuick("未绑定", "", "本地不参与比对，服务器上的文件会全部收到 _from-server 下");
    mkQuick(
      `整个 ${this.opts.rootName}（根目录）`,
      "/",
      "把整个 vault 都算作这个仓库的范围，服务器路径 = 本地路径"
    );

    // ---- 列表 ----
    const listEl = contentEl.createDiv({ cls: "mds-fp-list" });
    this.renderList(listEl);

    // 回车选第一个可见项
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const first = listEl.querySelector(".mds-fp-row");
        if (first && first.dataset && first.dataset.value !== undefined) {
          this.pick(first.dataset.value);
        }
      } else if (e.key === "Escape") {
        this.close();
      }
    });

    // 打开就聚焦搜索框，用户可以直接开始打字
    setTimeout(() => input.focus(), 0);
  }

  /**
   * 画列表。搜索时走「扁平命中表」，否则走「树形」。
   *
   * ★ 为什么搜索时不画树：命中项散落在树的不同深度，
   *   画树就得把所有祖先都展开 —— 屏幕上大半是没命中的兄弟目录，
   *   反而更难找。扁平命中表 + 完整路径，一眼就能看出是哪一个。
   */
  renderList(listEl) {
    listEl.empty();
    const q = this.filter.toLowerCase();
    const folders = this.opts.folders || [];

    if (q) {
      const hits = folders.filter((p) => p.toLowerCase().includes(q));
      if (!hits.length) {
        listEl.createDiv({ cls: "mds-fp-empty", text: "没有匹配的目录" });
        return;
      }
      // 命中数太多的先截断：这个 vault 里搜 "a" 能命中上千个，
      // 全画出来既慢又没法看。50 条足够，剩下的靠更精确的关键词。
      for (const p of hits.slice(0, 50)) {
        const row = listEl.createDiv({ cls: "mds-fp-row mds-fp-row-flat" });
        row.dataset.value = p;
        const segs = p.split("/");
        // 完整路径：父级淡色、末级加重，快速判断层级
        if (segs.length > 1) {
          row.createSpan({ cls: "mds-fp-parent", text: segs.slice(0, -1).join("/") + "/" });
        }
        row.createSpan({ cls: "mds-fp-name", text: segs[segs.length - 1] });
        if (p === this.opts.current) row.addClass("is-current");
        row.addEventListener("click", () => this.pick(p));
      }
      if (hits.length > 50) {
        listEl.createDiv({
          cls: "mds-fp-more",
          text: `还有 ${hits.length - 50} 个匹配，输入更精确的关键词试试`,
        });
      }
      return;
    }

    // ---- 树形视图 ----
    // 把扁平路径列表变成「父 → 子」的映射
    const children = new Map();
    for (const p of folders) {
      const idx = p.lastIndexOf("/");
      const parent = idx < 0 ? "" : p.slice(0, idx);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(p);
    }

    const drawLevel = (parent, depth) => {
      for (const p of children.get(parent) || []) {
        const name = p.slice(parent ? parent.length + 1 : 0);
        const kids = children.get(p) || [];
        const hasKids = kids.length > 0;
        const isOpen = this.expanded.has(p);

        const row = listEl.createDiv({ cls: "mds-fp-row" });
        row.dataset.value = p;
        row.style.paddingLeft = 6 + depth * 14 + "px";

        // 折叠箭头：没有子目录就占位（保持对齐），有才可点
        if (hasKids) {
          const arrow = row.createSpan({ cls: "mds-fp-arrow", text: isOpen ? "▾" : "▸" });
          arrow.addEventListener("click", (e) => {
            // ★ stopPropagation：否则点箭头也会触发整行的「选中」
            e.stopPropagation();
            if (isOpen) this.expanded.delete(p);
            else this.expanded.add(p);
            this.renderList(listEl);
          });
        } else {
          row.createSpan({ cls: "mds-fp-arrow mds-fp-arrow-none", text: "" });
        }

        row.createSpan({ cls: "mds-fp-name", text: name });
        if (hasKids) {
          row.createSpan({ cls: "mds-fp-count", text: String(kids.length) });
        }
        if (p === this.opts.current) row.addClass("is-current");

        row.addEventListener("click", () => this.pick(p));

        if (hasKids && isOpen) drawLevel(p, depth + 1);
      }
    };
    drawLevel("", 0);
  }

  pick(value) {
    this.close();
    if (this.opts.onPick) this.opts.onPick(value);
  }

  onClose() {
    this.contentEl.empty();
  }
}


/**
 * 把面板装进一个居中弹窗。
 *
 * ★ 为什么关掉就销毁、下次重新建：
 *   面板状态（选择、展开的目录）不值得跨次保留 —— 每次打开都应该是
 *   「重新拉一次清单、重新看一遍」的新开始。留着上次的选择反而危险：
 *   用户以为在操作当前数据，其实是一小时前那份。
 *   唯一要跨次保留的是 `vaultSlug`，那个在 settings 里，不在面板里。
 */
class SyncModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.panel = null;
  }

  onOpen() {
    const { contentEl, modalEl } = this;
    // 宽一点：路径很长，窄了到处是省略号
    modalEl.addClass("mds-modal");
    contentEl.empty();
    contentEl.addClass("mds-modal-body");

    this.panel = new SyncPanel(this.plugin, contentEl);
    this.panel.onRequestClose = () => this.close();
    this.plugin.panel = this.panel;
    this.panel.render();

    // ── 自动拉（2026-12-14 深夜）
    //
    // ★ 用户原话：「中间拉取就是等待一下就好了，然后自动拉取」。
    //
    //   三种情况分开处理，不能一个 if 盖掉：
    //     没 token         —— 什么都拉不了，界面自己会说「先登录」
    //     有 token 没仓库  —— 先拉仓库列表，让他选；选完 chooseVault 会自动拉清单
    //     有 token 有仓库  —— 直接拉清单
    if (!this.plugin.settings.token) return;

    if (!this.plugin.settings.vaultSlug) {
      // 预先拉一次总览（就是选仓库页要用的那份数据）。
      // 失败了也不要紧 —— 界面会给一个「没读到」+重试按钮。
      this.plugin.loadOverview().catch(() => {});
      return;
    }

    this.plugin.pullAndDiff(this.panel).catch(() => {});
  }

  onClose() {
    // ★ 只标记「界面已销毁」，不动正在跑的同步任务（2026-12）。
    //   以前这里把 this.panel 置 null 就完事了，但同步循环还攥着自己的
    //   panel 引用，下一轮 render() 照样往已经清空的容器里画 ——
    //   轻则报错，重则整串中断。现在给面板打个 destroyed 标记，
    //   render() 见到它就安静返回：**窗口关了，同步继续跑完**。
    if (this.panel) this.panel.destroyed = true;
    if (this.plugin.panel === this.panel) this.plugin.panel = null;
    this.panel = null;
    this.contentEl.empty();
  }
}

/* ------------------------------------------------------------------ *
 * 删除确认
 * ------------------------------------------------------------------ */

/**
 * 执行前的删除确认。
 *
 * ★ 为什么删除要单独弹一次，而上传下载不用：
 *   上传下载最坏是「白干一遍」，重来就是了；删除是「东西没了」。
 *   面板上的 ✕ 和 ↑↓ 挤在一起、只有 20px 宽，手一滑就是不可逆动作 ——
 *   所以执行前必须让人再看一眼具体是哪些文件、删在哪个仓库。
 *
 * ★ 为什么列全量而不是只说「3 个」：
 *   用户点 ✕ 的时候可能连着点错好几行。让他看见路径，才发现「这个不该删」。
 */
class DeleteConfirmModal extends Modal {
  constructor(app, opts) {
    super(app);
    this.opts = opts;
  }

  onOpen() {
    const { contentEl } = this;
    const { vaultName, remote, local, onConfirm } = this.opts;

    contentEl.createEl("h3", { text: "确认删除这些文件" });
    contentEl.createEl("p", {
      cls: "mds-confirm-lead",
      text: `下面是你在「${vaultName}」里标记要删的文件。点「确认删除」才会真的删。`,
    });

    const list = (title, paths, cls) => {
      if (!paths.length) return;
      contentEl.createEl("div", { cls: "mds-confirm-sub " + cls, text: title });
      const ul = contentEl.createEl("ul", { cls: "mds-confirm-list" });
      // 最多列 30 条：再多也不是看清楚，只是滚一屏数字
      for (const p of paths.slice(0, 30)) ul.createEl("li", { text: p });
      if (paths.length > 30) {
        ul.createEl("li", { cls: "mds-confirm-more", text: `…… 还有 ${paths.length - 30} 个` });
      }
    };

    list(`会从服务器上删掉（${remote.length} 个文件）`, remote, "mds-confirm-remote");
    list(`会从这台电脑上删掉（${local.length} 个文件）`, local, "mds-confirm-local");

    contentEl.createEl("p", {
      cls: "mds-confirm-note",
      text: "删错了还能找回：电脑上的会进 Obsidian 回收站，服务器上的可以在网页版回收站还原。",
    });

    const row = contentEl.createDiv({ cls: "mds-confirm-actions" });
    const cancel = row.createEl("button", { cls: "mds-btn", text: "不删了" });
    cancel.addEventListener("click", () => this.close());
    const ok = row.createEl("button", { cls: "mds-btn mds-btn-danger", text: "确认删除" });
    ok.addEventListener("click", () => {
      this.close();
      onConfirm();
    });
  }

  onClose() {
    this.contentEl.empty();
  }
}

/* ------------------------------------------------------------------ *
 * 设置页
 * ------------------------------------------------------------------ */

class SyncSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  /**
   * 设置页里的「仓库 → 本地目录」绑定表（2026-12 加）。
   *
   * ★ 为什么这里必须有（而不是「面板上能改就够了」）：
   *   面板上只能改**当前选中的那一个**仓库。用户手上有六七个仓库，
   *   要逐个绑一遍就得：打开面板 → 选仓库 → 拉清单 → 选目录 → 换下一个仓库。
   *   每一步都要等一次网络往返，而这件事本身跟网络毫无关系。
   *
   * ★ 目录选择用 FolderPickerModal（树形 + 搜索），不用原生下拉：
   *   1300 多个目录铺成一行行 option 是不可用的，这一点在面板和
   *   设置页是同一个问题，所以两处共用同一个选择器。
   */
  renderRepoBindings(containerEl) {
    containerEl.createEl("h3", { text: "仓库与本地目录" });

    const vaults = (this.plugin.vaults || []).slice();
    if (!vaults.length) {
      const tip = containerEl.createEl("div", {
        cls: "mds-set-empty",
        text: "还没有仓库列表。在面板上点一次「拉取清单」拿到仓库列表后，这里就会出现每个仓库的绑定项。",
      });
      tip.style.color = "var(--text-muted)";
      tip.style.fontSize = "12px";
      tip.style.marginBottom = "10px";
      return;
    }

    const vaultName = this.plugin.app && this.plugin.app.vault
      ? this.plugin.app.vault.getName()
      : "vault";

    for (const v of vaults) {
      const slug = v.slug;
      const rootMap = this.plugin.settings.vaultLocalRoots || {};
      const rawCur = typeof rootMap[slug] === "string" ? rootMap[slug] : "";
      // 取归一化后的值（"/" 原样、"utm/" → "utm"）
      const cur = rawCur === "/" ? "/" : rawCur.replace(/^\/+|\/+$/g, "");

      const desc =
        cur === "/"
          ? `绑定到整个 ${vaultName} 根目录，本地全部文件都参与比对`
          : cur
          ? `只比对「${cur}」里面的文件`
          : "未绑定：本地不参与比对，服务器上的文件会全部收到 _from-server 下";

      const st = new Setting(containerEl).setName(v.name || slug).setDesc(desc);

      // ---- 目录选择按钮 ----
      st.addButton((b) => {
        const label =
          cur === "/" ? `整个 ${vaultName}` : cur ? cur.split("/").pop() : "未绑定";
        b.setButtonText(label).setTooltip(
          cur === "/"
            ? `绑定到整个 ${vaultName} 根目录。点击更换。`
            : cur
            ? `当前绑定：${cur}。点击更换。`
            : "还没绑定本地目录。点击选择。"
        );
        b.onClick(() => {
          new FolderPickerModal(this.plugin.app, {
            title: `「${v.name || slug}」用 ${vaultName} 里哪一块？`,
            folders: this.plugin.allFolders(),
            current: cur,
            rootName: vaultName,
            onPick: async (value) => {
              const map =
                this.plugin.settings.vaultLocalRoots ||
                (this.plugin.settings.vaultLocalRoots = {});
              map[slug] = value;
              await this.plugin.saveSettings();

              // ★ 设置页改的是**任意**仓库，不一定是面板当前那个。
              //   只有改的正好是当前仓库时，面板里那份清单才作废。
              //   无脑清空会让「改了 A 仓库，回到面板发现当前 B 仓库的清单没了」。
              const panel = this.plugin.panel;
              if (panel && this.plugin.settings.vaultSlug === slug) {
                panel.tree = null;
                panel.items = [];
                panel.skipped = null;
                panel.statusText = "";
                panel.render();
              }
              // 重画设置页，让描述文字跟着新值走
              this.display();
            },
          }).open();
        });
      });

      // ---- 以哪边为准 ----
      st.addDropdown((d) => {
        const curPrim = this.plugin.vaultPrimaryOf(slug);
        d.addOption("auto", "⟷ 双向自动");
        d.addOption("remote", "← 以服务器为准");
        d.addOption("local", "→ 以电脑为准");
        d.setValue(curPrim);
        d.onChange(async (val) => {
          const map =
            this.plugin.settings.vaultPrimary || (this.plugin.settings.vaultPrimary = {});
          map[slug] = val;
          await this.plugin.saveSettings();
          if (this.plugin.panel) this.plugin.reapplyRecommended(this.plugin.panel);
        });
      });

      // 「以哪边为准」这个下拉光看说明猜不出来它在说什么，补个 tooltip。
      const sels = st.controlEl.querySelectorAll("select");
      if (sels[0]) {
        sels[0].setAttr(
          "title",
          "两边都有、内容不同时听谁的。\n" +
            "双向自动 = 哪边时间新用哪边；\n" +
            "以服务器为准 = 服务器上的笔记是主，本地改动不覆盖它；\n" +
            "以电脑为准 = 反过来。\n" +
            "只在一边有的文件不受这个影响（新文件总是照常传/收）。"
        );
      }
    }

    // ★ 单独给「未绑定」的仓库一句解释，因为它是这批仓库里最容易被误解的状态：
    //   用户看到 0 个本地文件，第一反应是「同步坏了」，而不是「我还没绑」。
    const unbound = vaults.filter((v) => {
      const m = this.plugin.settings.vaultLocalRoots || {};
      return !(typeof m[v.slug] === "string" && m[v.slug]);
    });
    if (unbound.length) {
      const note = containerEl.createEl("div", { cls: "mds-set-note" });
      note.style.marginTop = "6px";
      note.style.marginBottom = "10px";
      note.style.padding = "6px 9px";
      note.style.borderRadius = "5px";
      note.style.background = "var(--background-secondary)";
      note.style.fontSize = "12px";
      note.style.lineHeight = "1.7";
      note.createSpan({
        text: `${unbound.length} 个仓库还没绑定本地目录：`,
      });
      note.createSpan({
        cls: "mds-set-note-list",
        text: unbound.map((v) => v.name || v.slug).join("、"),
      });
      note.createEl("div", {
        text: "这些仓库第一次拉取时会把服务器上的文件全部收到 _from-server/<仓库名>/ 下，拉完自动绑上那个目录。",
      });
    }
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    // ★ 名字从 manifest 读，不写死（2026-12-14 提交社区目录前改）。
    //   写死会漂：manifest 里改成 "MD Sync" 之后，这里还写着「MD 同步」，
    //   用户在目录里看到的和装完看到的不是同一个名字。
    //   兜底 "MD Sync"：manifest 还没读到时不能把 h2 画成空的。
    containerEl.createEl("h2", { text: (this.plugin.manifest && this.plugin.manifest.name) || "MD Sync" });
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "对着 md.good-say.com 手动挑选文件同步。先拉清单比出差异，再勾选上传或下载。",
    });

    /* ---------------- 服务器 ---------------- */

    new Setting(containerEl)
      .setName("服务器地址")
      .setDesc("不带尾斜杠。整个插件只填这一次，换仓库不用改这栏。")
      .addText((t) => {
        t.setPlaceholder("https://md.good-say.com");
        t.setValue(this.plugin.settings.serverUrl || "");
        t.inputEl.style.width = "260px";
        t.onChange(async (v) => {
          this.plugin.settings.serverUrl = v.trim();
          await this.plugin.saveSettings();
        });
      });

    /* ---------------- 凭据 ---------------- */

    containerEl.createEl("h3", { text: "凭据" });

    const hasToken = !!(this.plugin.settings.token || "").trim();

    // 令牌是主路径，放最前面。密码换令牌只是「懒得去网页复制」时的备选。
    const tokenSetting = new Setting(containerEl)
      .setName("接入令牌")
      .setDesc(
        hasToken
          ? "已保存 " + maskToken(this.plugin.settings.token) + "。粘贴新令牌会直接替换。"
          : "去网页「账号设置 → 接入令牌」复制，粘贴到这里。"
      )
      .addText((t) => {
        t.setPlaceholder(hasToken ? "已保存，粘贴新令牌可替换" : "粘贴令牌");
        t.inputEl.style.width = "260px";
        // ★ 输入框保持空：这里绑的是 input 的实时值，
        //   如果把已保存的令牌预填进去，用户随手点一下、改了别的设置，
        //   就可能把打码后的串当成真令牌写回去（看着还在，其实已经坏了）。
        //   已保存的令牌在上一行的说明里以打码形式展示，够用户确认了。
        //
        // ★ 必须防抖：onChange 是「每敲一个字符」都触发。令牌有七八十位，
        //   不防抖的话每敲一下都 saveSettings + 重新 display()，
        //   而 display() 会重建整个设置页 —— 输入框当场失焦，
        //   粘贴到一半就被打断。
        let timer = null;
        t.onChange((v) => {
          const v2 = v.trim();
          if (!v2) return; // 清空不当成「删令牌」，删除走右边的按钮
          this.plugin.settings.token = v2;
          if (timer) clearTimeout(timer);
          timer = setTimeout(async () => {
            await this.plugin.saveSettings();
            try {
              await this.plugin.loadVaults();
            } catch (e) {
              new Notice("令牌已保存，但拉仓库列表失败：" + e.message, 8000);
            }
            // 拉完重绘一遍，把「仓库」那行的空状态提示换成真实列表；
            // 不然它还停在「先把上面的令牌填上」，用户以为粘贴没生效。
            this.display();
          }, 600);
        });
      });

    // 只有已保存令牌时才给「清除」按钮；没令牌时给一个空按钮只会让人以为坏了
    if (hasToken) {
      tokenSetting.addButton((b) =>
        b
          .setButtonText("清除")
          .setTooltip("清空已保存的令牌，已拉到的仓库列表一并作废")
          .onClick(async () => {
            this.plugin.settings.token = "";
            this.plugin.vaults = [];
            await this.plugin.saveSettings();
            new Notice("令牌已清除");
            this.display();
          })
      );
    }

    // 更省事的一条：填用户名密码，就地换一个令牌，不用去网页抄。
    const loginBox = containerEl.createDiv({ cls: "mds-login-box" });
    loginBox.createDiv({
      cls: "setting-item-description",
      text: "不想去网页复制？在这里填账号，就地换一个令牌（密码只发这一次，不落盘）。",
    });

    let uEl, pEl, pBtn;
    new Setting(loginBox)
      .setName("用户名")
      .setDesc("用来换令牌的账号，会记住；密码不留。")
      .addText((t) => {
        uEl = t;
        t.setPlaceholder("你的账号");
        t.setValue(this.plugin.settings.lastUsername || "");
        t.inputEl.style.width = "200px";
      });
    new Setting(loginBox)
      .setName("密码")
      // ★ 先 addText 再 addButton：Obsidian 的 control 区按添加顺序从左到右排，
      //   反过来的话按钮会跑到输入框左边，和「密码 [••••] [换取]」的直觉相反。
      .addText((t) => {
        pEl = t;
        t.inputEl.type = "password";
        t.inputEl.style.width = "200px";
      })
      .addButton((b) => {
        pBtn = b;
        b.setButtonText("换取令牌").onClick(async () => {
          const user = uEl.getValue().trim();
          const pass = pEl.getValue();
          if (!user || !pass) {
            new Notice("用户名和密码都要填");
            return;
          }
          pBtn.setDisabled(true);
          pBtn.setButtonText("换取中…");
          try {
            const r = await this.plugin.client().login(user, pass);
            this.plugin.settings.token = r.token;
            this.plugin.settings.lastUsername = user;
            await this.plugin.saveSettings();
            pEl.setValue("");
            new Notice("令牌已换取并保存");
            await this.plugin.loadVaults().catch(() => {});
            this.display();
          } catch (e) {
            new Notice("换取失败：" + e.message, 8000);
            pBtn.setDisabled(false);
            pBtn.setButtonText("换取令牌");
          }
        });
      });

    new Setting(containerEl)
      .setName("测试连接")
      .setDesc("用当前令牌问一下服务器：能不能连上、能访问哪些仓库。")
      .addButton((b) =>
        b.setButtonText("测试").onClick(async () => {
          try {
            const r = await this.plugin.client().whoami();
            const names = (r.vaults || []).map((v) => v.name);
            new Notice(
              `连接正常：${r.username}` +
                (names.length ? "\n可访问 " + names.length + " 个仓库：" + names.join("、") : "\n账号下没有可用仓库"),
              8000
            );
            await this.plugin.loadVaults();
            this.display();
          } catch (e) {
            new Notice("连接失败：" + e.message, 8000);
          }
        })
      );

    /* ---------------- 仓库 ---------------- */

    containerEl.createEl("h3", { text: "同步哪个仓库" });

    const vaultSetting = new Setting(containerEl)
      .setName("仓库")
      .setDesc(
        hasToken
          ? "从你有权限的仓库里选一个。列表是问服务器拿的，不用自己填任何编号。"
          : "先填上面的令牌，回来这里就能选了。"
      );

    // ★ 不给用户手填 slug 的输入框：
    //   用户心里的概念是「我的仓库叫工作笔记」，不是 `vault-2`。
    //   让他去网页抄一串标识，等于把服务端的内部命名漏到界面上，
    //   而且抄错一个字符就是 400/404，还得回来问「我填的对不对」。
    //   这里直接把他有权限的仓库列成下拉，选名字就行。
    let vaultSelect = null;

    const paintVaults = () => {
      const cur = this.plugin.settings.vaultSlug;
      const list = this.plugin.vaults || [];
      if (!vaultSelect) {
        vaultSetting.addDropdown((d) => {
          vaultSelect = d;
          d.onChange(async (v) => {
            if (!v) return;
            this.plugin.settings.vaultSlug = v;
            await this.plugin.saveSettings();
          });
        });
      }
      const d = vaultSelect;
      d.selectEl.empty();
      if (!list.length) {
        // 空态话说清楚：是「还没拉」还是「拉过但一个都没有」
        d.addOption("", hasToken ? "还没拿到列表，点右边刷新" : "先把上面的令牌填上");
        d.setValue("");
        d.selectEl.disabled = true;
        return;
      }
      d.selectEl.disabled = false;
      for (const v of list) {
        // 只显示名字。权限差异用后缀标出来，不用 slug。
        d.addOption(v.slug, v.can_write === false ? v.name + "（只读）" : v.name);
      }
      d.setValue(list.some((v) => v.slug === cur) ? cur : list[0].slug);
    };

    vaultSetting.addButton((b) =>
      b
        .setButtonText("刷新")
        .setTooltip("用当前令牌重新拉一次可访问的仓库列表")
        .onClick(async () => {
          try {
            await this.plugin.loadVaults();
            paintVaults();
          } catch (e) {
            new Notice("拉取仓库列表失败：" + e.message, 8000);
          }
        })
    );

    paintVaults();
    // 设置页一打开就静默拉一次，省得用户还得先点「刷新」
    if (hasToken && !(this.plugin.vaults || []).length) {
      this.plugin
        .loadVaults()
        .then(() => paintVaults())
        .catch(() => {});
    }

    containerEl.createEl("h3", { text: "同步哪些文件" });

    // 后缀白名单放最前 —— 这一条筛掉的量最大，先讲它
    const extSetting = new Setting(containerEl)
      .setName("只同步这些类型")
      .setDesc(
        "一行一个后缀，也可以逗号隔开。不在名单里的文件不会出现在面板上，也不会上传。留空 = 全都同步。" +
          "代码目录（Django 静态资源、WordPress 主题、node_modules 这些）已经在下面的排除规则里挡掉了，" +
          "所以留着 .js / .css 不会把项目源码一起拖进来。"
      )
      .addTextArea((t) => {
        t.setValue(this.plugin.settings.textExtensions || "");
        t.inputEl.rows = 5;
        t.inputEl.style.width = "320px";
        t.setPlaceholder(".md\n.canvas\n.pdf");
        let timer = null;
        t.onChange((v) => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(async () => {
            this.plugin.settings.textExtensions = v;
            await this.plugin.saveSettings();
          }, 500);
        });
      });
    extSetting.settingEl.addClass("mds-setting-wide");

    new Setting(containerEl)
      .setName("单个文件最大")
      .setDesc(
        "超过这个大小的文件直接不显示（单位 MB）。默认 200 —— 足够装下带大量图片的 HTML 导出稿，又能挡住数据库文件、镜像包这类东西。"
      )
      .addText((t) => {
        t.inputEl.type = "number";
        t.inputEl.min = "0";
        t.inputEl.style.width = "80px";
        t.setValue(String(this.plugin.settings.maxFileMB ?? DEFAULT_SETTINGS.maxFileMB));
        t.onChange(async (v) => {
          const n = Math.max(0, Number(v) || 0);
          this.plugin.settings.maxFileMB = n;
          await this.plugin.saveSettings();
        });
      })
      .addButton((b) =>
        b
          .setButtonText("不限")
          .setTooltip("设成 0 —— 大文件也会显示出来")
          .onClick(async () => {
            this.plugin.settings.maxFileMB = 0;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    containerEl.createEl("h3", { text: "排除规则" });
    const exclSetting = new Setting(containerEl)
      .setName("不同步的路径")
      .setDesc("一行一条，支持 * 和 **。这些目录既不上传也不下载 —— 尤其是 .obsidian，里面有每台机器各不相同的界面布局。")
      .addTextArea((t) => {
        t.setValue(this.plugin.settings.excludePatterns);
        t.inputEl.rows = 7;
        t.inputEl.style.width = "320px";
        let timer = null;
        t.onChange((v) => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(async () => {
            this.plugin.settings.excludePatterns = v;
            await this.plugin.saveSettings();
          }, 500);
        });
      });
    // ★ 不把 textarea 撑成 100% 宽：设置项是「左边标题、右边控件」的两列结构，
    //   撑满会把标题挤没。320px 跟其它输入框对齐，够看清七行规则。
    exclSetting.settingEl.addClass("mds-setting-wide");

    // 老用户的 excludePatterns 存在磁盘上是旧的那几行，新默认值不会自动补进去。
    // 给一个按钮让他们一键补全 —— 比让他们自己抄二十行规则靠谱。
    exclSetting.addButton((b) =>
      b
        .setButtonText("恢复推荐")
        .setTooltip("补上对 node_modules、__pycache__、编译产物、数据库文件的排除规则")
        .onClick(async () => {
          this.plugin.settings.excludePatterns = DEFAULT_SETTINGS.excludePatterns;
          await this.plugin.saveSettings();
          new Notice("已恢复推荐的排除规则（你可能需要重新加自己的规则）");
          this.display();
        })
    );

    containerEl.createEl("h3", { text: "自动同步" });
    new Setting(containerEl)
      .setName("启动时检查一次")
      .setDesc("打开 vault 时自动拉清单、比出差异（不会自动传，只是把差异摆出来）")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.autoCheckOnStartup).onChange(async (v) => {
          this.plugin.settings.autoCheckOnStartup = v;
          await this.plugin.saveSettings();
        })
      );

    this.renderRepoBindings(containerEl);

    new Setting(containerEl)
      .setName("定时同步（分钟）")
      .setDesc("0 = 关闭。定时同步会自动执行非冲突项，冲突项一律留给你手动处理。")
      .addText((t) =>
        t
          .setPlaceholder("0")
          .setValue(String(this.plugin.settings.autoSyncMinutes || 0))
          .onChange(async (v) => {
            const n = Math.max(0, parseInt(v, 10) || 0);
            this.plugin.settings.autoSyncMinutes = n;
            await this.plugin.saveSettings();
            this.plugin.reschedule();
          })
      );

    containerEl.createEl("p", {
      cls: "setting-item-description",
      text:
        "上次同步：" +
        // ★ 按仓库显示，不能用全局值（2026-12 修）：
        //   面板上写着「上次同步 3 分钟前」，但那是**别的仓库**同步的时间，
        //   用户会以为这个仓库刚同步过，从而放心地不去检查冲突。
        (this.plugin.lastSyncOf(this.plugin.settings.vaultSlug)
          ? fmtTime(this.plugin.lastSyncOf(this.plugin.settings.vaultSlug))
          : "从未"),
    });
  }
}

/* ------------------------------------------------------------------ *
 * 插件主体
 * ------------------------------------------------------------------ */

class MDSyncPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.vaults = [];
    this.timerId = null;
    // 当前打开着的面板（弹窗关掉后置 null）。后台任务先看它还在不在。
    this.panel = null;

    // 仓库总览表的数据（/api/overview）。三个字段都是给 renderVaultTable 读的：
    //   overview        —— 数组，null 表示还没拿到
    //   overviewUser    —— 我自己的用户名，用来把「我」和别人区分开
    //   overviewLoading —— 正在请求中，占位文案要显示成「读取中」而不是「没加载」
    this.overview = null;
    this.overviewUser = "";
    this.overviewLoading = false;

    this.addRibbonIcon("refresh-cw", "MD 同步", () => this.openPanel());

    this.addCommand({
      id: "open-sync-panel",
      name: "打开同步面板",
      callback: () => this.openPanel(),
    });
    this.addCommand({
      id: "pull-and-diff",
      name: "拉取清单并比对",
      callback: async () => {
        const panel = await this.openPanel();
        if (panel) await this.pullAndDiff(panel);
      },
    });

    this.addSettingTab(new SyncSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(async () => {
      if (this.settings.token) {
        this.loadVaults().catch(() => {});
        // 仓库总览和 whoami 并行拉：两者互不依赖，串起来等于白等一个 RTT。
        this.loadOverview().catch(() => {});
      }
      this.reschedule();
      if (this.settings.autoCheckOnStartup) {
        // 等界面稳定再跑，避免和 Obsidian 自己的启动加载抢资源
        window.setTimeout(() => {
          const panel = this.panel;
          if (panel) this.pullAndDiff(panel).catch(() => {});
        }, 3000);
      }
    });
  }

  onunload() {
    if (this.timerId) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  client() {
    return new SyncClient(this.settings);
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  /**
   * 拉一次「全部仓库总览」，供面板头部的表格用。
   *
   * ★ 失败不能把界面搞坏（2026-12-14）：
   *   这个方法跑在上层是 fire-and-forget（`.catch(() => {})`）的地方，
   *   一旦它抛出去，整条 pullAndDiff 就被带走，用户看到的是「同步失败」——
   *   但其实只是「仓库列表没读出来」，同步本身没问题。
   *   所以这里吞掉异常，只把 overview 置 null，让表格显示占位行。
   *
   * ★ 为什么要静默重绘面板：overview 回来时表格可能已经画好了（先显示占位），
   *   不重绘就一直停在「正在读取」。
   */
  async loadOverview() {
    if (!this.settings.token) return;
    this.overviewLoading = true;
    const panel = this.panel;
    if (panel) panel.render();
    try {
      const r = await this.client().overview();
      this.overview = r.vaults || [];
      this.overviewUser = r.username || "";
      // ★ 总览里带的名字比 whoami 更全（含文件数），顺手对齐 vaults 的名字，
      //   免得一处显示「工作笔记」、另一处显示 slug。
      if (this.overview.length) {
        this.vaults = this.overview.map((v) => ({
          slug: v.slug,
          name: v.name,
          role: v.role,
          can_write: v.can_write,
        }));
      }
    } catch (e) {
      this.overview = null;
    } finally {
      this.overviewLoading = false;
      const p2 = this.panel;
      if (p2) p2.render();
    }
  }

  async loadVaults() {
    try {
      const r = await this.client().whoami();
      this.vaults = r.vaults || [];

      // ★ 只有「从没选过仓库」时才自动挑第一个。
      //   以前不管三七二十一都往 vaults[0] 上改，结果是：配置里写的是 A、
      //   界面上还显示 A，但实际拉的是 B —— 用户根本没法从界面上看出去了哪。
      //   现在：选过就不动；选过的那个消失了，就保留原值让上面显示「（找不到）」，
      //   由用户自己重新选。换仓库这种事不能替用户决定。
      if (this.vaults.length && !this.settings.vaultSlug) {
        this.settings.vaultSlug = this.vaults[0].slug;
        await this.saveSettings();
      }
    } catch (e) {
      this.vaults = [];
      throw e;
    }
    const panel = this.panel;
    if (panel) panel.render();
  }

  /**
   * 打开同步面板（弹窗）。已经开着就直接把它提到前面。
   *
   * 返回 SyncPanel，方便调用方接着往上挂动作（比如「拉取清单并比对」）。
   */
  async openPanel() {
    if (this.panel) {
      // 已开着：不重建（重建会丢掉用户已经勾好的选择），只确保它在最上层
      const modal = this.panel.containerEl.closest(".modal");
      if (modal) modal.addClass("mds-modal-front");
      return this.panel;
    }
    new SyncModal(this.app, this).open();
    // open() 是同步的，onOpen 里已经把 this.panel 建好了
    return this.panel;
  }


  /** 当前仓库能不能写。查不到就当能写（别因为接口少个字段就把人锁死）。 */
  canWriteCurrent() {
    const v = this.vaults.find((x) => x.slug === this.settings.vaultSlug);
    return !v || v.can_write !== false;
  }

  /** slug → 给人看的仓库名。查不到就退回 slug（总比空白好）。 */
  vaultName(slug) {
    const v = this.vaults.find((x) => x.slug === slug);
    return v ? v.name : slug;
  }

  /**
   * 扫描本地 vault，产出和远端一致的条目形状。
   *
   * 被挡掉的文件不返回，同时把「挡了多少、为什么」记在 this.lastSkipped 上，
   * 面板底部据此说一句，免得用户以为文件丢了。
   */
  /**
   * 当前仓库绑定的本地根目录（vault 相对路径，空字符串 = 整个 vault）。
   *
   * ★ 只有一个真源：settings.vaultLocalRoots[当前 slug]。
   *   下拉框的选中项、扫描范围、上传下载的路径换算，全部从这里取。
   *   任何一处走了别的来源，就会出现「下拉显示 A、实际扫 B」。
   */
  /**
   * vault 里所有目录的路径，按中文习惯排好序（2026-12 加）。
   *
   * ★ 为什么收在这里，而不是面板和设置页各写一份：
   *   两处都要「本地目录」的下拉。各自遍历迟早会漂 ——
   *   比如一处跳过隐藏目录、另一处没跳，用户就会发现「面板里能选的目录
   *   在设置页里找不到」，然后怀疑自己看错。
   *
   * ★ 返回 [] 而不是抛异常：
   *   拿到 app 的时机可能早于 workspace 就绪（插件 onload 早期、
   *   设置页被外部代码过早打开）。这时「没有目录」是诚实的答案 ——
   *   下拉里只剩「未绑定 / 整个 vault」，用户不会因此丢配置。
   */
  allFolders() {
    const app = this.app;
    const vault = app && app.vault;
    if (!vault || typeof vault.getRoot !== "function") return [];

    const dirs = [];
    const walk = (folder) => {
      for (const child of folder.children || []) {
        // 有 children 才是文件夹（TFile 没有这个属性）
        if (child.children) {
          dirs.push(child.path);
          walk(child);
        }
      }
    };
    const root = vault.getRoot();
    if (root) walk(root);
    dirs.sort((a, b) => a.localeCompare(b, "zh"));
    return dirs;
  }

  localRoot() {
    const slug = this.settings.vaultSlug;
    const map = this.settings.vaultLocalRoots || {};
    const root = map[slug];
    if (typeof root !== "string") return "";

    // ★ 哨兵值 "/" = 绑到 vault 根，必须**原样返回**（2026-12 修）。
    //   下面那行归一化会把 "/" 剥成 ""，于是「绑了根目录」和「没绑定」
    //   又变成同一个值 —— 正是我要消除的那个歧义，绕一圈又回来了。
    //   这里必须提前拦住。
    if (root === "/") return "/";

    // 归一化：去掉首尾斜杠，避免 "utm/" 和 "utm" 被当成两个目录
    return root.replace(/^\/+|\/+$/g, "");
  }

  /**
   * 这个仓库绑的是不是「整个 vault 根」（2026-12 加）。
   *
   * ★ 为什么单独给一个判定，而不是到处写 `root === "/"`：
   *   "绑了根目录" 和 "没绑定" 都会让「本地路径 → 配对键」变成原样返回，
   *   但前者的语义是「本地全部参与」，后者是「本地一个都不参与」。
   *   这两种情况调用方必须分清楚，否则会出现「绑了根目录却扫不到任何文件」。
   */
  isRootBound() {
    return this.settings && this.localRoot() === "/";
  }

  /**
   * 重算「建议方向」，但保留用户手动做过的决定。
   *
   * ★ 怎么区分「建议」和「手动」：靠 action 是否等于按当前状态算出的建议值。
   *   改了主从之后，旧的建议值可能和新的不一样了 ——
   *   那些「和旧建议一致」的行就是用户没碰过的，可以跟着新规则走。
   *   而那些「和旧建议不一致」的行，说明用户特意改过，必须留着。
   *
   *   ★ 这里的比较基准是 defaultAction 的**新**结果，所以要先算新值。
   *     判断顺序：如果一行现在的 action 在旧规则下等于建议值，它就是「没被碰过」。
   *     但旧规则已经不可得了（配置已经改了）—— 所以换个角度看：
   *     只重算那些「不是 skip 且不是 delete」的行，并且只在它当前 action
   *     恰好等于「旧建议」时才改。旧建议我们拿不到，
   *     于是退一步：只改动 state 为 localNewer/remoteNewer 的行，
   *     因为只有这两类会受主从影响。onlyLocal/onlyRemote 的建议方向是固定的，
   *     用户如果把它们改成 skip 也会被我们覆盖 —— 那不行。
   *
   * ★ 于是最终策略：**只重算仍然处于建议方向的行**，
   *   而「建议方向」用主从无关的那套（onlyLocal→upload / onlyRemote→download）
   *   加上受主从影响的那套一起算。用户在行上点过的，action 会变成
   *   upload/download/skip 中另一个值，就不匹配了，自然保留。
   */
  reapplyRecommended(panel) {
    panel = panel || this.panel;
    if (!panel || !panel.items) return;
    for (const it of panel.items) {
      if (it.state === "conflict" || it.state === "same") continue;
      if (it.action === "delete") continue; // 删除永远是手动的
      const want = this.defaultAction(it);
      // onlyLocal / onlyRemote 的建议方向与主从无关，用户若改过就不动；
      // localNewer / remoteNewer 才是主从会影响的那批，直接按新规则更新。
      if (it.state === "localNewer" || it.state === "remoteNewer") {
        // 用户把这些行设成 skip 表示「这个先别动」，尊重它
        if (it.action !== "skip") it.action = want;
      }
    }
  }

  /**
   * 这个仓库以哪边为准："auto" | "remote" | "local"。
   *
   * ★ 非法值一律当 auto，不做「猜用户想选哪个」：
   *   配置被手改坏了、或者旧版本留下的脏数据，退回最保守的自动判断，
   *   至少行为是可预期的；猜成 "remote" 会在用户没注意时把本地改动冲掉。
   */
  vaultPrimaryOf(slug) {
    const map = this.settings.vaultPrimary || {};
    const v = map[slug];
    return v === "remote" || v === "local" ? v : "auto";
  }

  /**
   * 这个仓库上次同步完成的时间（2026-12-12 加，取代全局 lastSyncAt）。
   *
   * ★ 读的顺序：按仓库的那条 → 老的全局值兜底 → 0（= 从没同步过）。
   *
   *   老用户升级时 lastSyncAtBySlug 是空的，但 lastSyncAt 有值。
   *   如果这里直接返回 0，「从没同步过」会让所有文件都变成
   *   「两边都可能改过」→ 满屏冲突。用旧值兜底至少保持他们原来的行为，
   *   下次同步完成后就自动切到按仓库存了。
   */
  lastSyncOf(slug) {
    const map = this.settings.lastSyncAtBySlug || {};
    const v = map[slug];
    if (typeof v === "number" && v > 0) return v;
    // 升级兼容：老配置只有一个全局值
    return Number(this.settings.lastSyncAt) || 0;
  }

  /**
   * 记下这个仓库的同步完成时间。
   *
   * ★ 必须传具体时间戳进来，不在这里调 Date.now()：
   *   一次同步可能跑几分钟，如果每个文件同步完都取一次 now()，
   *   那么「同步期间别人改的文件」会被误判成「已经同步过了」而漏掉。
   *   调用方在循环开始前取一次时间，全程共用一个。
   */
  markSynced(slug, ts) {
    if (!this.settings.lastSyncAtBySlug) this.settings.lastSyncAtBySlug = {};
    this.settings.lastSyncAtBySlug[slug] = ts;
    // 老字段保留原值不动：万一用户回退到旧版本，它还有东西可读。
  }

  /**
   * 这个仓库「我确认过的服务器 etag」表（配对键 → etag）。
   *
   * ★ 返回的是**内部对象的引用**，调用方直接往上写即可 ——
   *   每次都拷一份几千条的表纯属浪费，而这里也不存在并发写。
   */
  etagMapOf(slug) {
    if (!this.settings.syncedEtagBySlug) this.settings.syncedEtagBySlug = {};
    const m = this.settings.syncedEtagBySlug;
    if (!m[slug] || typeof m[slug] !== "object") m[slug] = {};
    return m[slug];
  }

  /**
   * 本地真实路径 → **配对键**（= 服务器上的路径形状）。
   *
   * 注意它只算「怎么配对」，**不改动任何真实路径**。
   * 本地文件还在原地原样躺着，服务器那边也原样不动，两边各留各的路径，
   * 只在比对时用一个共同的 key 认亲。这正是用户的要求：
   *   「本地的不要去变……服务器上面也不要去变」。
   *
   *   root = "utm/MCSP1163 软件测试"
   *   "utm/MCSP1163 软件测试/Meeting 1/a.md"  →  "Meeting 1/a.md"（仅作 key）
   *
   * 返回 null = 这个文件不属于当前仓库的范围，别管它。
   */
  toRemotePath(localPath) {
    const root = this.localRoot();

    // ★ 绑的是 vault 根：本地路径原样就是服务器路径（2026-12 加）。
    //   必须单独处理，因为下面 `prefix = root + "/"` 在 root === "/" 时
    //   会算出 "//"，`localPath.startsWith("//")` 永远为 false ——
    //   结果是「绑了根目录，却一个文件都匹配不上」，
    //   界面显示「本地 0 个 / 1200 个只在服务器上」，看着像绑定没生效。
    if (root === "/") return localPath || null;

    if (!root) return null; // 未绑定：本地不参与（见 collectLocal 的注释）
    if (localPath === root) return null; // 根目录本身不是文件
    const prefix = root + "/";
    if (!localPath.startsWith(prefix)) return null;
    return localPath.slice(prefix.length);
  }

  /**
   * 服务器路径 → 本地真实路径。`toRemotePath` 的逆运算。
   *
   * ★ 上传、下载、删除**全部**要经过它，不能只用 it.path：
   *   it.path 是剥过前缀的服务器路径（"Meeting 1/a.md"）。
   *   拿它去 getAbstractFileByPath，在绑了根目录的仓库里必然找不到文件，
   *   于是下载会写到 vault 根上、上传会报「本地文件不见了」。
   *   这个 bug 只会在绑定后才出现，不预先处理就是留给用户踩。
   */
  /**
   * 服务器路径 → 本地真实路径。
   *
   * 已绑定：`<绑定目录>/<服务器路径>`
   * 未绑定：`_from-server/<仓库名>/<服务器路径>`
   *
   * ★ 未绑定这条是用户明确要求的：「服务器上面的仓库如果要没有绑定的，
   *   就可以直接全部拉下来放到本地」。所以未绑定不是「什么都不能做」，
   *   而是「能拉、只是落点由代码统一安排」。
   */
  toLocalPath(remotePath) {
    const root = this.localRoot();

    // ★ 绑的是 vault 根：服务器路径原样落到本地（2026-12 加）。
    //   不能走下面 `root + "/" + remotePath`，否则会拼出 "//a.md"，
    //   vault 里没有这个路径，createBinary 会建出一个空名目录或直接失败。
    if (root === "/") return remotePath;

    if (root) return root + "/" + remotePath;
    return this.unboundDropRoot(this.settings.vaultSlug) + "/" + remotePath;
  }

  /**
   * 一个仓库「拉到本地」的落点目录：`_from-server/<仓库名>/`。
   *
   * ★ 为什么未绑定的仓库要落在一个统一目录下（2026-12 用户选定）：
   *   未绑定 = 本地还没有这块内容，凭空落一堆目录到 vault 根上，
   *   会和用户现有的目录混在一起，事后根本分不清哪些是拉来的、
   *   哪些是自己写的，想挪走都无从下手。
   *
   *   统一收在一个 `_from-server/` 下，好处是三条：
   *     ① 一眼看出「这些是服务器拉下来的」
   *     ② 多个未绑定仓库互不干扰（每个一个子目录）
   *     ③ 不会和现有目录重名 —— 万一重名也是在这个壳里重名，不污染根目录
   *
   * ★ 用仓库名而不是 slug：slug 是 `team`、`5`、`team-fe38` 这种内部标识，
   *   落到本地目录名上没法看。「软件测试」才是人认得的。
   *   重名风险由 vault 自己的目录唯一性兜底（同名就合并，但壳目录隔离了影响范围）。
   *
   * ★ 名字要消毒：仓库名里可能有 `/`、`:`、`\` 这类在文件系统里非法的字符，
   *   直接当目录名会创建失败（或者在某些平台上建出诡异的东西）。
   */
  unboundDropRoot(slug) {
    const FALLBACK = "未命名仓库";
    let name = (this.vaultName(slug) || slug || "").trim();
    // 去掉路径非法字符，换成下划线；连续空白压成一个
    name = name.replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim();
    // 处理 "." / ".." 这种危险目录名
    if (!name || name === "." || name === "..") name = FALLBACK;
    return "_from-server/" + name;
  }


  collectLocal() {
    const rules = compileExcludes(this.settings.excludePatterns);
    const out = [];
    const skipped = { ext: 0, big: 0, excluded: 0 };
    const root = this.localRoot();

    // ★ 未绑定的仓库：本地一个文件都不参与比对（2026-12）。
    //
    //   用户原话：「服务器上面的仓库如果要没有绑定的，就可以直接全部拉下来放到本地」。
    //
    //   为什么必须空手比：没绑定时「本地哪一块对应这个仓库」是未知的 ——
    //   我们根本不知道本地哪些文件和这个仓库有关。
    //   如果硬拿整个 vault 去比，结论会是一句「28373 个只在电脑上」。
    //   那不是「未绑定」，那是一个巨大的错误答案：
    //   用户看一眼就不敢动了，而真正该做的事（把服务器那些文件拉下来）
    //   反而被埋在几千行「只在电脑上」里找不着。
    //
    //   空手比的结果很干净：每一条服务器文件都是 onlyRemote，
    //   默认动作就是 download，点一次「收下来」整个仓库完整落到本地。
    if (!root) {
      this.lastSkipped = skipped;
      this.lastRoot = "";
      return out;
    }

    for (const file of this.app.vault.getFiles()) {
      const localPath = file.path;

      // 只看这个目录下的文件，范围外直接跳过 —— 这是「只显示那个仓库」的关键。
      // 放在规则判断之前，是因为这部分文件不属于「被规则挡掉」，
      // 不该计进 skipped 的任何一个格子，否则底部统计会虚高。
      const key = this.toRemotePath(localPath);
      if (key === null) continue;

      const size = file.stat.size;
      const reason = filterReason(key, size, this.settings, rules);
      if (reason) {
        skipped[reason]++;
        continue;
      }
      out.push({
        // ★ path 是**配对键**（服务器视角），不是本地真实路径。
        //   两个字段分工明确：
        //     path      → 和服务器 tree 的项目配对、界面上显示/搜索/排序
        //     localPath → 真正读写磁盘时用的路径（原样，不做任何改写）
        //   ★ 早先的版本只有 path 一个字段，且被塞成了剥离后的服务器视角路径，
        //     于是上传/下载都要靠 toLocalPath 反推 —— 多一层反推就多一个出错点，
        //     而且「把本地路径改掉」这件事和用户的要求是矛盾的。
        //     现在真实路径原样存着，谁都不用推。
        path: key,
        localPath,
        // ★ 这里必须用字节 size，不能用字符长度：中文笔记两者差好几倍，
        //   拿字符串长度去和服务端的 st_size 比，每个中文文件都会被判成「变了」。
        size,
        mtime: Math.floor(file.stat.mtime / 1000),
        file,
      });
    }
    this.lastSkipped = skipped;
    this.lastRoot = root;
    return out;
  }

  /**
   * 核对「大小相同、时间不同」的条目到底是不是同一份内容。
   *
   * 详见 pullAndDiff 里的调用说明。这里只说实现上的三个取舍：
   *
   * ① **只核对还没记账的**。记过账的条目 computeDiff 已经判成 same 了，
   *    根本不会以 remoteNewer/localNewer 的形式出现在 items 里。
   *
   * ② **只核对文本类**。二进制大文件为了判断「一不一样」全下下来不划算，
   *    而且它们几乎不会出现「字节数相同、内容不同」。
   *    textExtensions 是用户自己配的那份白名单，正好拿来当判据。
   *
   * ③ **限定条数**。第一次跑可能有几千条要核对，全做会让「拉清单」
   *    变成一次几分钟的下载。设个上限，剩下的留给下次 ——
   *    每次拉清单消化一批，几次之后这条线就干净了，之后再也不需要核对。
   *    用户看到的是「待收」数量一次比一次少，而不是转圈几分钟。
   */
  async verifySameSizeItems(items, remoteFiles) {
    const LIMIT = 200;
    const slug = this.settings.vaultSlug;
    const em = this.etagMapOf(slug);

    // 远端清单做成 map，方便按 key 取 etag
    const rmap = new Map();
    for (const f of remoteFiles) rmap.set(f.path, f);

    const textExt = String(this.settings.textExtensions || "")
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((x) => x.toLowerCase().replace(/^\./, ""));

    const isText = (p) => {
      const i = p.lastIndexOf(".");
      if (i < 0) return true; // 没扩展名的（README、LICENSE 之类）当文本
      const ext = p.slice(i + 1).toLowerCase();
      return textExt.length ? textExt.includes(ext) : true;
    };

    // 候选：两边都有、大小相同、但被判定成「有一边更新」的
    const cand = items.filter(
      (it) =>
        it.local &&
        it.remote &&
        Number(it.local.size) === Number(it.remote.size) &&
        (it.state === "remoteNewer" || it.state === "localNewer") &&
        isText(it.path) &&
        !em[it.remotePath || it.path]
    );
    if (!cand.length) return 0;

    const batch = cand.slice(0, LIMIT);
    let cleared = 0;

    for (const it of batch) {
      const remotePath = it.remotePath || it.path;
      const localPath = it.localPath || it.path;
      try {
        const file = this.app.vault.getAbstractFileByPath(localPath);
        if (!(file instanceof TFile)) continue;

        const localBuf = await this.app.vault.readBinary(file);
        const remoteBuf = await this.client().download(slug, remotePath);

        const a = await md5Hex(localBuf);
        const b = await md5Hex(remoteBuf);
        // ★ 两个都必须是**有效**摘要才比。a/b 可能是 null（运行时不支持 MD5），
        //   null === null 会成立 —— 那会把每一个文件都判成「内容相同」，
        //   是把整个同步逻辑废掉的错误。这里显式挡掉。
        if (!a || !b) continue;
        if (a !== b) continue; // 真的不一样，保持「待收/待传」，这是该让用户看见的

        // 内容确实一样 → 记账，并就地改成「一致」
        const rf = rmap.get(remotePath) || it.remote;
        if (rf && rf.etag) em[remotePath] = rf.etag;

        it.state = "same";
        it.action = "skip";
        cleared++;
      } catch (e) {
        // 核对失败不影响主流程：保持原来的判定，用户点「收下来」照样能收。
        // 这里千万不能抛 —— 一颗坏文件不该让整次拉清单失败。
      }
    }

    return cleared;
  }

  async pullAndDiff(panel) {
    panel = panel || this.panel;
    if (!panel) {
      new Notice("先打开同步面板");
      return;
    }
    if (!this.settings.token) {
      new Notice("先在设置里登录，拿到 token");
      return;
    }

    panel.setBusy(true);
    // ★ pulling 和 busy 是两件事（2026-12-14 深夜）：
    //   busy   = 正在忙，按钮要禁用
    //   pulling = **还没有清单**，中间要显示等待页
    //   第二次拉取时清单已经在了，就不该把列表换成一个等待页 ——
    //   那会让用户以为自己刚才的选择全没了。
    panel.pulling = !panel.tree;
    panel.busyText = "正在拉取清单…";
    panel.statusText = "正在拉取远端清单…";
    panel.render();
    try {
      const t0 = Date.now();
      const remote = await this.client().tree(this.settings.vaultSlug);
      const tPull = Date.now() - t0;

      panel.busyText = "正在对比…";
      panel.statusText = "正在扫描本地…";
      panel.render();
      const local = this.collectLocal();

      // 远端也过同一套规则。否则服务器上已有的旧大文件仍然会冒出来，
      // 用户看到「只在服务器上」就点了「收下来」，一个 300MB 的包就下来了。
      const rules = compileExcludes(this.settings.excludePatterns);
      const remoteFiles = [];
      const rSkip = { ext: 0, big: 0, excluded: 0 };
      for (const f of remote.files || []) {
        const reason = filterReason(f.path, f.size, this.settings, rules);
        if (reason) {
          rSkip[reason]++;
          continue;
        }
        remoteFiles.push(f);
      }

      const items = computeDiff(
        local,
        remoteFiles,
        this.lastSyncOf(this.settings.vaultSlug),
        this.etagMapOf(this.settings.vaultSlug)
      );

      // ★ 把「时间不同但其实一模一样」的那些收掉（2026-12-14 加）。
      //
      //   用户的质疑（原话）：
      //     「代收不一定每次都要收吧，有些文件它就是跟本地一样的，
      //       那你还叫我代收，收干嘛？」
      //
      //   他说得对，而且我实测过：抽 6 个显示「待收」的文件，
      //   下载下来和本地逐字节比 —— 6 个全部一模一样。
      //   458 个 .md 里 415 个大小相同，绝大多数属于这种情况。
      //
      //   成因：服务器**不接受客户端指定 mtime**，PUT 之后 mtime 永远是
      //   「写入那一刻」。所以只要传过一次，服务器时间就比本地新，
      //   而老逻辑「服务器时间新 → 待收」完全不管内容。于是：
      //     待收 = 服务器时间比本地新 = 你上传过的所有文件
      //   一个「收下来」按钮，本质上是在问你「要不要把刚传上去的东西下回来」。
      //
      //   ★ 为什么不能只靠「大小相同 → 判一致」：
      //     改几个字而不改变字节数是真实存在的（同长度替换、改数字），
      //     那会静默漏掉真实修改，比误报「待收」严重得多。
      //
      //   ★ 所以这里做一次**真实内容核对**：只针对「大小相同、但又没记过账」
      //     的条目，把它下载下来算 MD5，和本地那份比。
      //       一样  → 记下 etag，以后永不再问（下次 computeDiff 直接判 same）
      //       不一样 → 保持「待收」，这个是**真**要收，值得让用户看见
      //     代价是每次拉清单要下这几个文件 —— 但它们只在「没记账 + 时间不同」
      //     时才会被下，记完账就不再下第二次。一次性成本。
      //
      //   ★ 只核对 textExtensions 里的文本类文件：
      //     视频/压缩包那些一次几 MB，为了判断「一不一样」全下下来不划算，
      //     而且它们几乎不会「大小相同、内容不同」。宁可让它们走老路。
      const verified = await this.verifySameSizeItems(items, remoteFiles);
      if (verified) {
        // 核对结果改变了判定 → 重新算一遍树和统计，否则界面还是旧的
        panel.statusText = `已验证 ${verified} 个文件内容一致`;
      }

      // ★ 顺手裁掉「服务器上已经没有的条目」（2026-12）。
      //   etag 表是只增不减的，一个仓库同步几年下来能存上万条 ——
      //   存在 data.json 里会让配置越来越大，而且那些条目永远用不上
      //   （文件都从服务器删了，不可能再拿它的 etag 来判一致）。
      //   这里按「本次实际存在 + 参与比对」的远端清单裁一次。
      //   ★ 用 remoteFiles（过了排除规则之后的）而不是 remote.files：
      //     被规则挡掉的文件不属于这个仓库的同步范围，留着它的 etag
      //     只会在哪天用户改了规则、把它重新纳入时，误用一个过期的 etag。
      try {
        const em = this.etagMapOf(this.settings.vaultSlug);
        const alive = new Set(remoteFiles.map((f) => f.path));
        for (const k of Object.keys(em)) {
          if (!alive.has(k)) delete em[k];
        }
      } catch (e) {
        // 裁剪失败不影响主流程：表大一点而已，不该因此让整次拉取失败。
      }
      const c = { up: 0, down: 0, conf: 0, only: 0 };
      let remoteOnly = 0; // 只存在于服务器的数量 = 这次会往本地写多少个
      for (const it of items) {
        if (it.state === "conflict") c.conf++;
        else if (it.action === "upload") c.up++;
        else if (it.action === "download") c.down++;
        if (it.state === "onlyRemote") remoteOnly++;
        // 「只在一边有」的数量单独数出来：这些行才给删除按钮，
        // 说一句让用户知道「想删文件，去这些行上点 ✕」
        if (it.deleteTarget) c.only++;
      }
      // 本地这次参与比对的条数，给「这台电脑」那一侧显示用
      panel.localCount = local.length;

      // ★ 记下两边各自的顶层目录，用来判断「这仓库里是不是有别人的东西」
      //   （2026-12）。实测「Project anything」里只有 4 个文件、全在
      //   limingxuan/ 下 —— 用户往里倒 4000 个笔记时，界面上完全看不出
      //   「你在往别人的目录旁边塞东西」。不阻止，但要让他看得见。
      const topOf = (arr) => {
        const s = new Set();
        for (const f of arr) {
          const i = f.path.indexOf("/");
          if (i > 0) s.add(f.path.slice(0, i));
        }
        return s;
      };
      panel.localTopDirs = topOf(local);
      panel.topDirsOfRemote = Array.from(topOf(remoteFiles));

      // ★ 刚切换过仓库，先把「这是什么局面」讲明白（2026-12）。
      //   用户切到一个空/几乎空的仓库，一进来就是「本地 4045 个，
      //   远端 4 个」，很容易被理解成「它要把我四千个文件全塞给别人」。
      //   事实是双向比对，但人第一眼只会看到那个 4045。
      //   ★ 只在「刚切换」这一次说，不每次都弹 —— 说多了就是噪音。
      if (panel.justSwitched) {
        const from = (this.vaultName(panel.justSwitched.from) || panel.justSwitched.from);
        const to = (this.vaultName(panel.justSwitched.to) || panel.justSwitched.to);
        const looksLikeDump = c.up > 50 && c.down === 0;
        panel.justSwitched = null; // 只提示一次
        if (looksLikeDump) {
          // 这种情况几乎总是「切错了仓库」或者「本来就想整份拷贝过去」，
          // 两种都需要用户自己确认，不能替他点。
          new Notice(
            `已从「${from}」切到「${to}」。\n` +
              `注意：这个仓库里几乎没有内容，而本地有 ${c.up} 个文件能传进去。\n` +
              `如果这不是你的本意（只是想换个地方同步），请切回去或先别点同步。`,
            15000
          );
        } else {
          new Notice(`已切到「${to}」：待传 ${c.up}、待收 ${c.down}、待定 ${c.conf}`);
        }
      }

      // 把「挡掉了多少」也交给面板，让它挂在底部说一句
      panel.skipped = {
        local: this.lastSkipped || { ext: 0, big: 0, excluded: 0 },
        remote: rSkip,
        remoteTotal: remote.count || 0, // 服务端总数（过滤前）
        remoteUsed: remoteFiles.length, // 过了规则、真正参与比对的
        remoteOnly, // 只存在于服务器 = 会往本地写多少个
        // 未绑定：面板要靠这个说清「本地一个都没参与，因为还没绑目录」
        //
        // ★ 不能写 `!this.localRoot()`（2026-12 修）：
        //   绑了 vault 根时 localRoot() 返回 "/"，是真值 —— 这没错；
        //   但如果哪天有人把它归一化回 ""（我踩过一次），这里会静默
        //   把「已绑根目录」显示成「未绑定」，而界面上的文件明明在同步。
        //   用显式的 isRootBound() 排除掉根目录这一种情况，语义才唯一。
        unbound: !this.localRoot() && !this.isRootBound(),
        dropRoot: !this.localRoot() ? this.unboundDropRoot(this.settings.vaultSlug) : "",
      };

      panel.setBusy(false);
      panel.setData(
        items,
        `远端 ${remoteFiles.length} 个文件（${tPull} ms），本地 ${local.length} 个；` +
          `待传 ${c.up} / 待收 ${c.down} / 待定 ${c.conf}`
      );

      // ★ 未绑定仓库拉到清单后，明说「本地没参与」，并告诉他接下来会发生什么。
      //   不说的话，用户看到「本地 0 个、待收 27 个」会以为插件把他的文件弄丢了，
      //   而实际上这是有意为之：不知道本地哪一块对应这个仓库，就不该瞎比。
      if (!this.localRoot() && !this.isRootBound() && remoteFiles.length) {
        new Notice(
          `「${this.vaultName(this.settings.vaultSlug) || this.settings.vaultSlug}」还没绑定本地目录。\n` +
            `本地不参与比对，服务器上这 ${remoteFiles.length} 个文件会全部收下来，\n` +
            `放到「${this.unboundDropRoot(this.settings.vaultSlug)}」里，拉完自动绑上。`,
          12000
        );
      } else {
        new Notice(`清单拉好了：待传 ${c.up}、待收 ${c.down}、待定 ${c.conf}`);
      }
    } catch (e) {
      panel.setBusy(false);
      panel.statusText = "拉取失败：" + e.message;
      panel.render();
      new Notice("拉取失败：" + e.message, 10000);
    }
  }

  async runSync(panel) {
    if (panel.busy) return;

    // ★ 执行前最后一道锁：把「两边一样」的行强制改回 skip（2026-12）。
    //   前面 toggleAll / toggleDir / bulkSet 都已经主动跳过了 same，
    //   但那是三处各写一遍的约定 —— 以后加第四个批量入口时漏写一次，
    //   内容相同的文件就会被拿去覆盖对方，而且用户完全看不出来
    //   （界面上它一直显示「不用动」）。
    //   在这里再兜一次，保证「same 永不上传下载」是铁律而不是默契。
    for (const it of panel.items) {
      if (it.state === "same" && it.action !== "skip") it.action = "skip";
    }

    const todo = panel.items.filter(
      (it) => it.action === "upload" || it.action === "download" || it.action === "delete"
    );
    if (!todo.length) {
      new Notice("没有要同步的项");
      return;
    }

    // 有删除就先弹确认；确认完才真跑。上传下载等它一起跑，用户按一次就够。
    const delRemote = todo.filter((it) => it.action === "delete" && it.deleteTarget === "remote");
    const delLocal = todo.filter((it) => it.action === "delete" && it.deleteTarget === "local");
    if (delRemote.length || delLocal.length) {
      const vaultName = this.vaultName(this.settings.vaultSlug);
      new DeleteConfirmModal(this.app, {
        vaultName,
        // 服务器那边就显示服务器上的真实路径（服务器路径不改，所见即所删）
        remote: delRemote.map((it) => it.remotePath || it.path),
        // 本地显示本地真实路径 —— 他要靠这个路径去核对「删的是不是我那个文件」
        local: delLocal.map((it) => it.localPath || this.toLocalPath(it.path)),
        onConfirm: () => this.doRunSync(panel, todo),
      }).open();
      return;
    }

    await this.doRunSync(panel, todo);
  }

  /** 真干活的那一半，被 runSync 在（可能存在的）确认之后调用。 */
  async doRunSync(panel, todo) {
    if (panel.busy) return;

    panel.setBusy(true, { done: 0, total: todo.length, current: "" });

    // ★ 长任务开始前说一句「可以关窗口」，否则用户会以为一关就前功尽弃，
    //   于是硬盯着几千个文件传完。实际是：关窗口只停界面，任务照跑。
    if (todo.length > 20) {
      new Notice(`开始同步 ${todo.length} 个文件。可以关掉窗口，任务会在后台继续跑完。`, 8000);
    }

    const errors = [];
    let done = 0;
    let deleted = 0;
    // 真正落到本地的文件数。用来判断「这个未绑定的仓库是不是真拉下来东西了」
    // —— 不能靠 it.local 判断：download 分支不会给它赋值（它记的是"同步前本地是什么"）。
    let pulled = 0;

    for (const it of todo) {
      done++;
      // 窗口关了就不再动界面（render 自己也会挡，但这里挡省掉几千次调用开销）
      if (!panel.destroyed) {
        panel.progress = { done, total: todo.length, current: it.path };
        panel.render();
      }
      try {
        // ★ 三条分支各用各的真实路径（2026-12 重写）。
        //   条目上现在同时带着两条路径，谁都不用反推：
        //     it.remotePath → 服务器上的真实路径（上传/下载/删除都用它做 API 参数）
        //     it.localPath  → 本地磁盘上的真实路径（读文件/删文件用）
        //   ★ 反推（toLocalPath(it.path)）现在只作为兜底 ——
        //     it.path 是配对键，不是任何一边的真实路径；
        //     拿它当路径用是最容易埋 bug 的地方。
        const remotePath = it.remotePath || it.path;
        const localPath = it.localPath || this.toLocalPath(it.path);

        if (it.action === "upload") {
          const file = this.app.vault.getAbstractFileByPath(localPath);
          if (!(file instanceof TFile)) throw new Error("本地文件不见了");
          const data = await this.app.vault.readBinary(file);
          const up = await this.client().upload(this.settings.vaultSlug, remotePath, data);

          // ★ 上传成功后**不要**去改 local.mtime（2026-12 修）。
          //
          //   原代码是 `it.local.mtime = Math.floor(Date.now() / 1000)`，
          //   它在伪造一个事实：磁盘上那个文件的 mtime 根本没变，
          //   变的只是内存里这个对象。下次拉清单从磁盘读回来的还是旧值，
          //   「本地较新」又成立，于是又显示待传 —— 用户传一百遍也传不完。
          //
          //   现在改成记账：把服务器返回的 etag 记进 syncedEtag。
          //   下次拉清单时，computeDiff 拿服务器现在的 etag 和这条比，
          //   对得上就直接判「一致」，完全不依赖 mtime。
          //   见 DEFAULT_SETTINGS.syncedEtagBySlug 的注释。
          if (up && up.etag) {
            const em = this.etagMapOf(this.settings.vaultSlug);
            em[remotePath] = up.etag;
          }

          // 内存里这条也如实呈现为「两边一致」：内容确实已经是服务器那份了。
          // ★ 这里仍然对齐 size/mtime，是为了让**本次会话内**的面板立刻正确
          //   （panel.items 是内存对象，不重新拉清单就不会再算一遍）。
          it.remote = {
            path: remotePath,
            size: Number(file.stat.size),
            mtime: Number(it.local && it.local.mtime) || Math.floor(file.stat.mtime / 1000),
            etag: (up && up.etag) || undefined,
          };
        } else if (it.action === "download") {
          const buf = await this.client().download(this.settings.vaultSlug, remotePath);
          // writeLocal 收的是**服务器路径**，它内部决定落到哪儿
          await this.writeLocal(remotePath, buf);
          pulled++;
          // ★ 收下来之后也要记账（2026-12）：
          //   本地这份现在等于服务器那份，但本地文件刚被写过，
          //   它的 mtime 是「刚才」，而服务器那份的 mtime 是「原来那个」，
          //   两边时间必然不同 —— 不记账的话，下次拉清单又会判成
          //   「本地较新 → 待传」，于是刚收下来的文件立刻又要传回去。
          if (it.remote && it.remote.etag) {
            const em = this.etagMapOf(this.settings.vaultSlug);
            em[remotePath] = it.remote.etag;
          }
        } else if (it.action === "delete") {
          if (it.deleteTarget === "remote") {
            await this.client().remove(this.settings.vaultSlug, remotePath);
          } else {
            const file = this.app.vault.getAbstractFileByPath(localPath);
            // 已经不在了就当删成功：目标已达成，不必报错打扰人。
            // 第二个参数 false = 不进系统回收站，交给 Obsidian 自己的删除流程
            //（配置了「删除到 Obsidian 回收站」的用户会进 .trash，否则进系统废纸篓）。
            if (file) await this.app.vault.delete(file, false);
            it.local = null;
          }
          it.remote = null;
          it.removed = true;
          // ★ 删掉的条目要把 etag 记录一并清掉（2026-12）：
          //   留着它没有任何用处（文件都不在了），而且如果哪天同路径
          //   又冒出一个新文件，那条过期的 etag 只会添乱。
          try {
            delete this.etagMapOf(this.settings.vaultSlug)[remotePath];
          } catch (e) {}
          deleted++;
        }
        it.action = "skip";
        it.state = "same";
      } catch (e) {
        errors.push(`${it.remotePath || it.path}：${e.message}`);
      }
    }

    // ★ 按仓库存（2026-12 修）。全局一个值会让「在 A 仓库同步过」
    //   污染「B 仓库的冲突判定」，而 B 可能是别人分享的协作仓库 ——
    //   后果是本地旧内容静默覆盖别人的新内容，界面上看不出任何异常。
    this.markSynced(this.settings.vaultSlug, Math.floor(Date.now() / 1000));

    // ★ 未绑定的仓库，第一次拉完之后自动记成「已绑定」（2026-12）。
    //
    //   不记的话有个很隐蔽的坑：这次拉到 `_from-server/软件测试/`，
    //   下次再拉，因为仍未绑定，`collectLocal()` 还是空手比 ——
    //   服务器上那些文件又全部显示成「只在服务器上」，
    //   他会重复拉第二遍、第三遍，每次都覆盖同一位置，
    //   而且永远看不到「两边已经一致了」，会以为同步坏了。
    //
    //   ★ 只在「这次确实有文件落地」时才绑定：空仓库拉完什么都没写，
    //     绑到一个空目录没意义，反而会让他以后挑错目录也发现不了。
    //
    //   ★ 这里用 `!this.localRoot()` 就够了，**不要**改成 `!isRootBound()`：
    //     绑了 vault 根时 localRoot() 返回 "/"（真值），本来就不会进这个分支。
    //     根绑定的仓库不该被「自动绑到 _from-server」，因为它已经绑好了。
    if (!this.localRoot()) {
      if (pulled > 0) {
        const drop = this.unboundDropRoot(this.settings.vaultSlug);
        const map = this.settings.vaultLocalRoots || (this.settings.vaultLocalRoots = {});
        map[this.settings.vaultSlug] = drop;
        await this.ensureFolder(drop).catch(() => {});
      }
    }

    await this.saveSettings();

    // 窗口还开着才动界面。关掉之后这些全是无用功，
    // 而且 buildTree 对几千条数据是有成本的。
    if (!panel.destroyed) {
      panel.setBusy(false);
      // ★ 删掉的行要整条撤掉，不能留成「一致」——
      //   留着的「一致」下次一拉清单又变成 onlyLocal / onlyRemote，
      //   用户会以为删除没生效，反复去删同一个文件。
      panel.items = panel.items.filter((it) => !it.removed);
      panel.tree = buildTree(panel.items);
      const bits = [`处理 ${done} 个`];
      if (deleted) bits.push(`删除 ${deleted} 个`);
      if (errors.length) bits.push(`${errors.length} 个失败`);
      panel.statusText = bits.join("，");
      panel.render();
    }

    const wasClosed = !!(panel && panel.destroyed);
    if (wasClosed) {
      // 窗口已经关掉了，结果只能靠通知告诉用户 —— 这是他唯一能看到的地方。
      // 说清楚「跑了多少、失败几个」，别只丢一句「完成」。
      if (errors.length) {
        new Notice(
          `同步完成（窗口已关闭），处理 ${done} 个，${errors.length} 个失败：\n` +
            errors.slice(0, 5).join("\n"),
          15000
        );
      } else {
        new Notice(
          deleted
            ? `同步完成（窗口已关闭），共 ${done} 个（含删除 ${deleted} 个）`
            : `同步完成（窗口已关闭），共 ${done} 个文件`,
          8000
        );
      }
      return;
    }

    if (errors.length) {
      new Notice(`同步完成，但有 ${errors.length} 个失败：\n` + errors.slice(0, 5).join("\n"), 15000);
    } else {
      new Notice(
        deleted ? `同步完成，共 ${done} 个（含删除 ${deleted} 个）` : `同步完成，共 ${done} 个文件`
      );
    }
  }

  /**
   * 写本地文件：父目录不存在就先建。
   *
   * ★ 参数是**服务器路径**。落点分两种情况（2026-12）：
   *     已绑定 → 绑定的本地目录 + 服务器路径
   *     未绑定 → _from-server/<仓库名>/ + 服务器路径
   *   两种情况都由 toLocalPath 负责，调用方不用管自己是哪一种 ——
   *   「未绑定也能拉下来」这个要求如果散在好几个调用点里判断，早晚漏一处。
   *
   * ★ 父目录要逐级建：`createFolder` 对「多级一次建」在某些版本上
   *   只建最后一级、中间级不存在时静默失败，于是 createBinary 抛错、
   *   整个文件同步失败，而用户只看到「失败」，不知道是目录没建出来。
   *   逐级向上找第一个已存在的祖先，再一层层往下建。
   */
  async writeLocal(remotePath, arrayBuffer) {
    const path = this.toLocalPath(remotePath);
    const parts = path.split("/");
    if (parts.length > 1) {
      const dir = parts.slice(0, -1).join("/");
      await this.ensureFolder(dir);
    }
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.app.vault.modifyBinary(existing, arrayBuffer);
    } else {
      await this.app.vault.createBinary(path, arrayBuffer);
    }
  }

  /** 逐级确保目录存在（从最浅的一级开始建）。 */
  async ensureFolder(dir) {
    if (!dir) return;
    const parts = dir.split("/");
    let acc = "";
    for (const p of parts) {
      acc = acc ? acc + "/" + p : p;
      if (!this.app.vault.getAbstractFileByPath(acc)) {
        // 已存在会抛，捕获掉即可 —— 并发写同一目录时这是正常情况
        await this.app.vault.createFolder(acc).catch(() => {});
      }
    }
  }

  /** 重设定时器。设置里改了间隔就调这个。 */
  reschedule() {
    if (this.timerId) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    const mins = Number(this.settings.autoSyncMinutes) || 0;
    if (mins <= 0) return;
    this.timerId = window.setInterval(() => {
      this.autoSyncTick().catch((e) => console.error("[MD 同步] 定时同步失败", e));
    }, mins * 60 * 1000);
  }

  /**
   * 定时同步：自动处理能定的项，冲突一律不动。
   *
   * ★ 为什么定时同步不改 lastSyncAt 之外的任何东西：
   *   它只做「确定没歧义」的动作 —— 只在一边有、或者只有一边变过。
   *   两边都改过的（conflict）永远留给用户，这正是用户要的严格策略。
   *
   * ★ 定时同步永远不删东西，「一边没有」也绝不理解成「那边删了」：
   *   这个插件没有删除墓碑（服务端也在收到 DELETE 时把文件直接撤掉、不留标记），
   *   所以「远端少了一个文件」既可能是别人真删了，也可能是这次 tree 没拉全，
   *   还可能是自己刚在本地误删。拿它当删除信号去自动同步，就是两边互相删。
   *   删除只能由人在面板上逐个点 ✕ —— computeDiff 从来不把 action 设成 delete。
   */
  async autoSyncTick() {
    if (!this.settings.token) return;
        if (this.panel && this.panel.busy) return; // 用户正在手动同步，别插队

    const remote = await this.client().tree(this.settings.vaultSlug);
    const local = this.collectLocal();
    const items = computeDiff(
      local,
      remote.files || [],
      this.lastSyncOf(this.settings.vaultSlug),
      this.etagMapOf(this.settings.vaultSlug)
    );
    const todo = items.filter(
      (it) => (it.action === "upload" || it.action === "download") && it.state !== "conflict"
    );
    // 上面已经排除了 delete —— 定时同步不做删除，理由见方法头的注释
    if (!todo.length) return;

    for (const it of todo) {
      try {
        const remotePath = it.remotePath || it.path;
        const localPath = it.localPath || this.toLocalPath(it.path);
        if (it.action === "upload") {
          const file = this.app.vault.getAbstractFileByPath(localPath);
          if (!(file instanceof TFile)) continue;
          const data = await this.app.vault.readBinary(file);
          const up = await this.client().upload(this.settings.vaultSlug, remotePath, data);
          // ★ 定时同步也要记账，否则手动同步修好了、定时同步又把文件
          //   变回「待传」—— 两条路写同一份状态，规矩必须一致（2026-12）。
          if (up && up.etag) this.etagMapOf(this.settings.vaultSlug)[remotePath] = up.etag;
        } else {
          const buf = await this.client().download(this.settings.vaultSlug, remotePath);
          await this.writeLocal(remotePath, buf);
          if (it.remote && it.remote.etag) {
            this.etagMapOf(this.settings.vaultSlug)[remotePath] = it.remote.etag;
          }
        }
      } catch (e) {
        console.error("[MD 同步] 定时同步失败", it.remotePath || it.path, e);
      }
    }
    this.markSynced(this.settings.vaultSlug, Math.floor(Date.now() / 1000));
    await this.saveSettings();
    new Notice(`定时同步完成：${todo.length} 个文件`);
    // 只在面板开着时刷新它。关着就别为了刷新去弹一个窗 ——
    // 定时同步是后台行为，不该突然打断用户正在写的东西。
    if (this.panel) this.pullAndDiff(this.panel).catch(() => {});
  }
}

module.exports = MDSyncPlugin;
