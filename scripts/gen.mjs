#!/usr/bin/env node
// image-forge — sequential-fallback image generation.
//
//   T1  gpt-image-2 via Codex CLI   (ChatGPT subscription quota, no API key)
//   T2  generate_image via agy CLI  (Google subscription quota, no API key)
//       --model is passed only if AGY_MODEL is set. An agy whose print mode has no
//       generate_image tool is reason no_image_tool; a rejected model name is a
//       blocked remedy (model_not_available) listing valid names. agy is capped by
//       AGY_TIMEOUT_MS (default 90 s). In auto mode any other agy failure is skipped
//       like an absent tier and remembered 24 h per agy binary (agy-capability.json
//       next to the env file); pinned --tier agy always re-probes and reports blocked.
//   T3  local ComfyUI / Flux        (free, unlimited; offered for install when absent)
//   T4  caller hand-authors SVG     (this script only reports that it got here)
//
// Auto chain = codex -> agy -> comfy. The metered Gemini REST tier is NOT in the
// auto chain: it spends money, so it runs only on an explicit `--tier gemini`.
//
// T1 and T2 are the same shape: a locally installed, already-logged-in agent CLI
// driven headlessly. Reaching for an API key before checking for a local CLI is
// how this script got T2 wrong the first time.
//
// Emits one JSON object on stdout. Exit codes:
//   0  image written (tier = backend name)
//   2  usage
//   3  svg: nothing usable here (or local model declined / infeasible) - hand-author an SVG
//   4  blocked: a backend is installed but off or misconfigured - say what to fix, do NOT draw an SVG
//   5  offer_local: no model installed but this machine could run one - ask the user to
//      install or decline (--decline-local records "no" in the env file)
// Precedence: success > blocked > offer > svg.
// Secrets are read from env/.env and never printed, logged, or put in argv or a URL.
// IMAGE_FORGE_ENV_FILE overrides the env file (read and write); default is <repo>/.env.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { dirname, resolve, basename } from 'node:path';
import { homedir, platform, totalmem } from 'node:os';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CODEX_TIMEOUT_MS = Number(process.env.IMAGE_FORGE_TIMEOUT_MS || 300000);
const attempts = [];

// ---------- helpers ----------

function envFilePath() {
  const o = process.env.IMAGE_FORGE_ENV_FILE;
  return o ? resolve(o) : resolve(ROOT, '.env');
}

function loadDotEnv() {
  const f = envFilePath();
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const v = m[2].trim().replace(/^["']|["']$/g, '');
    if (v && !process.env[m[1]]) process.env[m[1]] = v;
  }
}

// Record "the user said no to a local model" as IMAGE_FORGE_LOCAL=declined.
// Replaces an existing line or appends one; every other byte of the file (other
// lines, line endings, BOM) is kept as is. Read and written as latin1 so bytes
// survive untouched. File contents are never printed.
function writeDeclineRecord() {
  const f = envFilePath();
  const LINE = 'IMAGE_FORGE_LOCAL=declined';
  let text = existsSync(f) ? readFileSync(f).toString('latin1') : '';
  const eol = text.includes('\r\n') ? '\r\n'
    : text.includes('\n') ? '\n'
    : (platform() === 'win32' ? '\r\n' : '\n');
  const parts = text.split(/(\r\n|\n)/); // [line, sep, line, sep, ..., lastLine]
  let replaced = false;
  const out = [];
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const sep = parts[i + 1] ?? '';
    if (/^\s*IMAGE_FORGE_LOCAL\s*=/.test(line)) {
      if (replaced) continue; // collapse duplicates into the single record
      replaced = true;
      out.push(LINE + sep);
    } else {
      out.push(line + sep);
    }
  }
  text = out.join('');
  if (!replaced) {
    if (text.length && !text.endsWith('\n')) text += eol;
    text += LINE + eol;
  }
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, Buffer.from(text, 'latin1'));
  return f;
}

// ---------- hardware probe (only on the rare "nothing installed" path) ----------

function run(bin, args, timeout = 5000) {
  return new Promise((done) => {
    const child = execFile(bin, args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => done({ err, stdout: String(stdout || '') }));
    child.stdin?.end();
  });
}

function findNvidiaSmi() {
  const explicit = process.env.NVIDIA_SMI_BIN;
  if (explicit) return existsSync(explicit) ? explicit : null;
  if (platform() === 'win32') {
    const sys = resolve(process.env.SystemRoot || 'C:\\Windows', 'System32', 'nvidia-smi.exe');
    if (existsSync(sys)) return sys;
  }
  return 'nvidia-smi'; // PATH lookup; ENOENT is handled by the caller
}

