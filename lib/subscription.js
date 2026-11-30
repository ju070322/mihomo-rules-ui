'use strict';
/**
 * 订阅管理：把 proxy-providers 的"数据源"变成网页可编辑的状态。
 *
 * 三种操作：
 *   1. 设置订阅 URL     -> 3 个 provider 改成 type: http + url + interval，重载
 *   2. 上传 YAML 文件   -> 写入 3 份 provider 缓存，切成 type: file，重载
 *   3. 立即刷新         -> PUT /providers/proxies/{name}
 *
 * 原则：
 *   - 只重写主配置里的 `proxy-providers:` 这一块，其余字节原样保留
 *   - 任何写入都走：校验 -> 备份 -> 写入 -> 重载 -> 回读校验 -> 失败回滚
 *   - URL 属于机密：对外只返回脱敏形式，永不写入日志
 */
const fs = require('node:fs');
const path = require('node:path');
const mihomo = require('./mihomo');
const store = require('./store');
const { yamlLoad, yamlValidateAsync, q } = require('./yamlutil');

const HOME_DIR = path.dirname(mihomo.CONFIG_PATH);
const REMEMBER_FILE = path.join(store.APP_DIR, 'data', 'subscription.json');
const UA = 'clash.meta/v1.19.32';
const PROVIDER_ORDER = ['sub', 'sub-1x', 'sub-2x'];
const DEFAULT_INTERVAL = 3600; // 0 = 从不自动更新（mihomo 里 interval: 0 即不轮询）

/** 把用户传来的 interval 归一化：0 合法（从不），非法值回落到默认。 */
function normalizeInterval(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_INTERVAL;
  return Math.floor(n);
}

function fail(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/* ---------------- 解析 / 生成 proxy-providers 块 ---------------- */

/** 从配置文本里取出 proxy-providers 块（含标题行，不含尾随空行）。 */
function extractBlock(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^proxy-providers:\s*$/.test(l));
  if (start < 0) throw fail(409, '主配置里没有 proxy-providers 块，无法在此管理订阅');
  let end = start + 1;
  while (end < lines.length && !/^[A-Za-z]/.test(lines[end])) end += 1;
  // 回退掉尾随空行（保留块外的空行不动）
  let realEnd = end;
  while (realEnd > start + 1 && lines[realEnd - 1].trim() === '') realEnd -= 1;
  return { start, end, realEnd, text: lines.slice(start, realEnd).join('\n'), lines };
}

/** 解析出每个 provider 的接口名/后缀/路径/当前类型。
 *  注意：这里必须按行解析。曾用正则 `(?=^  key:|\Z)`，而 JS 里 \Z 是字面量 Z，
 *  订阅 URL 的 base64 里恰好出现 Z，导致段落在 URL 中间被截断、override 读不到。 */
function parseProviders(blockText) {
  const out = [];
  let cur = null;
  for (const line of blockText.split('\n')) {
    const prov = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (prov) {
      cur = { name: prov[1], type: 'http', path: null, iface: null, suffix: null, interval: null };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    const f4 = /^    ([a-z][a-z0-9-]*):\s*"?([^"\n]*)"?\s*$/.exec(line);
    if (f4) {
      const [, k, v] = f4;
      if (k === 'type') cur.type = v.trim();
      else if (k === 'path') cur.path = v.trim();
      else if (k === 'interval') { const iv = Number(v.trim()); cur.interval = Number.isFinite(iv) ? iv : null; }
      continue;
    }
    const f6 = /^      ([a-z][a-z0-9-]*):\s*"?([^"\n]*)"?\s*$/.exec(line);
    if (f6) {
      const [, k, v] = f6;
      if (k === 'interface-name') cur.iface = v.trim();
      else if (k === 'additional-suffix') cur.suffix = v.trim();
    }
  }
  if (out.length === 0) throw fail(409, 'proxy-providers 块解析失败（没找到任何 provider）');
  for (const p of out) if (!p.path) p.path = './rules/proxy-providers/' + p.name + '.yaml';
  return out;
}

/** 把上次解析到的 interface-name / additional-suffix 存起来，作为配置块异常时的兜底。 */
function rememberProviders(providers) {
  try {
    writeRemember({ providers: providers.map((p) => ({ name: p.name, iface: p.iface, suffix: p.suffix, path: p.path })) });
  } catch {
    /* 记不住也不影响主流程 */
  }
}

