#!/usr/bin/env node

// Load .env BEFORE requiring anything that may read process.env at module load
// time (e.g. UNBLOCK_MODULE_TIMEOUT_MS in src/match.js, DISABLE_FLAC in the
// modules). The timeout is also read lazily on every call, but doing this first
// keeps CLI/`.env` behavior identical to the documented configuration.
require('dotenv').config();

const express = require('express');
const fs = require('fs');
const path = require('path');
const { matchID, getAvailableModules, getMusicPlatforms } = require('./src/match');
const { searchAllSources, SEARCH_SOURCES } = require('./src/search');
const { resolveBySource, SUPPORTED_SOURCES, TRACK_SOURCES } = require('./src/resolve');
const logger = require('./src/logger');

// 读取package.json获取版本号
const packageJson = require('./package.json');

// 创建Express应用
const app = express();

// 中间件
app.use(express.json());

// 静态文件服务
app.use(express.static('public'));

// 内部API路由
app.get('/inner/modules', (req, res) => {
  try {
    res.json({
      code: 200,
      data: {
        // 按优先级排序（unm 在前），与自动模式的尝试顺序一致
        modules: getAvailableModules(),
        // unm 内部可选的平台：前端「在线测试」用它渲染 QQ/酷狗/酷我等选项
        platforms: getMusicPlatforms(),
        // 搜索源（/search）
        searchSources: SEARCH_SOURCES,
        // /resolve 实际出链的第三方曲库（播放不走 QQ/网易本体）
        resolveSources: TRACK_SOURCES,
        // 兜底源：只有第三方曲库全部未命中且配了 QQ_COOKIE 时才会用到
        fallbackSources: SUPPORTED_SOURCES
      }
    });
  } catch (error) {
    res.json({
      code: 500,
      data: {
        modules: [],
        platforms: []
      },
      message: error.message
    });
  }
});

app.get('/inner/version', (req, res) => {
  res.json({
    code: 200,
    data: {
      version: packageJson.version
    }
  });
});

// 按歌名/歌手搜索，前端「在线测试」用它把关键词换成可播放的歌曲
// 默认走多源（网易 + QQ 音乐）：网易没版权的歌（周杰伦等）从 QQ 补上。
app.get('/search', async (req, res) => {
  const keyword = req.query.keyword || req.query.q || req.query.s;
  if (!keyword || !String(keyword).trim()) {
    return res.json({
      code: 400,
      message: 'Missing keyword parameter',
      data: null
    });
  }

  // ?sources=netease / ?sources=qq / ?sources=netease,qq，默认两个都查
  const rawSources = req.query.sources || req.query.source;
  const sources = String(rawSources || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => SEARCH_SOURCES.includes(item));

  try {
    const { songs, stats, diagnostics } = await searchAllSources(keyword, req.query.limit, { sources });
    const payload = {
      keyword: String(keyword),
      total: songs.length,
      sources: sources.length > 0 ? sources : SEARCH_SOURCES,
      stats,
      songs
    };
    // ?debug=1 时附上每个源的请求明细，用于排查线上（如海外节点）取不到数据
    if (String(req.query.debug || '') === '1') {
      payload.diagnostics = diagnostics;
    }
    res.json({
      code: 200,
      message: 'success',
      data: payload
    });
  } catch (error) {
    res.json({
      code: 500,
      message: error.message,
      data: null
    });
  }
});

// 把搜到的歌换成可播放直链。
//
// 播放不走 QQ 音乐本体：QQ 只负责「搜到这首歌」，真正的音频从
// 第三方曲库（bodian / kuwo）按「歌名 + 歌手 + 时长」取 —— 这样
// 不需要 QQ 登录态，也不需要会员。
//
// 必带 name（歌名）与 artists（歌手），duration 能带就带：
// 第三方源用它做时长匹配（相差 5s 内），缺失会退化成「取搜索结果第一条」。
app.get('/resolve', async (req, res) => {
  const source = req.query.source;
  const id = req.query.id || req.query.mid || req.query.rid;
  const name = req.query.name || req.query.title;
  const artists = req.query.artists || req.query.artist;

  if (!source) {
    return res.json({ code: 400, message: 'Missing source parameter', data: null });
  }
  // 新链路靠元数据取链，id 不再是必要条件（网易/QQ 的 id 只用于兜底）
  if (!name && !id) {
    return res.json({
      code: 400,
      message: 'Missing name parameter (歌名) — 播放需要歌名与歌手来匹配第三方曲库',
      data: null
    });
  }

  try {
    const result = await resolveBySource(source, id, {
      // mediaId：QQ 拼 vkey 文件名要用 media_mid，和 songmid 可能不同
      mediaId: req.query.mediaId,
      name,
      artists,
      duration: req.query.duration,
      keyword: req.query.keyword,
    });
    if (!result.ok) {
      return res.json({ code: 500, message: result.message, data: null });
    }
    res.json({
      code: 200,
      message: 'success',
      data: {
        url: result.url,
        // 实际出链的音源（bodian / kuwo / qq）
        source: result.source,
        platform: result.source,
        // 搜索来源，便于前端区分「QQ 搜到的」和「第三方出的链」
        searchedBy: String(source),
        // 实际命中的曲库条目（歌名/歌手/时长/匹配分），便于核对有没有选错歌
        matched: result.matched || null,
        quality: result.quality,
        bitrate: result.bitrate,
        format: result.format
      }
    });
  } catch (error) {
    res.json({ code: 500, message: error.message, data: null });
  }
});