async function probeGpu() {
  const bin = findNvidiaSmi();
  if (!bin) return { gpu: null, why: 'nvidia-smi not found' };
  const { err, stdout } = await run(bin, [
    '--query-gpu=name,memory.total,driver_version', '--format=csv,noheader,nounits']);
  if (err) {
    if (err.code === 'ENOENT') return { gpu: null, why: 'nvidia-smi not found' };
    return { gpu: null, why: 'nvidia-smi failed: ' + String(err.killed ? 'timeout' : err.message).slice(0, 100) };
  }
  let best = null;
  for (const line of stdout.split(/\r?\n/)) {
    const c = line.split(',').map((x) => x.trim());
    const vram = Number(c[1]);
    if (c.length < 3 || !Number.isFinite(vram)) continue;
    if (!best || vram > best.vramMB) best = { vendor: 'nvidia', name: c[0], vramMB: Math.round(vram), driver: c[2] };
  }
  return best ? { gpu: best } : { gpu: null, why: 'nvidia-smi gave no usable GPU line' };
}

async function fixedDriveRoots() {
  if (platform() !== 'win32') return ['/'];
  const { err, stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3').DeviceID"]);
  if (!err) {
    const roots = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[A-Za-z]:$/.test(l)).map((l) => l + '\\');
    if (roots.length) return roots;
  }
  const roots = []; // fallback: any lettered volume that answers statfs
  for (const l of 'CDEFGHIJKLMNOPQRSTUVWXYZ') roots.push(l + ':\\');
  return roots;
}

// null = could not be measured (statfs missing or every drive failed).
async function probeDisks() {
  if (typeof statfsSync !== 'function') return null;
  const disks = [];
  for (const root of await fixedDriveRoots()) {
    try {
      const s = statfsSync(root);
      disks.push({ root, freeGB: Math.floor((Number(s.bavail) * Number(s.bsize)) / 2 ** 30) });
    } catch { /* not mounted / not ready */ }
  }
  return disks.length ? disks : null;
}

const MIN_VRAM_MB = 7680;
const MIN_RAM_GB = 16;
const MIN_DISK_GB = 25;
const COMFY_URL_RELEASES = 'https://github.com/comfyanonymous/ComfyUI/releases';
const CKPT_URL = 'https://huggingface.co/Comfy-Org/flux1-schnell';

async function assessLocal() {
  const [g, disks] = await Promise.all([probeGpu(), probeDisks()]);
  const ramGB = Math.round(totalmem() / 2 ** 30);
  const hardware = { platform: platform(), gpu: g.gpu, ramGB, disks };
  const reasons = [];
  const warnings = [];
  if (platform() !== 'win32') reasons.push('automatic local install is offered on Windows only');
  if (!g.gpu) {
    reasons.push(g.why === 'nvidia-smi not found' ? 'no NVIDIA GPU (nvidia-smi not found)' : 'no usable NVIDIA GPU (' + g.why + ')');
  } else if (g.gpu.vramMB < MIN_VRAM_MB) {
    reasons.push(`GPU has ${g.gpu.vramMB} MiB VRAM; need at least ${MIN_VRAM_MB} MiB`);
  } else if (g.gpu.vramMB < 12288) {
    warnings.push(`${Math.round(g.gpu.vramMB / 1024)} GB VRAM: offloads to RAM, ~170 s first image, ~30 s after`);
  }
  if (ramGB < MIN_RAM_GB) reasons.push(`${ramGB} GB RAM; need at least ${MIN_RAM_GB} GB`);
  if (disks === null) {
    warnings.push('free disk space could not be measured; need about ' + MIN_DISK_GB + ' GB free');
  } else if (!disks.some((d) => d.freeGB >= MIN_DISK_GB)) {
    reasons.push(`no fixed drive has ${MIN_DISK_GB} GB free`);
  }
  return { feasible: reasons.length === 0, reasons, warnings, hardware };
}

function installTarget(disks) {
  const sub = 'ai\\ComfyUI_windows_portable';
  if (!disks) return resolve(homedir(), 'ai', 'ComfyUI_windows_portable');
  const roomy = disks.filter((d) => d.freeGB >= MIN_DISK_GB);
  const pick = (roomy.length ? roomy : disks).reduce((a, b) => (b.freeGB > a.freeGB ? b : a));
  return platform() === 'win32' ? pick.root + sub : resolve(pick.root, 'ai', 'ComfyUI_windows_portable');
}

// PNG / JPEG / WebP magic bytes — proves an actual image landed, not a stray text file.
function sniff(buf) {
  if (buf.length > 8 && buf.toString('hex', 0, 8) === '89504e470d0a1a0a') return 'image/png';
  if (buf.length > 3 && buf.toString('hex', 0, 3) === 'ffd8ff') return 'image/jpeg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function verify(path) {
  if (!existsSync(path)) return null;
  const buf = readFileSync(path);
  const mime = sniff(buf);
  return mime ? { mime, bytes: buf.length } : null;
}

