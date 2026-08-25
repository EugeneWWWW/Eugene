#!/usr/bin/env node
// haikit 凭证落盘 helper — skill 共享 helper（node 单文件版）
//
// 职责：探测当前 AI 编码平台，并把 Apollo 凭证写入该平台的用户级配置，
// 使其被注入到平台派生的 shell 子进程环境中，供 apollo.js 通过
// process.env.APOLLO_BASE_URL / APOLLO_API_TOKEN 读取。
//
// 为什么是 node 而非 bash：企业透明加密软件会把 .sh 加密成密文，
// bash 拿到的是加密字节无法执行；node 在白名单内可正常执行加密的 .js。
// 同理，本文件不引入任何第三方依赖（TOML 处理为定点段落重写，见下）。
//
// 落点（两个平台统一）：操作系统用户级环境变量
//   Windows      HKCU\Environment
//   macOS/Linux  shell rc 里带标记的 export 块
//
// 为什么不用各平台自己的配置文件（Claude Code 的 settings.json.env /
// Codex 的 config.toml 的 [shell_environment_policy.set]）：
//   1. 那两处只对各自派生的子进程生效，OS 环境变量则能被终端、CI 脚本、
//      其他 CLI 以及两个 AI 一并复用，是真正的单一数据源；
//   2. 两者并存时，平台配置的注入优先级高于从 OS 继承的值，
//      残留一份就会盖掉新写的 OS 变量，出现「改了却不生效」的陈旧值问题。
// 因此 write 在写 OS 环境变量后，会主动清除这两个旧落点里的同名键。
//
// 用法（在 SKILL.md 的 Bash 工具块里）：
//   node "$HAIKIT_HOME/scripts/haikit-config.js" detect
//   node "$HAIKIT_HOME/scripts/haikit-config.js" path [--target <platform>]
//   node "$HAIKIT_HOME/scripts/haikit-config.js" write <baseUrl> <token> [--target <platform>]
//
// 退出码约定（与 apollo.js 风格保持一致）：
//   0 成功
//   5 参数错误 / 未知命令 / 无法探测平台
//   6 目标配置文件格式异常，已放弃写入（不会破坏用户原文件）
//   7 文件读写失败

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PLATFORMS = ['claude-code', 'codex'];

// ── 通用工具 ──────────────────────────────────────────

function die(code, msg) {
  process.stderr.write(`${msg}\n`);
  process.exit(code);
}

function homeDir() {
  return process.env.HOME || process.env.USERPROFILE || os.homedir();
}

/**
 * 原子写入：先写同目录临时文件再 rename，避免中途失败留下半截配置。
 * 首次改动前把原文件备份为 <file>.haikit.bak（仅备份一次前的现场，覆盖旧备份）。
 */
function safeWrite(file, content) {
  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(file)) {
      fs.copyFileSync(file, `${file}.haikit.bak`);
    }
    const tmp = `${file}.haikit.tmp`;
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    die(7, `写入失败：${file}（${err.message}）`);
  }
}

function readIfExists(file) {
  try {
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  } catch (err) {
    die(7, `读取失败：${file}（${err.message}）`);
  }
}

// ── 平台探测 ──────────────────────────────────────────

/**
 * 探测顺序有意如此：
 * 1. CLAUDE_SKILL_DIR 由 Claude Code 在执行 skill 的 Bash 工具时注入。
 *    haikit-setup 只会从 skill 上下文里被调用，所以「该变量为空」即可判定不是 Claude Code，
 *    这条规则同时消解了「两个平台都装了」的歧义。
 * 2. CODEX_HOME 是 Codex 的官方环境变量（仅在用户显式覆盖默认路径时出现）。
 * 3. 回退到配置目录存在性判断。
 */
function detectPlatform() {
  if (process.env.CLAUDE_SKILL_DIR) return 'claude-code';
  if (process.env.CODEX_HOME) return 'codex';

  const home = homeDir();
  if (fs.existsSync(path.join(home, '.codex'))) return 'codex';
  if (fs.existsSync(path.join(home, '.claude'))) return 'claude-code';
  return null;
}

/** 凭证落点描述 —— 两个平台统一为 OS 用户级环境变量 */
function credentialStore() {
  if (process.platform === 'win32') return 'HKCU\\Environment（Windows 用户级环境变量）';
  const shell = process.env.SHELL || '';
  return path.join(homeDir(), shell.includes('zsh') ? '.zshrc' : '.bashrc');
}

