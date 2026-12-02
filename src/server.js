'use strict';
/* server.js — 本地 OpenAI 兼容桥（127.0.0.1 only）
 * POST /v1/chat/completions  流式/非流式
 * GET  /v1/models、/health
 * POST /capture、/newchat     调试/抓包
 * 除 /health 外全部要求 Bearer <token>。
 */
const http = require('http');
const { URL } = require('url');
const crypto = require('crypto');
const { contentToText, openAIChunk, conversationKey, newChunkId } = require('./adapter');

function sseChunk(id, model, delta, finishReason) {
  const d = Object.assign({}, delta || {});
  if (finishReason) d.finish_reason = finishReason;
  return 'data: ' + JSON.stringify(openAIChunk(id, model, Math.floor(Date.now() / 1000), d)) + '\n\n';
}

function makeServer(opts) {
  const { queue, state, log, token, port, limits } = opts;

  function send(res, status, obj, extraHeaders) {
    const body = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
    const headers = Object.assign(
      { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'connection': 'close' },
      extraHeaders || {}
    );
    res.writeHead(status, headers);
    res.end(body);
  }

  function authed(req) {
    if (!token) return true;
    const h = req.headers['authorization'] || '';
    if (h === 'Bearer ' + token) return true;
    const h2 = req.headers['x-ds-bridge-token'];
    return h2 === token;
  }

  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > (limit || 4 * 1024 * 1024)) {
          reject(new Error('body-too-large'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    let u;
    try {
      u = new URL(req.url, 'http://127.0.0.1');
    } catch (e) {
      return send(res, 400, { error: { message: 'bad-url' } });
    }
    const path = u.pathname.replace(/\/+$/, '') || '/';
    const started = Date.now();
    try {
      if (path === '/health' || path === '/v1/health') {
        return send(res, 200, {
          ok: true,
          port,
          loggedIn: !!state.status.loggedIn,
          busy: !!state.status.busy,
          queueLength: queue.length(),
          pendingRelays: state.reqCounter || 0,
          pageUrl: state.status.url,
          defaultModel: process.env.DS_BRIDGE_MODEL || 'deepseek-chat',
          uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
          limits: limits || { maxInputChars: 40000, maxInputTokens: 52000 },
        });
      }

      if (!authed(req)) {
        return send(res, 401, { error: { message: 'invalid bearer token' } });
      }

      if (path === '/v1/models' && req.method === 'GET') {
        return send(res, 200, {
          object: 'list',
          data: [
            { id: 'deepseek-chat', object: 'model', created: 0, owned_by: 'deepseek-web' },
            { id: 'deepseek-reasoner', object: 'model', created: 0, owned_by: 'deepseek-web' },
          ],
        });
      }

      if (path === '/v1/chat/completions' && req.method === 'POST') {
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw || '{}');
        } catch (e) {
          return send(res, 400, { error: { message: 'invalid json body' } });
        }
        const id = 'chatcmpl-' + crypto.randomBytes(8).toString('hex');
        const model = String(body.model || process.env.DS_BRIDGE_MODEL || 'deepseek-chat');
        state.lastModel = model;
        const stream = !!body.stream;
        const abortFlag = { aborted: false };
        res.on('close', () => {
          abortFlag.aborted = true;
        });
        if (stream) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'close',
            'x-accel-buffering': 'no',
          });
          res.write(sseChunk(id, model, { role: 'assistant' }));
        }
        let assembled = '';
        let result;
        try {
          result = await queue.enqueue({
            messages: Array.isArray(body.messages) ? body.messages : [],
            extra: body.extra || {},
            onThink: (t) => {
              if (abortFlag.aborted || !t) return;
              if (!stream) return;
              res.write(sseChunk(id, model, { reasoning_content: t }));
            },
            onChunk: (text) => {
              if (abortFlag.aborted) return;
              if (!stream) {
                assembled += text;
                return;
              }
              res.write(sseChunk(id, model, { content: text }));
            },
            signal: abortFlag,
          });
        } catch (e) {
          if (e && e.tooLarge) result = { ok: false, error: String((e && e.message) || e), tooLarge: true };
          else throw e;
        }
        if (abortFlag.aborted) {
          try {
            res.end();
          } catch (e) {}
          return;
        }
        if (!result.ok) {
          const too = !!result.tooLarge;
          const msg = too ? String(result.error || 'input too large') : 'upstream error: ' + (result.error || 'unknown');
          if (stream) {
            res.write('data: ' + JSON.stringify({ error: { message: msg, type: too ? 'input_too_large' : 'upstream_error' } }) + '\n\n');
            res.write('data: [DONE]\n\n');
            return res.end();
          }
          return send(res, too ? 413 : 502, { error: { message: msg, type: too ? 'input_too_large' : 'upstream_error' } });
        }
        if (stream) {
          res.write(sseChunk(id, model, {}, 'stop'));
          res.write('data: [DONE]\n\n');
          return res.end();
        }
        return send(res, 200, {
          id,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              message: result.think
                ? { role: 'assistant', content: result.text, reasoning_content: result.think }
                : { role: 'assistant', content: result.text },
              finish_reason: 'stop',
            },
          ],
          conversation_key: conversationKey(body.messages),
          usage: {
            prompt_tokens: -1,
            completion_tokens: -1,
            total_tokens: -1,
          },
        });
      }

      if (path === '/capture' && req.method === 'POST') {
        state.captureArmed = true;
        state.captured = [];
        return send(res, 200, { ok: true, hint: '下次在页面发一条消息即抓取' });
      }

      if (path === '/captured' && req.method === 'GET') {
        return send(res, 200, { ok: true, events: state.captured || [] });
      }

      if (path === '/newchat' && req.method === 'POST') {
        const r = await state.runtimeSendCmd({ type: 'newChat' }, 180000);
        if (!r.ok) return send(res, 502, { error: { message: r.error || 'newchat failed' } });
        return send(res, 200, { ok: true, url: r.url, manual: !!r.manual });
      }

      /* 唤起登录：把桥持有的 Chrome 窗口前置并导航到目标站点。
       * 插件在 assertReady 看到 loggedIn=false 时自动调它；用户也可手动调用。 */
      if (path === '/login' && (req.method === 'POST' || req.method === 'GET')) {
        const fn = state.openLogin;
        if (!fn) return send(res, 503, { error: { message: 'engine-not-ready' } });
        const r = await fn();
        const s = state.status || {};
        if (!r || r.ok === false) return send(res, 502, { error: { message: (r && r.error) || 'login-open failed' } });
        return send(res, 200, {
          ok: true,
          url: r.url,
          loggedIn: !!s.loggedIn,
          hint: '已在桥的 Chrome 窗口打开 chat.deepseek.com；登录一次后登录态会持久保存，之后无需再登录',
        });
      }

      return send(res, 404, { error: { message: 'not found: ' + path } });
    } catch (e) {
      log('server error', path, e && e.message);
      if (!res.headersSent) send(res, 500, { error: { message: String((e && e.message) || e) } });
      else {
        try {
          res.end();
        } catch (e2) {}
      }
    } finally {
      log('http', req.method, path, Date.now() - started + 'ms', 'q=' + queue.length());
    }
  });

  server.on('error', (e) => {
    log('server error', e && e.code || e && e.message);
  });
  return server;
}

module.exports = { makeServer };