app.get('/match', async (req, res) => {
  const id = req.query.id;
  const source = req.query.source;
  // 仅 unm 支持：?platform=qq 或 ?platform=qq,kugou
  const platform = req.query.platform;

  if (!id) {
    return res.json({
      code: 400,
      message: 'Missing id parameter',
      data: null
    });
  }

  try {
    const result = await matchID(id, source, platform);
    res.json(result);
  } catch (error) {
    res.json({
      code: 500,
      message: error.message,
      data: null
    });
  }
});

app.post('/match', async (req, res) => {
  const id = req.body.id || req.query.id;
  const source = req.body.source || req.query.source;
  const platform = req.body.platform || req.query.platform;

  if (!id) {
    return res.json({
      code: 400,
      message: 'Missing id parameter',
      data: null
    });
  }

  try {
    const result = await matchID(id, source, platform);
    res.json(result);
  } catch (error) {
    res.json({
      code: 500,
      message: error.message,
      data: null
    });
  }
});

// 根路径
app.get('/', (req, res) => {
  res.sendFile(__dirname + '/public/index.html');
});

// 导出Express app 作为默认导出(Vercel需要)
module.exports = app;

// 导出matchID函数供直接调用
module.exports.matchID = matchID;

// 如果是直接运行此文件，则启动服务器
if (require.main === module) {
  // 解析命令行参数
  const args = process.argv.slice(2);
  
  // 如果有 --help 或 -h 参数，显示帮助信息
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
unblockmusic-utils - 解锁网易云音乐内容的API服务

用法:
  npx . [选项]

选项:
  --port, -p <端口号>  指定服务器端口 (默认: 3000)
  --help, -h          显示此帮助信息

示例:
  npx .               # 使用默认端口3000启动
  npx . --port 8080   # 使用端口8080启动
    `);
    process.exit(0);
  }
  
  // 从命令行参数或环境变量获取端口
  let PORT = process.env.PORT || 3000;
  const portArgIndex = args.findIndex(arg => arg === '--port' || arg === '-p');
  if (portArgIndex !== -1 && args[portArgIndex + 1]) {
    const portFromArgs = parseInt(args[portArgIndex + 1]);
    if (!isNaN(portFromArgs)) {
      PORT = portFromArgs;
    }
  }

  // 显示启动加载动画
  const spinnerChars = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠷', '⠾', '⠧', '⠇', '⠏'];
  let spinnerIndex = 0;
  let spinnerInterval;

  function startSpinner(text) {
    process.stdout.write('\r' + spinnerChars[spinnerIndex] + ' ' + text);
    spinnerIndex = (spinnerIndex + 1) % spinnerChars.length;
  }

  function stopSpinner(success = true, msg = '') {
    if (spinnerInterval) {
      clearInterval(spinnerInterval);
      spinnerInterval = null;
    }
    if (success) {
      console.log('\r✓ ' + msg);
    }
  }

  // 启动加载动画
  startSpinner('Loading modules...');
  spinnerInterval = setInterval(() => startSpinner('Loading modules...'), 80);

  // 预加载模块（让动画显示出来）
  const modulesPath = path.join(__dirname, 'modules');
  const moduleFiles = fs.readdirSync(modulesPath).filter(f => f.endsWith('.js'));
  for (const file of moduleFiles) {
    try {
      require(path.join(modulesPath, file));
    } catch (e) {
      // 忽略错误
    }
  }

  // 切换动画并启动服务器
  startSpinner('Starting server...');

  // 启动服务器
  const server = app.listen(PORT, () => {
    stopSpinner(true, 'Server is running on port ' + PORT);
    console.log('  Visit http://localhost:' + PORT + ' to use the API');
    console.log('  Press Ctrl+C to stop the server');
  });

  // 处理端口冲突等错误
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      const newPort = PORT + 1;
      if (newPort > 3010) { // 避免无限尝试
        logger.error('All ports from ' + PORT + ' to ' + (newPort-1) + ' are busy');
        process.exit(1);
      }
      console.log('\r⚠ Port ' + PORT + ' is busy, trying port ' + newPort + '...');
      setTimeout(() => {
        app.listen(newPort, () => {
          stopSpinner(true, 'Server is running on port ' + newPort);
          console.log('  Visit http://localhost:' + newPort + ' to use the API');
        });
      }, 1000);
    } else {
      stopSpinner(false, '');
      logger.error('Server error: ' + err.message);
    }
  });
  
  // 处理 Ctrl+C 退出
  process.on('SIGINT', () => {
    logger.info('Shutting down server...');
    server.close(() => {
      logger.info('Server closed');
      process.exit(0);
    });
  });
}