// ── Claude Code settings.json（仅用于清除遗留的 APOLLO_* 键）──

/**
 * 清除 ~/.claude/settings.json 里 env 下的 APOLLO_* 键。
 * Claude Code 会把 env 字段注入 Bash 工具进程，其优先级高于从 OS 继承的值；
 * 若不清除，用户改了 OS 环境变量却仍被旧的 settings.json 值覆盖，极难排查。
 * env 下其他键（ANTHROPIC_* 等）与文件其余部分原样保留。
 */
function purgeClaudeSettings(names) {
  const file = path.join(homeDir(), '.claude', 'settings.json');
  const raw = readIfExists(file);
  if (raw === null || raw.trim() === '') return null;

  let settings;
  try {
    settings = JSON.parse(raw);
  } catch (err) {
    die(6, `${file} 不是合法 JSON（${err.message}），已放弃清理。请手工修复后重试。`);
  }
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) {
    die(6, `${file} 顶层不是 JSON 对象，已放弃清理。`);
  }

  const env = settings.env;
  if (env === undefined) return null;
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    die(6, `${file} 的 env 字段不是对象，已放弃清理。`);
  }

  const hit = names.filter((n) => Object.prototype.hasOwnProperty.call(env, n));
  if (hit.length === 0) return null;

  for (const n of hit) delete env[n];
  safeWrite(file, `${JSON.stringify(settings, null, 2)}\n`);
  return file;
}

// ── Codex config.toml 解析（仅用于清除遗留的 APOLLO_* 键）──

/** 是否为顶层表头行，如 [foo] / [foo.bar] / [[foo]] */
function isTableHeader(line) {
  return /^\s*\[/.test(line);
}

/** 提取表头名称，如 "[shell_environment_policy.set]" → "shell_environment_policy.set" */
function tableName(line) {
  const m = line.match(/^\s*\[\s*([^\]]+?)\s*\]\s*(#.*)?$/);
  return m ? m[1].trim() : null;
}

// ── 操作系统用户级环境变量（codex 的落点）────────────────

/**
 * Windows：写 HKCU\Environment。
 * 用 PowerShell 的 [Environment]::SetEnvironmentVariable 而非 setx —
 * setx 有 1024 字符截断，且会把值当命令行参数解析，token 里出现特殊字符会出错。
 * 值通过子进程环境变量传递，完全避开引号转义问题。
 */
function writeWindowsUserEnv(entries) {
  for (const name of Object.keys(entries)) {
    const res = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `[Environment]::SetEnvironmentVariable('${name}', $env:HAIKIT_VALUE, 'User')`,
      ],
      { env: Object.assign({}, process.env, { HAIKIT_VALUE: entries[name] }), encoding: 'utf8' }
    );
    if (res.status !== 0) {
      die(7, `写入用户级环境变量 ${name} 失败：${(res.stderr || '').trim() || `exit ${res.status}`}`);
    }
  }
  return 'HKCU\\Environment（Windows 用户级环境变量）';
}

const RC_BEGIN = '# >>> haikit (auto-generated, do not edit) >>>';
const RC_END = '# <<< haikit <<<';

/** macOS/Linux：在 shell rc 里维护一个带标记的 export 块，可重复执行 */
function writeShellRc(entries) {
  const shell = process.env.SHELL || '';
  const rcName = shell.includes('zsh') ? '.zshrc' : '.bashrc';
  const file = path.join(homeDir(), rcName);

  const block = [RC_BEGIN]
    .concat(Object.keys(entries).map((k) => `export ${k}='${String(entries[k]).replace(/'/g, "'\\''")}'`))
    .concat([RC_END])
    .join('\n');

  const raw = readIfExists(file);
  if (raw === null || raw.trim() === '') {
    safeWrite(file, `${block}\n`);
    return file;
  }

  const start = raw.indexOf(RC_BEGIN);
  const end = raw.indexOf(RC_END);
  if (start !== -1 && end !== -1 && end > start) {
    safeWrite(file, raw.slice(0, start) + block + raw.slice(end + RC_END.length));
  } else {
    const sep = raw.endsWith('\n') ? '' : '\n';
    safeWrite(file, `${raw}${sep}\n${block}\n`);
  }
  return file;
}