/** 解析结果缺 iface/suffix 时，用记住的元数据补齐（防止配置被意外改坏后丢绑定）。 */
function withRemembered(providers) {
  const snap = (readRemember().providers || []).filter((x) => x && x.name);
  if (snap.length === 0) return providers;
  for (const p of providers) {
    const hit = snap.find((x) => x.name === p.name);
    if (!hit) continue;
    if (!p.iface && hit.iface) p.iface = hit.iface;
    if (!p.suffix && hit.suffix) p.suffix = hit.suffix;
  }
  return providers;
}

/** 生成新的 proxy-providers 块文本。 */
function buildBlock(providers, { mode, url, interval }) {
  const lines = ['proxy-providers:'];
  for (const p of providers) {
    lines.push('  ' + p.name + ':');
    if (mode === 'http') {
      lines.push('    type: http');
      lines.push('    url: ' + q(url));
      lines.push('    path: ' + p.path);
      lines.push('    interval: ' + normalizeInterval(interval));
      lines.push('    proxy: DIRECT');
      lines.push('    header:');
      lines.push('      User-Agent:');
      lines.push('      - ' + q(UA));
    } else {
      lines.push('    type: file');
      lines.push('    path: ' + p.path);
    }
    if (p.iface || p.suffix) {
      lines.push('    override:');
      if (p.iface) lines.push('      interface-name: ' + p.iface);
      if (p.suffix) lines.push('      additional-suffix: ' + q(p.suffix));
    }
  }
  return lines.join('\n');
}

function replaceBlock(text, newBlock) {
  const { start, realEnd, lines } = extractBlock(text);
  const next = lines.slice(0, start).concat(newBlock.split('\n'), lines.slice(realEnd));
  return next.join('\n');
}

/** 从块里取出当前生效的 URL（http 模式时才有）。 */
function currentUrl(blockText) {
  const m = /^\s{4}url:\s*"([^"]*)"/m.exec(blockText) || /^\s{4}url:\s*(\S+)/m.exec(blockText);
  return m ? m[1] : '';
}

/* ---------------- 记住 URL（切成 file 模式后还能切回来） ---------------- */