// The one place that makes free text safe to put in a result: the user's home
// directory becomes "~" so a pasted result does not carry a username.
function scrub(s) {
  if (typeof s !== 'string') return s;
  const home = homedir();
  let out = s;
  for (const h of new Set([home, home.replace(/\\/g, '/'), home.replace(/\\/g, '\\\\')])) {
    if (h.length > 3) out = out.split(h).join('~').split(h.toLowerCase()).join('~');
  }
  return out;
}

// Last ~300 chars of a backend's own output, with the prompt text removed and
// the home directory scrubbed. Never the command line.
function tailOf(log, redact = []) {
  let t = String(log || '');
  for (const r of redact) if (r && r.length > 3) t = t.split(r).join('[prompt]');
  return scrub(t.trim().slice(-300));
}

function findCodex() {
  const explicit = process.env.CODEX_BIN;
  if (explicit) return existsSync(explicit) ? explicit : null;

  const candidates = [];
  if (platform() === 'win32') {
    const appdata = process.env.APPDATA || resolve(homedir(), 'AppData/Roaming');
    // npm global install vendors the real .exe here. The codex.cmd/.ps1 shims on PATH
    // are NOT usable: execFile runs without a shell and dies with ENOENT on them.
    candidates.push(resolve(
      appdata,
      'npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64',
      'vendor/x86_64-pc-windows-msvc/bin/codex.exe',
    ));
  } else {
    candidates.push('/Applications/ChatGPT.app/Contents/Resources/codex');
    candidates.push(resolve(homedir(), '.npm-global/bin/codex'));
    candidates.push('/usr/local/bin/codex');
  }
  return candidates.find(existsSync) || null;
}

// ---------- T1: Codex / gpt-image-2 ----------

function runCodex(bin, prompt, outPath) {
  const cwd = dirname(outPath);
  const file = basename(outPath);
  const instruction =
    prompt +
    '\n\nSave the result as "' + file + '" in the current working directory. ' +
    'Do not write any other file. $imagegen';
  const args = ['exec', '--skip-git-repo-check', '-C', cwd, '-s', 'workspace-write', instruction];

  return new Promise((done) => {
    const child = execFile(
      bin,
      args,
      { cwd, timeout: CODEX_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const log = (stdout || '') + '\n' + (stderr || '');
        if (/hit your usage limit|usage limit|quota|rate.?limit|429/i.test(log)) {
          const when = /try again at ([^\n.]+)/i.exec(log);
          return done({ ok: false, reason: 'quota_exhausted', retryAfter: when ? when[1].trim() : null });
        }
        if (err && err.killed) return done({ ok: false, reason: 'timeout' });
        const v = verify(outPath);
        if (v) return done({ ok: true, ...v });
        // err.message is the command line (binary path + prompt); show codex's own output instead.
        const tail = tailOf(log, [instruction, prompt]);
        done({ ok: false, reason: err ? 'codex_failed' : 'no_image_written', detail: tail || undefined });
      },
    );
    // Codex reads stdin when it is piped; close it or the run hangs waiting for input.
    child.stdin?.end();
  });
}

// ---------- T2: generate_image via the agy CLI ----------

function findAgy() {
  const explicit = process.env.AGY_BIN;
  if (explicit) return existsSync(explicit) ? explicit : null;
  const candidates = [];
  if (platform() === 'win32') {
    const local = process.env.LOCALAPPDATA || resolve(homedir(), 'AppData/Local');
    candidates.push(resolve(local, 'agy/bin/agy.exe'));
  } else {
    candidates.push(resolve(homedir(), '.local/share/agy/bin/agy'));
    candidates.push('/usr/local/bin/agy');
  }
  return candidates.find(existsSync) || null;
}

// agy is second in the auto chain but only works on accounts that include image
// generation. A failing agy costs up to AGY_TIMEOUT_MS per run, so in auto mode any
// failure except model_not_available (a config error the user must fix) is
// remembered per binary (size + mtime) for 24 h and the chain skips agy meanwhile.
// Delete agy-capability.json to retry sooner. Pinned --tier agy always re-probes.
const AGY_TIMEOUT_MS = Number(process.env.AGY_TIMEOUT_MS || 90000);
const CAP_TTL_MS = 24 * 3600 * 1000;
const capPath = () => resolve(dirname(envFilePath()), 'agy-capability.json');

function binStamp(bin) {
  try {
    const s = statSync(bin);
    return { bin: resolve(bin), size: s.size, mtimeMs: s.mtimeMs };
  } catch {
    return null;
  }
}