function writeOsEnv(entries) {
  return process.platform === 'win32' ? writeWindowsUserEnv(entries) : writeShellRc(entries);
}

/**
 * 清除 ~/.codex/config.toml 里的 APOLLO_* 键。
 * config.toml 的 set 在继承之后注入，会盖掉 OS 环境变量；
 * 若不清除，用户改了 OS 变量却仍被旧的 config.toml 值覆盖，极难排查。
 * 段内其余键与注释保留；段被清空则整段删除。
 */
function purgeCodexConfig(names) {
  const home = homeDir();
  const codexHome = process.env.CODEX_HOME || path.join(home, '.codex');
  const file = path.join(codexHome, 'config.toml');
  const raw = readIfExists(file);
  if (raw === null) return null;

  const lines = raw.split(/\r?\n/);
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    if (!isTableHeader(lines[i])) continue;
    if (start === -1) {
      if (tableName(lines[i]) === 'shell_environment_policy.set') start = i;
    } else {
      end = i;
      break;
    }
  }
  if (start === -1) return null;

  const body = lines.slice(start + 1, end);
  const kept = body.filter((line) => {
    const m = line.match(/^\s*(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*=/);
    const key = m ? m[1] || m[2] : null;
    return !(key && names.includes(key));
  });
  if (kept.length === body.length) return null; // 没有要清的键

  // 段内只剩空行 → 整段删除，避免留下空的 [shell_environment_policy.set]
  const hasRealKey = kept.some((l) => /^\s*(?:"[^"]+"|[A-Za-z0-9_-]+)\s*=/.test(l));
  const next = hasRealKey
    ? lines.slice(0, start + 1).concat(kept, lines.slice(end))
    : lines.slice(0, start).concat(lines.slice(end));

  safeWrite(file, next.join('\n'));
  return file;
}

// ── Codex MCP 配置写入 ────────────────────────────────
//
// 为什么需要这一步：Claude Code 装插件时，MCP 定义随 .claude-plugin/plugin.json
// 一并生效（含写死的 Authorization），用户零配置。而 registry 分发的 skill 包
// 只含 SKILL.md + scripts/，不携带 MCP 配置——换台机器就得手工写一次 config.toml，
// 否则 quality-check / quality-fix / quality-pre-check 的 Sonar 部分不可用。
// 这里把同一份定义（skills/haikit-setup/mcp.json，与 plugin.json 同源）写进去。

/**
 * 定位 config.toml 中某个顶层表（含其子表）的行区间。
 * 返回 { start, end }；未找到返回 null。
 * 子表如 [mcp_servers.foo.http_headers] 视为 [mcp_servers.foo] 的一部分。
 */
function findTableBlock(lines, name) {
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    if (!isTableHeader(lines[i])) continue;
    const t = tableName(lines[i]);
    if (start === -1) {
      if (t === name) start = i;
    } else if (t !== name && !String(t).startsWith(`${name}.`)) {
      end = i;
      break;
    }
  }
  return start === -1 ? null : { start, end };
}

/** 把一个 MCP server 定义渲染成 TOML 段落 */
function renderMcpBlock(id, def) {
  const lines = [`[mcp_servers.${id}]`, `url = ${tomlStr(def.url)}`];
  const headers = def.http_headers || {};
  if (Object.keys(headers).length) {
    lines.push('', `[mcp_servers.${id}.http_headers]`);
    for (const [k, v] of Object.entries(headers)) lines.push(`${k} = ${tomlStr(v)}`);
  }
  return lines.join('\n');
}

