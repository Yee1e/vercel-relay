// Vercel 中转版 Edge Function（最小可用版）
// 作用：把发到本函数的请求原样转发到后端 Xray 的 xhttp inbound，
// 再把后端响应流式传回客户端。TLS 由 Vercel 终结，后端走明文 HTTP。
//
// 链路：客户端 -> TLS:443 relay 域名 -> Vercel Edge -> HTTP TARGET_DOMAIN:2096
//        -> 后端 Xray xhttp inbound -> 出口是后端服务器的 IP
//
// 注意：
// - 本文件不含任何后端域名 / IP / UUID，全部由环境变量 TARGET_DOMAIN 传入。
// - 不记录请求体、不记录任何日志到外部，只在缺配置时返回 500 说明。
// - 不要用 rewrites / redirects 做这件事：Vercel rewrites 是静态反代，
//   不适合做带 body 的流式转发；Edge Function 才是可控的转发点。

export const config = {
  runtime: 'edge',
};

export default async function handler(req) {
  const target = process.env.TARGET_DOMAIN;

  if (!target) {
    return new Response(
      'relay misconfigured: TARGET_DOMAIN is not set. ' +
        'Set it in the Vercel dashboard (Project Settings -> Environment Variables), ' +
        'e.g. http://backend.example.com:2096',
      { status: 500 },
    );
  }

  // 308 循环自检：TARGET_DOMAIN 绝不能指向本函数自己的域名。
  // 若后端域名解析后等于当前请求的 Host，说明配错了，直接拒绝，
  // 否则 Vercel 会把请求转发给自己，无限循环直到超时。
  let targetUrl;
  try {
    targetUrl = new URL(target);
  } catch {
    return new Response(
      'relay misconfigured: TARGET_DOMAIN is not a valid URL: ' + target,
      { status: 500 },
    );
  }
  const reqHost = new URL(req.url).host;
  if (targetUrl.host === reqHost) {
    return new Response(
      'relay misconfigured: TARGET_DOMAIN points at this relay itself (' +
        reqHost +
        '). That loops forever (308 / timeout). ' +
        'TARGET_DOMAIN must be the backend Xray server domain, ' +
        'not a *.vercel.app domain of this project.',
      { status: 500 },
    );
  }

  // 只换 path 的前缀，保留后面追加的段：
  // xhttp 客户端会在 path 后面追加 session id 和序号（/api/relay.js/<session>/<seq>），
  // 后端靠这些段识别会话；整段改成 '/vercel-relay' 会把 session 砍掉，后端直接 404。
  // 所以只把开头的 /api/relay.js 换成 /vercel-relay，其余原样保留；
  // 已经是 /vercel-relay 开头的（经 rewrite 来的）不动；query 也保留。
  const upstream = new URL(req.url);
  upstream.protocol = targetUrl.protocol;
  upstream.host = targetUrl.host;
  if (upstream.pathname === '/api/relay.js' || upstream.pathname.startsWith('/api/relay.js/')) {
    upstream.pathname = '/vercel-relay' + upstream.pathname.slice('/api/relay.js'.length);
  }

  // 原样透传请求头；Host 由 fetch 按 upstream 自动重写。
  // 注意：不要把 Vercel 自身的内部头（如 x-vercel-*）原样透传给后端，
  // 这里只删掉 hop-by-hop 头，其余保留。
  const headers = new Headers(req.headers);
  for (const h of [
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
  ]) {
    headers.delete(h);
  }

  let upstreamResp;
  try {
    upstreamResp = await fetch(upstream.toString(), {
      method: req.method,
      headers,
      // GET / HEAD 没有 body；其余方法把请求体以流的方式直接转发，
      // 不读进内存、不缓冲整个 body。
      body:
        req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
      // Edge runtime 的 fetch 默认 duplex 需要显式声明（部分版本）；
      // 若部署报 "duplex" 相关错误，升级运行时或改用 Node.js runtime。
      duplex: 'half',
    });
  } catch (err) {
    // 后端连不上（最常见：后端 2096 没在听、域名未解析、防火墙未放行）。
    return new Response(
      'relay upstream error: cannot reach TARGET_DOMAIN (' +
        targetUrl.host +
        '). Check that the backend Xray xhttp inbound is listening on port 2096. ' +
        String(err && err.message ? err.message : err),
      { status: 502 },
    );
  }

  // 流式返回：直接把上游 Response.body 交给 Response，不缓冲。
  // 响应头原样透传，同样去掉 hop-by-hop 头。
  const respHeaders = new Headers(upstreamResp.headers);
  for (const h of [
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
  ]) {
    respHeaders.delete(h);
  }

  return new Response(upstreamResp.body, {
    status: upstreamResp.status,
    statusText: upstreamResp.statusText,
    headers: respHeaders,
  });
}