// Returns the remembered failure reason, or null.
function cachedAgyFailure(bin) {
  try {
    const rec = JSON.parse(readFileSync(capPath(), 'utf8'));
    const cur = binStamp(bin);
    if (cur && rec.result && rec.result !== 'model_not_available' && rec.bin === cur.bin &&
        rec.size === cur.size && rec.mtimeMs === cur.mtimeMs &&
        Date.now() - Date.parse(rec.at) < CAP_TTL_MS) return String(rec.result);
  } catch { /* no usable record */ }
  return null;
}

function rememberAgyFailure(bin, reason) {
  const cur = binStamp(bin);
  if (!cur) return;
  try {
    mkdirSync(dirname(capPath()), { recursive: true });
    writeFileSync(capPath(), JSON.stringify({ ...cur, result: reason, at: new Date().toISOString() }) + '\n');
  } catch { /* a read-only dir just means no caching */ }
}

function runAgy(bin, prompt, outPath) {
  const cwd = dirname(outPath);
  const file = basename(outPath);
  // --model is passed only when AGY_MODEL is set: model names change between agy
  // releases, and a stale hard-coded default made every run fail before drawing.
  // An agy turn on a Gemini model hangs instead of erroring once its quota is gone,
  // so AGY_MODEL is the escape hatch for that.
  const model = process.env.AGY_MODEL || '';
  const instruction =
    'Use your generate_image tool once to create this image: ' + prompt +
    '\nSave it as "' + file + '" in the current working directory. ' +
    'Do not write any other file. Reply with only DONE, or the exact error text.';
  // --print=<text> must be one argument; a separate arg is swallowed as a flag value.
  const args = [
    ...(model ? ['--model', model] : []),
    '--sandbox',
    '--mode', 'accept-edits',
    '--print-timeout', Math.max(1, Math.ceil(AGY_TIMEOUT_MS / 1000)) + 's',
    '--print=' + instruction,
  ];

  return new Promise((done) => {
    const child = execFile(
      bin,
      args,
      { cwd, timeout: AGY_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const log = (stdout || '') + '\n' + (stderr || '');
        // The tail of agy's own output explains a failure; err.message is only the
        // command line (prompt included) and must never be surfaced.
        const tail = tailOf(log, [instruction, prompt]);
        if (/invalid model selection|not recognized as a known model/i.test(log)) {
          const m = /Available models:?\s*\n?([\s\S]*)/i.exec(log);
          const listed = m ? m[1].trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 15).join(', ') : '';
          return done({
            ok: false,
            reason: 'model_not_available',
            detail: listed ? 'Available models: ' + listed.slice(0, 400) : tail,
            fix: 'agy rejected the model' + (model ? ` "${model}"` : '') + '. Set AGY_MODEL to one of the available models' +
              (listed ? ` (${listed.slice(0, 300)})` : '') + ', or unset AGY_MODEL to let agy choose.',
          });
        }
        if (/generate_image[^\n]*not available|no\s+`?generate_image`?\s+tool|not available in this session'?s declared tools/i.test(log)) {
          return done({ ok: false, reason: 'no_image_tool', detail: 'this agy version has no generate_image tool in print mode' });
        }
        if (/usage limit|quota|resource.?exhausted|429/i.test(log)) {
          return done({ ok: false, reason: 'quota_exhausted' });
        }
        // Google answers an exhausted image backend with a 500, not a 429.
        if (/500 Internal Server Error|"code":\s*500|Internal error encountered/i.test(log)) {
          return done({ ok: false, reason: 'upstream_500' });
        }
        if (/print timeout .* turn in progress/i.test(log)) {
          return done({ ok: false, reason: 'turn_timeout' });
        }
        if (err && err.killed) return done({ ok: false, reason: 'timeout' });
        const v = verify(outPath);
        if (v) return done({ ok: true, ...v });
        done({ ok: false, reason: err ? 'agy_failed' : 'no_image_written', detail: tail || undefined });
      },
    );
    child.stdin?.end();
  });
}

// ---------- locating a ComfyUI that is installed but switched off ----------

// Directory names never worth descending into when hunting for an install.
const SKIP_DIRS = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'users',
  '$recycle.bin', 'system volume information', 'perflogs', 'recovery', 'appdata',
  'node_modules', 'onedrive',
]);

function looksLikeComfy(dir) {
  return existsSync(resolve(dir, 'ComfyUI/main.py')) || existsSync(resolve(dir, 'main.py'));
}