function readRemember() {
  try {
    return JSON.parse(fs.readFileSync(REMEMBER_FILE, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeRemember(patch) {
  fs.mkdirSync(path.dirname(REMEMBER_FILE), { recursive: true });
  const next = { ...readRemember(), ...patch };
  store.writeAtomic(REMEMBER_FILE, JSON.stringify(next, null, 2));
  return next;
}

function maskUrl(u) {
  if (!u) return '';
  try {
    const parsed = new URL(u);
    const tail = u.slice(-4);
    return parsed.protocol + '//' + parsed.host + '/…' + tail;
  } catch {
    return u.slice(0, 12) + '…';
  }
}

/* ---------------- 状态 ---------------- */

async function providerStatus() {
  const res = await mihomo.call('/providers/proxies');
  const all = (res.data && res.data.providers) || {};
  const out = [];
  for (const name of PROVIDER_ORDER) {
    const p = all[name];
    if (!p) {
      out.push({ name, present: false });
      continue;
    }
    out.push({
      name,
      present: true,
      vehicleType: p.vehicleType,
      type: p.type,
      nodes: (p.proxies || []).length,
      updatedAt: p.updatedAt || null,
      subscriptionInfo: p.subscriptionInfo || null,
    });
  }
  return out;
}

async function status() {
  const text = fs.readFileSync(mihomo.CONFIG_PATH, 'utf8');
  const block = extractBlock(text).text;
  const providers = withRemembered(parseProviders(block));
  const mode = providers[0] && providers[0].type === 'http' ? 'http' : 'file';
  const remembered = readRemember();

  let url = '';
  if (mode === 'http') {
    const m = /^\s+url:\s*"([^"]*)"/m.exec(block) || /^\s+url:\s*(\S+)/m.exec(block);
    url = m ? m[1] : '';
  } else {
    url = remembered.lastUrl || '';
  }
  const intervalMatch = /^\s+interval:\s*(\d+)/m.exec(block);

  let provs = [];
  let providerError = null;
  try {
    provs = await providerStatus();
  } catch (err) {
    providerError = err.message;
  }

  // 订阅流量/到期（mihomo 会把订阅响应头解析进 subscriptionInfo）
  const info = (provs.find((p) => p.subscriptionInfo) || {}).subscriptionInfo || null;

  return {
    ok: true,
    mode,
    urlMasked: maskUrl(url),
    urlConfigured: !!url,
    canRestoreUrl: !!remembered.lastUrl,
    interval: intervalMatch ? Number(intervalMatch[1]) : DEFAULT_INTERVAL,
    autoUpdate: !(intervalMatch && Number(intervalMatch[1]) === 0),
    providers: provs,
    providerError,
    quota: info
      ? {
          usedBytes: (info.Upload || 0) + (info.Download || 0),
          totalBytes: info.Total || 0,
          expireAt: info.Expire ? info.Expire * 1000 : null,
        }
      : null,
    configPath: mihomo.CONFIG_PATH,
  };
}

/* ---------------- 探测订阅 URL ---------------- */

async function probeUrl(url) {
  if (!/^https?:\/\//i.test(url)) throw fail(400, '订阅地址必须是 http(s) 链接');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 20000);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA },
      redirect: 'follow',
      signal: ac.signal,
    });
    if (!res.ok) throw fail(400, '拉取订阅失败：HTTP ' + res.status);
    const text = await res.text();
    if (text.length > 8 * 1024 * 1024) throw fail(400, '订阅内容过大（>8MB），已拒绝');
    const trimmed = text.trimStart();
    if (/^[A-Za-z0-9+/=\r\n]{200,}$/.test(trimmed.slice(0, 400))) {
      throw fail(
        400,
        '订阅返回的疑似是 base64 节点列表，不是 Clash YAML。mihomo 的 proxy-providers 只支持 Clash 格式，' +
          '请用支持 Clash 订阅的链接（或在机场面板里选择 Clash 格式）。',
      );
    }
    if (!/^\s*proxies:/m.test(text) && !/"proxies"\s*:/.test(text)) {
      // 机场对"失效/未激活"的订阅常常返回一段中文提示而不是 YAML，单独识别出来
      const plain = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      if (plain.length > 0 && plain.length < 2000 && /订阅|请登录|后台|有效时间/.test(plain)) {
        throw fail(
          400,
          '订阅链接当前不可用。机场返回：' +
            plain.slice(0, 120) +
            '\n→ 请先在机场后台重新开启/刷新订阅，拿到新链接后填进来，或改用「导入 YAML 文件」。',
        );
      }
      throw fail(400, '返回内容里没有 proxies 段，可能不是 Clash 配置');
    }
    let count = 0;
    try {
      const doc = yamlLoad(text);
      count = Array.isArray(doc && doc.proxies) ? doc.proxies.length : 0;
    } catch (err) {
      throw fail(400, '订阅不是合法 YAML：' + err.message);
    }
    if (count === 0) throw fail(400, '订阅里没有任何节点（proxies 为空）');
    return { ok: true, count };
  } catch (err) {
    if (err && err.status) throw err;
    if (err && err.name === 'AbortError') throw fail(400, '拉取订阅超时（20s）');
    throw fail(400, '拉取订阅失败：' + err.message);
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 应用（写配置 + 重载 + 回滚） ---------------- */

function backupBeforeWrite(text, tag) {
  fs.mkdirSync(store.BACKUP_DIR, { recursive: true });
  const ts = new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, '')
    .slice(0, 14);
  const id = ts + '-' + tag + '-' + Math.random().toString(16).slice(2, 8);
  const file = path.join(store.BACKUP_DIR, 'config.' + id + '.yaml');
  fs.writeFileSync(file, text, 'utf8');
  return { id, file };
}

async function writeConfigAndReload(nextText, originalText) {
  const check = await yamlValidateAsync(nextText);
  if (!check.ok) throw fail(500, '新配置 YAML 校验失败，已放弃写入：' + check.error);

  const backup = backupBeforeWrite(originalText, 'subscription');
  try {
    fs.writeFileSync(mihomo.CONFIG_PATH, nextText, 'utf8');
    await mihomo.reload();
    return backup;
  } catch (err) {
    try {
      fs.writeFileSync(mihomo.CONFIG_PATH, originalText, 'utf8');
      await mihomo.reload();
    } catch {
      /* 尽力而为 */
    }
    throw fail(500, err.message + '（已回滚到修改前的配置）');
  }
}

/** 设置订阅源：mode=http 用 URL，mode=file 用已有缓存文件。 */
async function setSource({ mode, url, interval }) {
  const text = fs.readFileSync(mihomo.CONFIG_PATH, 'utf8');
  const { text: blockText } = extractBlock(text);
  const providers = withRemembered(parseProviders(blockText));
  rememberProviders(providers);

  if (mode === 'http') {
    // 允许只改间隔：没传 url 时沿用当前生效的 URL
    const effectiveUrl = url || currentUrl(blockText);
    if (!effectiveUrl) throw fail(400, '当前不是 URL 模式，请先填写订阅地址');
    url = effectiveUrl;
    const probe = await probeUrl(url);
    const iv = normalizeInterval(interval);
    const nextBlock = buildBlock(providers, { mode: 'http', url, interval: iv });
    const next = replaceBlock(text, nextBlock);
    const backup = await writeConfigAndReload(next, text);
    writeRemember({ lastUrl: url, lastInterval: iv, mode: 'http' });

    // 等 provider 下载完再回读
    const st = await waitProviders();
    return {
      ok: true,
      mode: 'http',
      message:
        iv === 0
          ? `已切换为订阅源：${probe.count} 个节点，已关闭自动更新（可随时手动刷新）`
          : `已切换为订阅自动更新：${probe.count} 个节点，每 ${Math.round(iv / 60)} 分钟更新一次`,
      backup: backup.id,
      providers: st,
    };
  }

  // mode = file：用现有缓存文件
  const nextBlock = buildBlock(providers, { mode: 'file' });
  const next = replaceBlock(text, nextBlock);
  const backup = await writeConfigAndReload(next, text);
  const st = await waitProviders();
  return {
    ok: true,
    mode: 'file',
    message: '已切换为「本地文件」模式（不再自动更新）',
    backup: backup.id,
    providers: st,
  };
}

async function waitProviders(attempts = 20) {
  let last = [];
  for (let i = 0; i < attempts; i += 1) {
    await new Promise((r) => setTimeout(r, 300));
    try {
      last = await providerStatus();
      const ok = last.length === PROVIDER_ORDER.length && last.every((p) => p.present && p.nodes > 0);
      if (ok) return last;
    } catch {
      /* 继续等 */
    }
  }
  return last;
}

/* ---------------- 导入 YAML ---------------- */

async function importYaml(rawText, { keepAuto = false } = {}) {
  if (!rawText || !rawText.trim()) throw fail(400, '文件内容为空');
  if (rawText.length > 8 * 1024 * 1024) throw fail(400, '文件过大（>8MB）');

  let doc;
  try {
    doc = yamlLoad(rawText);
  } catch (err) {
    throw fail(400, '不是合法 YAML：' + err.message);
  }
  const proxies = doc && Array.isArray(doc.proxies) ? doc.proxies : null;
  if (!proxies) {
    throw fail(400, '文件里没有 proxies 段（需要 Clash 格式的配置或节点列表）');
  }
  if (proxies.length === 0) throw fail(400, '文件里 proxies 为空');

  const text = fs.readFileSync(mihomo.CONFIG_PATH, 'utf8');
  const { text: blockText } = extractBlock(text);
  const providers = withRemembered(parseProviders(blockText));
  rememberProviders(providers);

  // 写入 3 份缓存（mihomo 会按 path 读取）
  const written = [];
  for (const p of providers) {
    const full = path.resolve(HOME_DIR, p.path);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    store.writeAtomic(full, rawText);
    written.push(path.basename(full));
  }

  let modeChanged = false;
  if (!keepAuto) {
    // 切到 file 模式：否则下一次定时更新会覆盖导入的内容
    const nextBlock = buildBlock(providers, { mode: 'file' });
    const next = replaceBlock(text, nextBlock);
    await writeConfigAndReload(next, text);
    modeChanged = true;
  } else {
    // 保持 http 模式：强制刷新一次，让 mihomo 读不到新文件也不会报错
    await refreshProviders();
  }

  const st = await waitProviders();
  return {
    ok: true,
    count: proxies.length,
    files: written,
    mode: modeChanged ? 'file' : 'http',
    message:
      '已导入 ' +
      proxies.length +
      ' 个节点' +
      (modeChanged ? '，并切换为「本地文件」模式（不再自动更新）' : '，已触发刷新（下次订阅更新会覆盖）'),
    providers: st,
  };
}

async function refreshProviders() {
  const text = fs.readFileSync(mihomo.CONFIG_PATH, 'utf8');
  const providers = withRemembered(parseProviders(extractBlock(text).text));
  const results = [];
  for (const p of providers) {
    const r = await mihomo.call('/providers/proxies/' + encodeURIComponent(p.name), { method: 'PUT', timeout: 40000 });
    results.push({ name: p.name, ok: r.ok, status: r.status });
  }
  const st = await waitProviders();
  return { ok: results.every((r) => r.ok), results, providers: st };
}

module.exports = { status, setSource, importYaml, refreshProviders, probeUrl, extractBlock, parseProviders, buildBlock, replaceBlock, normalizeInterval };
