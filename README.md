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
```

**请求参数：**

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `keyword` | string | ✅ | 歌名 / 歌手 / 「歌手 歌名」（也可用 `q` / `s`） |
| `limit` | number | ❌ | 返回条数，默认 10，最大 30 |

响应里的 `id` 可直接喂给 `/match`：

```json
{
  "code": 200,
  "message": "success",
  "data": {
    "keyword": "孤勇者",
    "total": 3,
    "songs": [
      {
        "id": "1901371647",
        "name": "孤勇者",
        "artists": "陈奕迅",
        "album": "孤勇者",
        "cover": "http://p1.music.126.net/xxx.jpg",
        "duration": 249000,
        "pop": 100
      }
    ]
  }
}
```

说明：

- 数据源是网易云 `cloudsearch`，失败自动降级 `search/get/web`。
- 结果在服务端做过一次重排：歌名完全匹配 > 前缀匹配 > 关键词命中艺人名（按「、」拆项精确比较，避免「周杰伦.」这类搬运号冒充），最后用热度兜底。
- 周杰伦等版权受限歌手，网易云检索本身会把这些歌压下去，搜不到原版属数据源行为，可直接填歌曲 ID。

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
    "searchSources": ["netease"]
  }
}
```

`modules` 已按尝试优先级排序（`unm` 在最前）；`platforms` 是 `unm` 可指定的底层平台，供前端渲染选择框；
`searchSources` 是 `/search` 的搜索源（目前只有网易云一家）。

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
const { searchSongs } = require('@neteasecloudmusicapienhanced/unblockmusic-utils/src/search');

// 匹配歌曲（自动选择音源）
const result = await matchID('123456');

// 指定音源
const result = await matchID('123456', 'unm');

// 按歌名搜索（只走网易云）
const songs = await searchSongs('孤勇者', 10);

console.log(result);
// { code: 200, data: { url: "..." } }
```

> 搜索链路的纯函数（`parseSearchPayload` / `rankSongs` / `normalizeLimit`）都放在
> `src/search.js` 里且只依赖 `axios`；单元测试只覆盖这几个纯函数，不联网。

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