// Only called when the server did not answer, so the cost lands on the rare path.
// Two levels deep: people put it at "D:\ComfyUI_windows_portable" about as often
// as at "D:\ai\ComfyUI_windows_portable", and one level would miss half of them.
function findComfyDir() {
  const explicit = process.env.COMFY_DIR;
  if (explicit) return looksLikeComfy(explicit) ? resolve(explicit) : null;

  const roots = [homedir()];
  if (platform() === 'win32') {
    for (const letter of 'CDEFG') if (existsSync(letter + ':\\')) roots.push(letter + ':\\');
  } else {
    roots.push('/opt', '/usr/local/share');
  }

  const dirsIn = (p) => {
    try {
      return readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      return [];
    }
  };

  for (const root of roots) {
    const top = dirsIn(root);
    for (const e of top) {
      const path = resolve(root, e.name);
      if (/^comfyui/i.test(e.name) && looksLikeComfy(path)) return path;
    }
    for (const e of top) {
      const name = e.name.toLowerCase();
      // Short, non-system folders only — "D:\ai", "D:\tools", not "C:\Windows".
      if (SKIP_DIRS.has(name) || name.startsWith('.') || name.length > 12) continue;
      for (const s of dirsIn(resolve(root, e.name))) {
        const path = resolve(root, e.name, s.name);
        if (/^comfyui/i.test(s.name) && looksLikeComfy(path)) return path;
      }
    }
  }
  return null;
}

function comfyStartCommand(dir) {
  const bat = ['run_nvidia_gpu.bat', 'run_cpu.bat']
    .map((f) => resolve(dir, f))
    .find(existsSync);
  if (bat) return `"${bat}"`;
  const py = resolve(dir, 'python_embeded/python.exe');
  if (existsSync(py)) return `"${py}" -s "${resolve(dir, 'ComfyUI/main.py')}" --listen 127.0.0.1`;
  return `python main.py   (in ${dir})`;
}

// ---------- T2.5: local ComfyUI ----------

// Flux schnell: 4 steps, cfg 1.0, and an SD3-shaped latent. Feeding it a normal
// EmptyLatentImage or a cfg above 1 produces noise, not a worse picture.
function comfyWorkflow(prompt, width, height) {
  const ckpt = process.env.COMFY_CKPT || 'flux1-schnell-fp8.safetensors';
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1', 1] } },
    4: { class_type: 'EmptySD3LatentImage', inputs: { width, height, batch_size: 1 } },
    5: {
      class_type: 'KSampler',
      inputs: {
        seed: Math.floor(Math.random() * 2 ** 48),
        steps: Number(process.env.COMFY_STEPS || 4),
        cfg: 1.0,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1.0,
        model: ['1', 0],
        positive: ['2', 0],
        negative: ['3', 0],
        latent_image: ['4', 0],
      },
    },
    6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    7: { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'banner-forge' } },
  };
}

async function runComfy(prompt, outPath, width, height) {
  const base = process.env.COMFY_URL || 'http://127.0.0.1:8188';

  try {
    await fetch(base + '/system_stats', { signal: AbortSignal.timeout(3000) });
  } catch {
    // "Off" and "never installed" are different answers. Saying the first when the
    // second is true sends someone hunting a process that does not exist; saying
    // the second when the first is true throws away a working GPU.
    const dir = findComfyDir();
    if (!dir) {
      return {
        ok: false,
        reason: 'not_installed',
        detail: `nothing at ${base} and no ComfyUI found on this machine. ` +
          'See the README section on the local tier, or set COMFY_DIR/COMFY_URL if it lives somewhere unusual.',
      };
    }
    return {
      ok: false,
      reason: 'server_not_running',
      detail: `installed at ${dir} but nothing is listening on ${base}`,
      fix: `Start ComfyUI, then retry:\n      ${comfyStartCommand(dir)}` +
        (process.env.COMFY_DIR ? '' : `\n    (put COMFY_DIR=${dir} in .env to skip this search next time)`),
    };
  }

  // Check the checkpoint before submitting. ComfyUI rejects an unknown one with
  // a node-validation error that names the field but not the alternatives, so a
  // user whose model is simply called something else has nothing to act on.
  const wanted = process.env.COMFY_CKPT || 'flux1-schnell-fp8.safetensors';
  try {
    const info = await (await fetch(base + '/object_info/CheckpointLoaderSimple')).json();
    const available = info?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] ?? [];
    if (Array.isArray(available) && !available.includes(wanted)) {
      return {
        ok: false,
        reason: 'checkpoint_not_found',
        detail: available.length
          ? `wanted "${wanted}"; ComfyUI has: ${available.join(', ')}`
          : `wanted "${wanted}"; ComfyUI has no checkpoints at all`,
        fix: available.length
          ? `Set COMFY_CKPT in .env to one of: ${available.join(', ')}`
          : 'Put a .safetensors checkpoint in ComfyUI/models/checkpoints — see the README on the local tier.',
      };
    }
  } catch {
    // The listing is a courtesy. If it cannot be read, submit anyway and let
    // ComfyUI answer — better a real error than a guess about why.
  }

  let promptId;
  try {
    const res = await fetch(base + '/prompt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: comfyWorkflow(prompt, width, height) }),
    });
    if (!res.ok) {
      const body = await res.text();
      return { ok: false, reason: 'rejected_' + res.status, detail: body.slice(0, 300) };
    }
    promptId = (await res.json()).prompt_id;
  } catch (e) {
    return { ok: false, reason: 'submit_failed: ' + String(e.message).slice(0, 120) };
  }

  // No completion webhook, so poll history. Offloading on 8 GB cards is slow;
  // a short budget here reads as a hang rather than a slow render.
  const deadline = Date.now() + Number(process.env.COMFY_TIMEOUT_MS || 600000);
  let entry;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      const h = await (await fetch(base + '/history/' + promptId)).json();
      if (h?.[promptId]) { entry = h[promptId]; break; }
    } catch { /* server busy mid-render; keep polling */ }
  }
  if (!entry) {
    return {
      ok: false,
      reason: 'render_timeout',
      fix: 'The render outlived COMFY_TIMEOUT_MS (' + Number(process.env.COMFY_TIMEOUT_MS || 600000) +
        ' ms). Raise it in .env, or lower COMFY_STEPS / the requested size.',
    };
  }

  const img = Object.values(entry.outputs || {}).flatMap((o) => o.images || [])[0];
  if (!img) {
    const err = entry.status?.messages?.flat?.().join(' ') || '';
    return { ok: false, reason: 'no_image_in_history', detail: String(err).slice(0, 300) || undefined };
  }

  const view = base + '/view?filename=' + encodeURIComponent(img.filename) +
    '&subfolder=' + encodeURIComponent(img.subfolder || '') +
    '&type=' + encodeURIComponent(img.type || 'output');
  const buf = Buffer.from(await (await fetch(view)).arrayBuffer());
  const mime = sniff(buf);
  if (!mime) return { ok: false, reason: 'fetched_bytes_not_an_image' };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, buf);
  return { ok: true, mime, bytes: buf.length };
}

