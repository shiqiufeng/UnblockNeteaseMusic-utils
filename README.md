<div align="center">

# **⚙️ UnblockNeteaseMusic - Utils**

[![Version](https://img.shields.io/npm/v/@neteasecloudmusicapienhanced/unblockmusic-utils)](https://www.npmjs.com/package/@neteasecloudmusicapienhanced/unblockmusic-utils)
[![License](https://img.shields.io/npm/l/@neteasecloudmusicapienhanced/unblockmusic-utils)](LICENSE)
[![Node](https://img.shields.io/node/v/@neteasecloudmusicapienhanced/unblockmusic-utils)](https://nodejs.org/)

为 [NeteaseCloudMusicApiEnhanced](https://github.com/NeteaseCloudMusicApiEnhanced) 提供的音源匹配工具

</div>

---

## 项目特点

- **多音源支持** - 内置多个音源模块，**并发**请求（最多 7 个），命中即取消其余；单模块超时默认 5s，最坏延迟 ≈ 超时预算
- **多源搜索** - `/search` 同时查**网易云 + QQ 音乐**并合并去重：网易没版权的歌（周杰伦等）从 QQ 补上，点试听直接播 QQ 直链
- **RESTful API** - 标准 HTTP 接口，易于集成
- **模块化设计** - 可作为独立服务或 npm 包使用
- **简单部署** - 支持 Vercel 一键部署

## 📦 安装

### 克隆项目

```bash
git clone https://github.com/NeteaseCloudMusicApiEnhanced/UnblockNeteaseMusic-utils.git
cd UnblockNeteaseMusic-utils

# 安装依赖
pnpm install  # 推荐
# 或
npm install
```

### 直接使用 npx（无需安装）

```bash
npx @neteasecloudmusicapienhanced/unblockmusic-utils
```

## 🚀 快速开始

### 命令行运行

```bash
# 使用默认端口 3000
npm run start
pnpm start

# 指定端口
npx . --port 8080
PORT=8080 npm run start

# 显示帮助信息
npx . --help
```

### 开发模式

```bash
npm run dev  # 使用 nodemon 自动重启
```

### Vercel 部署

项目已配置 `vercel.json`，可以直接推送到 Vercel 部署：

```bash
vercel deploy
```

## 📡 API 文档

### 按歌名搜索

```bash
curl "http://localhost:3000/search?keyword=孤勇者&limit=10"
# 只在指定源里搜
curl "http://localhost:3000/search?keyword=晴天&sources=qq"
```

**请求参数：**

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `keyword` | string | ✅ | 歌名 / 歌手 / 「歌手 歌名」（也可用 `q` / `s`） |
| `limit` | number | ❌ | 返回条数，默认 10，最大 30 |
| `sources` | string | ❌ | 逗号分隔的搜索源：`netease` / `qq`，默认两个都查（也可用 `source`） |
| `debug` | number | ❌ | `1` 时额外返回各源的请求明细（状态、耗时、解析条数），用于排查线上取不到数据 |

**多源说明（重要）**

搜索默认并发查 **网易云 + QQ 音乐**，合并去重后统一排序。原因很直接：

> 网易云对周杰伦等歌手的曲库**没有版权**，这些歌在网易的检索结果里被直接降权甚至不返回，
> 但音源模块（unm / gdmusic / byfuns…）能放出来 —— 因为播放走的是第三方曲库。
> 所以「搜不到」不是排序问题，是**搜索源缺了一条**。补上 QQ 音乐搜索后，同一批歌就能搜到了。

两条链路的区别：

| 来源 | 返回的 id | 播放方式 |
|---|---|---|
| `netease` | 网易云歌曲 ID | `/match?id=<id>`（走 unm 全平台音源） |
| `qq` | `id` 为空，`sourceId` 是 QQ 的 `songmid` | `/resolve?source=qq&id=<songmid>&mediaId=<media_mid>`（直接换直链，需 `QQ_COOKIE`） |

响应里的 `source` 字段标明来源，`id` 非空的可直接喂给 `/match`：

```json
{
  "code": 200,
  "message": "success",
  "data": {
    "keyword": "周杰伦 晴天",
    "total": 10,
    "sources": ["netease", "qq"],
    "stats": { "netease": 15, "qq": 30 },
    "songs": [
      {
        "id": "",
        "source": "qq",
        "sourceId": "0039MnYb0qxYhV",
        "mediaId": "003Qui1q2u1Zho",
        "name": "晴天",
        "artists": "周杰伦",
        "album": "叶惠美",
        "cover": "https://y.gtimg.cn/music/photo_new/T002R300x300M000000MkMni19ClKG.jpg",
        "duration": 269000,
        "pop": 100
      },
      {
        "id": "1888354230",
        "source": "netease",
        "sourceId": "1888354230",
        "name": "默 (Live)",
        "artists": "李荣浩、周杰伦",
        "album": "2021中国好声音 第1期",
        "cover": "http://p1.music.126.net/xxx.jpg",
        "duration": 133290,
        "pop": 85,
        "altSources": ["qq"],
        "altId": "0039MnYb0qxYhV"
      }
    ]
  }
}
```

说明：

- `netease` 走 `cloudsearch`，失败自动降级 `search/get/web`。
- `qq` 走 `c.y.qq.com/soso/fcgi-bin/client_search_cp`。**不需要登录态**即可搜索
  （新版 `musicu.fcg` 的 `DoSearchForQQMusicDesktop` 在无 cookie 时返回 `code 2001` + 空列表，
  所以用的是老接口）。
- 结果在服务端做过一次重排：歌名完全匹配 > 前缀匹配 > 关键词命中艺人名（按「、」拆项精确比较，避免「周杰伦.」这类搬运号冒充），最后用热度兜底。
- **同歌名艺人频次**：统计同一歌名下哪个艺人反复出现（`(Live)`/`(Demo)`/`(童声版)` 等版本后缀会先剥掉再归组），
  反复出现的更可能是正主，给它加分。这条是解决「搜稻香第一条是搬运号」的关键。
- 伴奏 / KTV / 铃声 / 纯音乐等衍生版本会降权（除非关键词里自己带了这些词）。
- 同一首歌（歌名 + 前两位艺人相同）在两个源都出现时只保留一条，优先保留 `netease`（有 ID 能走全平台音源），另一条记在 `altSources` / `altId` 里。

### 非网易源换直链

```bash
curl "http://localhost:3000/resolve?source=qq&id=0039MnYb0qxYhV&mediaId=003Qui1q2u1Zho"
```

**请求参数：**

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `source` | string | ✅ | 平台名，目前支持 `qq` |
| `id` | string | ✅ | QQ 音乐的 `songmid`（如 `0039MnYb0qxYhV`） |
| `mediaId` | string | ❌ | QQ 的 `media_mid`。**拼 vkey 文件名用，和 songmid 不一定相同**，不传则用 id |

```json
{
  "code": 200,
  "message": "success",
  "data": {
    "url": "http://ws.stream.qqmusic.qq.com/M5000039MnYb0qxYhV003Qui1q2u1Zho.mp3?...",
    "source": "qq",
    "platform": "qq",
    "quality": "full",
    "bitrate": 128,
    "format": "mp3"
  }
}
```

**需要登录态**：QQ 的 `vkey.GetVkeyServer/CgiGetVkey` 接口在无 cookie 时返回
`retcode 104009` / `msg "invalidq"`，`midurlinfo[].purl` 为空。此时本接口返回 500 并说明原因：

```json
{
  "code": 500,
  "message": "QQ 音乐直链需要登录态：当前未配置 QQ_COOKIE，vkey 接口返回空 purl。在环境变量里配置 QQ_COOKIE（浏览器登录 y.qq.com 后复制完整 Cookie，需含 uin / qqmusic_key / qqrefresh_token）后即可播放。",
  "data": null
}
```

配置 `QQ_COOKIE` 后即可正常出链。搜索不依赖 cookie，所以即使不配，**也能搜到歌**，
只是点试听会得到上面这条明确提示，而不是静默失败。

### 获取音乐链接

#### GET /match

```bash
curl "http://localhost:3000/match?id=123456"
curl "http://localhost:3000/match?id=123456&source=unm"
# 指定底层平台（只走 unm 的该平台）
curl "http://localhost:3000/match?id=123456&source=unm&platform=kuwo"
curl "http://localhost:3000/match?id=123456&platform=qq"        # 等价于 source=unm&platform=qq
curl "http://localhost:3000/match?id=123456&platform=qq,kuwo"   # 多平台，先成功者胜
```

#### POST /match

```bash
curl -X POST http://localhost:3000/match \
  -H "Content-Type: application/json" \
  -d '{"id": "123456", "source": "unm", "platform": "kuwo"}'
```

**请求参数：**

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `id` | string | ✅ | 网易云音乐歌曲 ID |
| `source` | string | ❌ | 指定音源模块（不指定则自动选择） |
| `platform` | string | ❌ | 指定底层平台，见下表；支持逗号分隔多选。`source` 缺省时等价于 `source=unm`，且只对 `unm` 生效（其他模块返回 400） |

**可用平台（`platform`）**

平台取自 `@unblockneteasemusic/server` 的 providers，`GET /inner/modules` 会连同 `note` 一起下发。

| platform | 平台 | 实测状态 |
|----------|------|----------|
| `bodian` | 网易云（bodian） | ✅ 默认首选，出链稳定（~700ms） |
| `kuwo` | 酷我音乐 | ✅ 出链稳定（~800ms），VIP 曲覆盖好 |
| `qq` | QQ 音乐 | ⚠️ 需配置 `QQ_COOKIE`，否则取不到直链 |
| `kugou` | 酷狗音乐 | ⚠️ 上游 `trackercdn` 接口普遍返回 `30020` |
| `migu` | 咪咕音乐 | ⚠️ 部分曲目可用 |
| `pyncmd` | 第三方网易云代理 | ⚠️ 时好时坏 |
| `joox` / `bilibili` / `bilivideo` / `youtube` / `youtubedl` / `ytdlp` | 其他曲库 | ⚠️ 依赖外网或本机可执行文件 |

> 平台可用性取决于上游接口，会随时间变化；失败时接口返回的 `message` 会写明原因和可替代平台。

**响应示例：**

```json
{
  "code": 200,
  "message": "success",
  "data": {
    "url": "https://example.com/music.mp3",
    "source": "unm",
    "platform": ["kuwo"]
  }
}
```

### 内部接口

#### 获取音源列表

```bash
GET /inner/modules
```

响应：

```json
{
  "code": 200,
  "data": {
    "modules": ["unm", "gdmusic", "byfuns", "ddyr", "msls", "oi", "qijieya"],
    "platforms": [
      { "id": "bodian", "name": "网易云（bodian）", "note": "默认首选，出链最稳" },
      { "id": "kuwo", "name": "酷我音乐", "note": "出链稳定，VIP 曲覆盖好" },
      { "id": "qq", "name": "QQ 音乐", "note": "部分曲目需上游登录态，可能为空" }
    ],
    "searchSources": ["netease", "qq"],
    "resolveSources": ["qq"]
  }
}
```

`modules` 已按尝试优先级排序（`unm` 在最前）；`platforms` 是 `unm` 可指定的底层平台，供前端渲染选择框；
`searchSources` 是 `/search` 的搜索源，`resolveSources` 是 `/resolve` 支持直接换直链的非网易源。

#### 获取版本信息

```bash
GET /inner/version
```

响应：

```json
{
  "code": 200,
  "data": {
    "version": "0.2.0"
  }
}
```

## 🔌 作为模块使用

```javascript
const { matchID } = require('@neteasecloudmusicapienhanced/unblockmusic-utils');
const { searchAllSources } = require('@neteasecloudmusicapienhanced/unblockmusic-utils/src/search');
const { resolveBySource } = require('@neteasecloudmusicapienhanced/unblockmusic-utils/src/resolve');

// 匹配歌曲（自动选择音源）
const result = await matchID('123456');

// 指定音源
const result = await matchID('123456', 'unm');

// 多源搜索（网易 + QQ）
const { songs, stats } = await searchAllSources('周杰伦 晴天', 10);
// songs[0] = { source: 'qq', sourceId: '0039MnYb0qxYhV', name: '晴天', artists: '周杰伦', ... }

// 非网易源换直链
const playable = await resolveBySource('qq', '0039MnYb0qxYhV', { mediaId: '003Qui1q2u1Zho' });

console.log(result);
// { code: 200, data: { url: "..." } }
```

> `src/search-parse.js` 是纯函数（解析 / 排序 / 合并），不 require 任何第三方包，
> 因此单元测试可以在零依赖环境下运行；`src/search.js` 负责 HTTP 请求。

## ⚙️ 配置

### 环境变量

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | 3000 | 服务监听端口 |
| `NODE_ENV` | - | 运行环境（production/development） |
| `QQ_COOKIE` | - | 可选。QQ 音乐网页版 Cookie（需含 `uin`、`qqmusic_key`、`qqrefresh_token`）。不配置时 `platform=qq` 仍会尝试，但通常取不到直链 |
| `UNBLOCK_MODULE_TIMEOUT_MS` | 5000 | 单个音源模块的超时（毫秒，范围 100~30000，可用 `.env` 覆盖）。所有模块**同时**发起请求（最多并发 7 个），命中即取消其余请求；最坏延迟 ≈ 该超时预算（高优先级源挂起时会占满预算），而不是各模块耗时之和 |

### 命令行选项

```bash
--port, -p <端口号>    指定服务器端口
--help, -h            显示帮助信息
```

## 📄 许可证

MIT License - 详见 [LICENSE](LICENSE) 文件

## 🤝 贡献

欢迎提交 Issue 和 Pull Request！

## 🔗 相关项目

- [NeteaseCloudMusicApiEnhanced](https://github.com/NeteaseCloudMusicApiEnhanced) - 增强版网易云音乐 API
- [UnblockNeteaseMusic](https://github.com/UnblockNeteaseMusic/server) - 网易云音乐解锁核心库

---

<div align="center">

Made with ❤️ by NeteaseCloudMusicApiEnhanced

</div>
