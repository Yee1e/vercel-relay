const http = require('http');

// Vercel Serverless（Node.js runtime）中转：把 xhttp 流量原样转发到后端 VPS。
// Edge Runtime 无法流式转发请求体（会卡住直到 25s 超时），所以改用 Node runtime。
// 目标由环境变量 TARGET_DOMAIN 指定，例如 http://216-195-196-137.nip.io:2096。
module.exports = (req, res) => {
  const targetRaw = process.env.TARGET_DOMAIN;
  if (!targetRaw) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('TARGET_DOMAIN not set');
    return;
  }
  const target = new URL(targetRaw);
  // 只换 path 的前缀，保留后面追加的 session/seq 段；query 也保留。
  // 客户端现在用 stream-one 模式，path 就是精确的 /api/relay.js。
  let path = req.url || '/';
  if (path === '/api/relay.js' || path.startsWith('/api/relay.js/')) {
    path = '/vercel-relay' + path.slice('/api/relay.js'.length);
  }
  const upstream = http.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      method: req.method,
      path,
      headers: {
        ...req.headers,
        host: target.host,
        connection: 'close',
      },
    },
    (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    }
  );
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('upstream error');
  });
  req.pipe(upstream);
};