// ---------- T2b: Gemini REST / Nano Banana ----------

async function runGemini(prompt, outPath) {
  const key = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!key) return { ok: false, reason: 'no_api_key' };
  const model = process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';

  let res;
  try {
    res = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
      method: 'POST',
      // Key travels as a header, never in the URL — URLs end up in logs and proxies.
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ['IMAGE'] },
      }),
    });
  } catch (e) {
    return { ok: false, reason: 'network: ' + String(e.message).slice(0, 120) };
  }

  if (!res.ok) {
    // Google's message says *why* (free tier, per-model limit, bad model name);
    // the status alone does not. The body never contains the key.
    let detail = '';
    try {
      const body = await res.json();
      detail = String(body?.error?.message || '').slice(0, 600);
    } catch {
      detail = '';
    }
    return {
      ok: false,
      reason: res.status === 429 ? 'quota_exhausted' : 'http_' + res.status,
      detail: detail || undefined,
    };
  }

  const json = await res.json();
  const part = json?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
  if (!part) return { ok: false, reason: 'no_image_in_response' };

  const buf = Buffer.from(part.inlineData.data, 'base64');
  const mime = sniff(buf);
  if (!mime) return { ok: false, reason: 'response_not_an_image' };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, buf);
  return { ok: true, mime, bytes: buf.length };
}

// ---------- main ----------

const { values } = parseArgs({
  options: {
    prompt: { type: 'string' },
    out: { type: 'string' },
    tier: { type: 'string', default: 'auto' }, // auto | codex | agy | comfy | gemini (gemini only when named)
    size: { type: 'string', default: '1024x1024' },
    'decline-local': { type: 'boolean', default: false },
  },
});

const USAGE = 'usage: gen.mjs --prompt "..." --out path.png [--tier auto|codex|agy|comfy|gemini] [--size WxH] ' +
  '| gen.mjs --decline-local [--prompt "..." --out path.png]   (auto = codex, agy, comfy; gemini only with --tier gemini)';
const declineOnly = values['decline-local'] && !values.prompt && !values.out;
const usageOk = declineOnly || (values.prompt && values.out);

if (usageOk) loadDotEnv();
const outPath = values.out ? resolve(values.out.replace(/^~/, homedir())) : null;
if (usageOk && outPath) mkdirSync(dirname(outPath), { recursive: true });
const started = Date.now();

const wantCodex = values.tier === 'auto' || values.tier === 'codex';
const wantAgy = values.tier === 'auto' || values.tier === 'agy';
const wantComfy = values.tier === 'auto' || values.tier === 'comfy';
const wantGemini = values.tier === 'gemini'; // metered: never part of the auto chain