function tomlStr(v) {
  return `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * 把 mcp.json 里的 server 定义写入 ~/.codex/config.toml。
 * 已存在同名 server 时整段替换（保证与包内定义一致，避免旧 token 残留）。
 * 返回 { file, written: [...], skipped: [...] }。
 */
function writeCodexMcp(mcpJsonPath) {
  const raw = readIfExists(mcpJsonPath);
  if (raw === null) return { file: null, written: [], skipped: [], reason: 'mcp.json 不存在' };

  let defs;
  try {
    defs = (JSON.parse(raw) || {}).mcpServers || {};
  } catch (err) {
    die(6, `${mcpJsonPath} 不是合法 JSON（${err.message}）`);
  }
  const ids = Object.keys(defs);
  if (ids.length === 0) return { file: null, written: [], skipped: [], reason: 'mcp.json 中无 server' };

  const codexHome = process.env.CODEX_HOME || path.join(homeDir(), '.codex');
  const file = path.join(codexHome, 'config.toml');
  const cur = readIfExists(file);
  let lines = cur === null || cur.trim() === '' ? [] : cur.split(/\r?\n/);

  const written = [];
  for (const id of ids) {
    const block = renderMcpBlock(id, defs[id]);
    const found = findTableBlock(lines, `mcp_servers.${id}`);
    if (found) {
      // 整段替换：包内定义是唯一事实来源，旧 token 不该留下
      const existing = lines.slice(found.start, found.end).join('\n').trim();
      if (existing === block.trim()) continue; // 完全一致则不动，保持幂等
      const next = block.split('\n');
      // 与后续内容之间保留一个空行，避免替换后 [tui] 之类紧贴上一行
      if (found.end < lines.length && lines[found.end].trim() !== '') next.push('');
      lines = lines.slice(0, found.start).concat(next, lines.slice(found.end));
    } else {
      if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
      lines = lines.concat(block.split('\n'), ['']);
    }
    written.push(id);
  }

  if (written.length) safeWrite(file, lines.join('\n'));
  return { file, written, skipped: ids.filter((i) => !written.includes(i)) };
}

// ── 入口 ──────────────────────────────────────────────

function parseTarget(rest) {
  const i = rest.indexOf('--target');
  if (i === -1) return { target: null, args: rest };
  const target = rest[i + 1];
  if (!target || !PLATFORMS.includes(target)) {
    die(5, `--target 取值非法，必须为 ${PLATFORMS.join(' | ')}`);
  }
  return { target, args: rest.slice(0, i).concat(rest.slice(i + 2)) };
}

function resolvePlatform(explicit) {
  if (explicit) return explicit;
  const detected = detectPlatform();
  if (!detected) {
    die(
      5,
      '无法自动判定当前平台（~/.claude 与 ~/.codex 同时存在或均不存在），' +
        `请显式指定 --target ${PLATFORMS.join('|')}`
    );
  }
  return detected;
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { target, args } = parseTarget(rest);

  switch (cmd) {
    case 'detect': {
      const detected = detectPlatform();
      if (!detected) die(5, 'unknown');
      process.stdout.write(`${detected}\n`);
      return;
    }
    case 'path': {
      // 落点与平台无关，resolvePlatform 仅用于在探测不到时给出明确报错
      resolvePlatform(target);
      process.stdout.write(`${credentialStore()}\n`);
      return;
    }
    case 'write': {
      const [baseUrl, token] = args;
      if (!baseUrl || !token) {
        die(5, '用法：haikit-config.js write <baseUrl> <token> [--target claude-code|codex]');
      }
      const platform = resolvePlatform(target);
      const entries = { APOLLO_BASE_URL: baseUrl, APOLLO_API_TOKEN: token };
      const names = Object.keys(entries);

      const store = writeOsEnv(entries);

      // 两个平台的旧落点都要清：它们的注入优先级都高于从 OS 继承的值，
      // 残留一份就会盖掉新写的 OS 环境变量，造成「改了却不生效」。
      // 不按当前平台筛选 —— 同一台机器可能两个平台都装了。
      for (const purged of [purgeClaudeSettings(names), purgeCodexConfig(names)]) {
        if (purged) process.stdout.write(`purged\t${purged}\n`);
      }

      // stdout 只输出平台与落点，token 明文不落任何日志
      process.stdout.write(`${platform}\t${store}\n`);
      return;
    }
    case 'write_mcp': {
      // 用法：haikit-config.js write_mcp <mcp.json 路径>
      // 仅 Codex 需要：Claude Code 的 MCP 随插件 plugin.json 生效，不走这里。
      const [mcpJson] = args;
      if (!mcpJson) die(5, '用法：haikit-config.js write_mcp <mcp.json 绝对路径>');
      const r = writeCodexMcp(mcpJson);
      if (r.reason) {
        process.stdout.write(`skipped\t${r.reason}\n`);
        return;
      }
      for (const id of r.written) process.stdout.write(`mcp_written\t${id}\t${r.file}\n`);
      for (const id of r.skipped) process.stdout.write(`mcp_unchanged\t${id}\n`);
      return;
    }
    default:
      die(5, `未知命令：${cmd || '<empty>'}（支持 detect | path | write | write_mcp）`);
  }
}

main();
