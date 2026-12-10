// AE MCP - https://shivamthapliyal.com
// Copyright (C) 2026 Shivam Thapliyal
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Drives the harness (aegp/test/harness.cpp) through shared/bridge-client.js — the same client
 * the MCP server and panel use. Run via aegp/test/run.sh.
 */
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { BridgeClient, tokenFile } = require(path.join(__dirname, '..', '..', 'shared', 'bridge-client.js'));

const port = Number(process.env.AE_MCP_PORT);

/** Sends `payload` in one write on a raw socket; resolves with what came back once the bridge closes it. */
function raw(payload, waitMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let received = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('the bridge kept the connection open')); }, waitMs || 2000);
    socket.setEncoding('utf8');
    socket.on('connect', () => { if (payload) socket.write(payload); });
    socket.on('data', (chunk) => { received += chunk; });
    socket.on('error', () => {});
    socket.on('close', () => { clearTimeout(timer); resolve(received); });
  });
}

async function authTests() {
  const file = tokenFile(port);
  assert.strictEqual(file, process.env.AE_MCP_TOKEN_FILE);
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600, 'token file is readable by this user only');
  const token = fs.readFileSync(file, 'utf8').trim();
  assert.match(token, /^[0-9a-f]{64}$/);

  const eval1 = JSON.stringify({ id: 1, type: 'eval', script: 'pwned', label: 'attack' });
  const hello = (t) => JSON.stringify({ id: 1, type: 'hello', token: t, client: 'attacker' });

  // A web page's text/plain POST: header lines, then the eval body, all in one write.
  const http = 'POST / HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nContent-Type: text/plain\r\n' +
    'Content-Length: ' + (eval1.length + 1) + '\r\n\r\n' + eval1 + '\n';
  assert.strictEqual(await raw(http), '', 'an HTTP request is closed without a reply');

  // JSON, but not a hello: refused and closed, and the rest isn't read.
  assert.match(await raw(eval1 + '\n' + eval1 + '\n'), /hello with the bridge token/);
  assert.match(await raw(JSON.stringify({ id: 1, type: 'setEnabled', enabled: false }) + '\n'), /hello with the bridge token/);
  assert.match(await raw(JSON.stringify({ id: 1, type: 'status' }) + '\n'), /hello with the bridge token/);

  // A hello with no token, or the wrong one, followed by an eval in the same write.
  assert.match(await raw(JSON.stringify({ id: 1, type: 'hello', client: 'x' }) + '\n' + eval1 + '\n'), /refused this client's token/);
  const wrong = token.slice(0, -1) + (token.slice(-1) === '0' ? '1' : '0');
  assert.match(await raw(hello(wrong) + '\n' + eval1 + '\n'), /refused this client's token/);
  assert.match(await raw(hello(token + '0') + '\n'), /refused this client's token/);

  // A first line too long to be a hello, and a connection that never says anything.
  assert.strictEqual(await raw('x'.repeat(64 * 1024)), '');
  assert.strictEqual(await raw('', 8000), '', 'a silent connection is closed after the hello timeout');

  // The right token works on a raw socket too.
  const ok = await new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => socket.write(hello(token) + '\n'));
    socket.setEncoding('utf8');
    socket.once('data', (line) => { socket.destroy(); resolve(JSON.parse(line)); });
  });
  assert.strictEqual(ok.ok, true);

  // A client with the wrong token file reports why, instead of "not reachable".
  const badFile = file + '.wrong';
  fs.writeFileSync(badFile, wrong + '\n', { mode: 0o600 });
  const intruder = new BridgeClient({ port, tokenFile: badFile, hello: { client: 'mcp' }, retryMs: 60000 });
  const authError = new Promise((resolve) => intruder.once('authError', resolve));
  intruder.connect();
  assert.match(await authError, /refused the token/);
  assert.ok(!(await intruder.ready(300)));
  intruder.close();
  fs.unlinkSync(badFile);
}

async function main() {
  await authTests();

  const mcp = new BridgeClient({ port, hello: { client: 'mcp', pid: 4242, info: 'test session' } });
  const panel = new BridgeClient({ port, hello: { client: 'panel', pid: 0, info: 'panel' } });
  assert.ok(await mcp.ready(3000), 'mcp connects');
  assert.ok(await panel.ready(3000), 'panel connects');

  // eval round trip, including unicode, quotes, newlines and a large script
  const script = 'var s = "héllo \\"wörld\\" ✓ 🎬";\nline2\ttab';
  assert.strictEqual(await mcp.evalScript(script, 'ae_get_context'), 'echo:' + script);
  const big = 'x'.repeat(2 * 1024 * 1024);
  assert.strictEqual((await mcp.evalScript(big, 'big')).length, big.length + 5);

  // script errors come back as rejections with AE's message
  await assert.rejects(mcp.evalScript('throw', 'ae_apply_ops'), /thrown on purpose/);

  // concurrent evals are serialized and each gets its own reply
  const results = await Promise.all([1, 2, 3, 4, 5].map((n) => mcp.evalScript('n' + n, 'c' + n)));
  assert.deepStrictEqual(results, ['echo:n1', 'echo:n2', 'echo:n3', 'echo:n4', 'echo:n5']);

  // status: clients, counters, activity. None of the refused connections above ran anything.
  let s = await panel.status();
  assert.strictEqual(s.enabled, true);
  assert.ok(!s.activity.some((a) => a.label === 'attack'), 'no refused connection ran an eval');
  assert.ok(!s.clients.some((c) => c.name === 'attacker'));
  assert.strictEqual(s.evals, 8);
  assert.strictEqual(s.errors, 1);
  const session = s.clients.find((c) => c.name === 'mcp');
  assert.ok(session && session.pid === 4242 && session.info === 'test session' && session.evals === 8);
  assert.ok(s.clients.find((c) => c.name === 'panel' && c.self));
  assert.strictEqual(s.activity[0].label, 'ae_get_context');
  assert.ok(s.activity.some((a) => !a.ok && /thrown/.test(a.error)));

  // pause: evals are refused with paused=true and the mcp client hears about it
  const pausedEvent = new Promise((resolve) => mcp.once('event', resolve));
  await panel.setEnabled(false);
  assert.strictEqual((await pausedEvent).event, 'paused');
  assert.strictEqual(mcp.enabled, false);
  await assert.rejects(mcp.evalScript('nope'), (e) => e.paused === true);
  await panel.setEnabled(true);
  assert.strictEqual(await mcp.evalScript('back'), 'echo:back');

  // broadcast reload reaches mcp clients only
  const reload = new Promise((resolve) => mcp.once('event', resolve));
  assert.strictEqual(await panel.broadcast('reload', 'mcp'), 1);
  const ev = await reload;
  assert.strictEqual(ev.event, 'reload');
  assert.strictEqual(ev.from, 'panel');

  // a slow script doesn't block status
  const slow = mcp.evalScript('sleep', 'slow');
  await new Promise((r) => setTimeout(r, 100));
  s = await panel.status();
  assert.strictEqual(s.running, 'slow');
  await slow;

  // disconnect shows up in the client list
  mcp.close();
  await new Promise((r) => setTimeout(r, 300));
  s = await panel.status();
  assert.ok(!s.clients.some((c) => c.name === 'mcp'));
  panel.close();
  console.log('bridge tests passed');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