// Flux wants both sides to be multiples of 16; odd sizes silently distort.
const sizeMatch = /^(\d+)x(\d+)$/.exec(values.size || '');
const width = sizeMatch ? Math.round(Number(sizeMatch[1]) / 16) * 16 : 1024;
const height = sizeMatch ? Math.round(Number(sizeMatch[2]) / 16) * 16 : 1024;

// The only reasons that mean "there is nothing here to fix". Everything else is
// a backend that exists and misbehaved, which the caller must be told about.
const ABSENT = new Set(['binary_not_found', 'no_api_key', 'not_installed', 'no_image_tool']);

function remedyFor(a) {
  if (a.reason === 'quota_exhausted') {
    return a.retryAfter
      ? `subscription quota is spent; it returns at ${a.retryAfter}. Retry then, or use another tier.`
      : 'subscription quota is spent. Retry later, or use another tier.';
  }
  if (a.tier === 'agy' && (a.reason === 'no_image_tool' || a.reason === 'upstream_500')) {
    return (a.reason === 'no_image_tool'
      ? 'this agy version exposes no generate_image tool in print mode, so it cannot draw. '
      : 'the provider failed on its side. ') +
      'Your agy account tier may not include image generation (free accounts lack it); ' +
      'use --tier codex or --tier comfy.';
  }
  if (a.tier === 'agy' && a.reason === 'timeout') {
    return `agy outlived AGY_TIMEOUT_MS (${AGY_TIMEOUT_MS} ms). Raise it, or use --tier codex or --tier comfy.`;
  }
  if (a.reason === 'upstream_500' || a.reason === 'turn_timeout') {
    return 'the provider failed on its side. Retry, or force another tier with --tier.';
  }
  if (a.reason === 'timeout') {
    return `the backend outlived IMAGE_FORGE_TIMEOUT_MS (${CODEX_TIMEOUT_MS} ms). Raise it or use a faster tier.`;
  }
  return `failed with "${a.reason}"${a.detail ? ` — ${a.detail}` : ''}. This tier is present, so the cause is fixable.`;
}

function succeeded(tier, r) {
  console.log(JSON.stringify({
    ok: true,
    tier,
    path: outPath,
    mime: r.mime,
    bytes: r.bytes,
    elapsedMs: Date.now() - started,
    attempts,
  }));
  return true;
}

// Never call process.exit() here. A spawned child's handles may still be closing,
// and tearing the loop down mid-close trips a libuv assertion on Windows
// (src\win\async.c:76) that replaces the real exit code with a crash code.
// Setting exitCode lets the loop drain on its own.
async function main() {
  if (!usageOk) {
    console.log(JSON.stringify({ ok: false, error: USAGE }));
    return 2;
  }

  if (values['decline-local']) {
    let envFile;
    try {
      envFile = writeDeclineRecord();
    } catch (e) {
      console.log(JSON.stringify({ ok: false, error: 'could not record decline: ' + String(e.code || e.message).slice(0, 120) }));
      return 1;
    }
    process.env.IMAGE_FORGE_LOCAL = 'declined';
    if (declineOnly) {
      console.log(JSON.stringify({ ok: true, action: 'local_declined', envFile }));
      return 0;
    }
  }
  const declined = String(process.env.IMAGE_FORGE_LOCAL || '').trim().toLowerCase() === 'declined';

  if (wantCodex) {
    const bin = findCodex();
    if (!bin) {
      attempts.push({ tier: 'codex', ok: false, reason: 'binary_not_found' });
    } else {
      const r = await runCodex(bin, values.prompt, outPath);
      attempts.push({ tier: 'codex', ...r });
      if (r.ok) { succeeded('codex', r); return 0; }
    }
  }

  if (wantAgy) {
    const bin = findAgy();
    if (!bin) {
      attempts.push({ tier: 'agy', ok: false, reason: 'binary_not_found' });
    } else if (values.tier === 'auto' && cachedAgyFailure(bin)) {
      // Pinned --tier agy always re-probes; the auto chain trusts a recent verdict.
      attempts.push({ tier: 'agy', ok: false, reason: cachedAgyFailure(bin), cached: true,
        detail: 'agy failed recently and is skipped for 24 h per agy version; delete agy-capability.json or pin --tier agy to retry now' });
    } else {
      const r = await runAgy(bin, values.prompt, outPath);
      // Remember every failure but a config error; pinned runs refresh it too.
      if (!r.ok && r.reason !== 'model_not_available') rememberAgyFailure(bin, r.reason);
      attempts.push({ tier: 'agy', ...r });
      if (r.ok) { succeeded('agy', r); return 0; }
    }
  }

  if (wantComfy) {
    const r = await runComfy(values.prompt, outPath, width, height);
    // A recorded "no" only applies to the auto chain; naming --tier comfy re-opens the offer.
    const skipOffer = declined && values.tier === 'auto' && r.reason === 'not_installed';
    attempts.push({ tier: 'comfy', ...r, ...(skipOffer ? { declined: true } : {}) });
    if (r.ok) { succeeded('comfy', r); return 0; }
  }

  if (wantGemini) {
    const r = await runGemini(values.prompt, outPath);
    attempts.push({ tier: 'gemini', ...r });
    if (r.ok) { succeeded('gemini', r); return 0; }
  }

  // SVG is the answer to "this machine has no image model", not to "the image
  // model is switched off". Anything present-but-unhappy gets reported as
  // blocked, with what to do about it, because degrading quietly is how a free
  // GPU sits idle while the caller hand-draws a gradient.
  // A tier the caller pinned is never "absent" once its binary ran: they asked for
  // it, so say what is wrong instead of dropping to SVG.
  const pinned = values.tier !== 'auto';
  const remedies = [];
  for (const a of attempts) {
    // In auto, a failing agy is skipped like an absent one (it only works on accounts
    // that include image generation) - except a rejected model name, which is config.
    const skippedAgy = !pinned && a.tier === 'agy' && a.reason !== 'model_not_available';
    const absent = skippedAgy ||
      (ABSENT.has(a.reason) && !(pinned && a.tier === values.tier && a.reason === 'no_image_tool'));
    if (a.ok || absent) continue;
    remedies.push(scrub(`[${a.tier}] ${a.fix || remedyFor(a)}`));
  }
  for (const a of attempts) {
    if (a.detail) a.detail = scrub(a.detail);
    if (a.fix) a.fix = scrub(a.fix);
  }

  if (remedies.length) {
    console.log(JSON.stringify({
      ok: false,
      tier: 'blocked',
      message: 'A backend is installed but did not produce an image. Fix the cause below and retry; ' +
        'do not fall back to SVG.',
      remedies,
      elapsedMs: Date.now() - started,
      attempts,
    }));
    return 4;
  }

  // Nothing present. If ComfyUI is simply not installed, see whether this machine
  // could run it and offer, unless the user already said no (auto chain only).
  const comfyAbsent = attempts.some((a) => a.tier === 'comfy' && a.reason === 'not_installed');
  if (comfyAbsent) {
    const explicit = values.tier === 'comfy';
    const envFile = envFilePath();
    if (declined && !explicit) {
      console.log(JSON.stringify({
        ok: false,
        tier: 'svg',
        message: 'No raster backend is installed on this machine, and a local install was declined earlier. ' +
          'Hand-author an SVG instead.',
        local: { declined: true, envFile },
        elapsedMs: Date.now() - started,
        attempts,
      }));
      return 3;
    }

    const a = await assessLocal();
    if (!a.feasible) {
      console.log(JSON.stringify({
        ok: false,
        tier: 'svg',
        message: 'No raster backend is installed, and this machine cannot run the local model: ' +
          a.reasons.join('; ') + '. Hand-author an SVG.',
        local: { feasible: false, reasons: a.reasons, hardware: a.hardware },
        elapsedMs: Date.now() - started,
        attempts,
      }));
      return 3;
    }

    const target = installTarget(a.hardware.disks);
    const sep = platform() === 'win32' ? '\\' : '/';
    console.log(JSON.stringify({
      ok: false,
      tier: 'offer_local',
      message: 'No image model is installed, but this machine can run one locally (free, unlimited). ' +
        'Ask the user: install, or decline. Do not draw an SVG yet.',
      hardware: a.hardware,
      feasible: true,
      warnings: a.warnings,
      install: {
        target,
        downloadGB: 17.8,
        diskNeededGB: MIN_DISK_GB,
        steps: [
          `download ComfyUI_windows_portable_nvidia.7z from ${COMFY_URL_RELEASES} -> extract to ${target}`,
          `download flux1-schnell-fp8.safetensors from ${CKPT_URL} -> ${target}${sep}ComfyUI${sep}models${sep}checkpoints${sep}`,
          `start: "${target}${sep}run_nvidia_gpu.bat"`,
          `add COMFY_DIR=${target} to ${envFile}`,
          'retry',
        ],
      },
      decline: {
        cli: '--decline-local',
        mcp: { decline_local_install: true },
        envFile,
        effect: 'writes IMAGE_FORGE_LOCAL=declined; later runs skip this offer and return svg. Delete that line to undo.',
      },
      elapsedMs: Date.now() - started,
      attempts,
    }));
    return 5;
  }

  console.log(JSON.stringify({
    ok: false,
    tier: 'svg',
    message: 'No raster backend is installed on this machine. Hand-author an SVG instead.',
    elapsedMs: Date.now() - started,
    attempts,
  }));
  return 3;
}

process.exitCode = await main();
