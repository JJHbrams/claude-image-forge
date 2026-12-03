#!/usr/bin/env node
// image-forge — an MCP server that gives a Claude session image generation.
//
// One tool, generate_image, backed by the tier fallback chain in scripts/gen.mjs:
// Codex gpt-image, then Antigravity (agy), then a local ComfyUI/Flux model
// (offering to install one when absent), and a clear refusal when none are reachable.
// The metered Gemini API runs only when asked for with tier "gemini".
//
// Nothing here resolves against the caller's cwd. An MCP client starts its
// servers wherever it happens to be running — which may be a directory this
// process cannot write to — so paths are anchored to this file, and a relative
// output path is refused rather than quietly written somewhere surprising.
// The failure that motivated this: a sibling server defaulted its state
// directory to "./…", was launched from C:\WINDOWS\system32, and died with a
// bare PermissionError that reached the client as "connection closed".

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { homedir, platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const GEN = resolve(ROOT, 'scripts/gen.mjs');

const NAME = 'image-forge';
const VERSION = '0.1.0';
const PROTOCOL = '2024-11-05';

// Where images land when the caller does not say. Anchored to the user's home,
// never to cwd — see the header.
function defaultOutputDir() {
  if (process.env.IMAGE_FORGE_OUT) return resolve(process.env.IMAGE_FORGE_OUT);
  const base = platform() === 'win32'
    ? (process.env.LOCALAPPDATA || resolve(homedir(), 'AppData/Local'))
    : resolve(homedir(), '.local/share');
  return resolve(base, 'image-forge', 'out');
}

// Refuse rather than guess. A relative path means the caller assumed a cwd, and
// the cwd an MCP server inherits is not the one they were thinking of.
function resolveOutput(requested) {
  if (!requested) {
    const dir = defaultOutputDir();
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15);
    return { path: resolve(dir, `image-${stamp}-${Math.floor(Math.random() * 1e4)}.png`) };
  }
  if (!isAbsolute(requested)) {
    return { error: `output_path must be absolute; got "${requested}". ` +
      'This server does not resolve paths against a working directory.' };
  }
  return { path: resolve(requested) };
}

// ---------------------------------------------------------------------------
// startup checks — fail loudly, on stderr, before speaking protocol
// ---------------------------------------------------------------------------

function preflight() {
  const problems = [];
  if (!existsSync(GEN)) problems.push(`generator missing: ${GEN}`);
  const dir = defaultOutputDir();
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    problems.push(`cannot create output directory ${dir}: ${e.code || e.message}. ` +
      'Set IMAGE_FORGE_OUT to a writable absolute path.');
  }
  if (problems.length) {
    for (const p of problems) process.stderr.write(`[${NAME}] startup failed: ${p}\n`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// the one tool
// ---------------------------------------------------------------------------

const TOOL = {
  name: 'generate_image',
  description:
    'Generate an image from a text prompt and write it to disk. Tries Codex gpt-image, ' +
    'then Antigravity, then a local ComfyUI/Flux model, and reports which one produced the ' +
    'image. If no model is installed but this machine could run one, the result offers a ' +
    'local install: ask the user, then retry or set decline_local_install. Returns the ' +
    'absolute file path. Not for logos or icons — those belong in SVG.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        description: 'What to draw. Be specific about subject, palette, mood and composition. ' +
          'Avoid asking for text in the image; these models render lettering as gibberish.',
      },
      output_path: {
        type: 'string',
        description: 'Absolute path to write the PNG to. Optional; defaults to this ' +
          "server's output directory. Relative paths are refused.",
      },
      size: {
        type: 'string',
        description: 'WIDTHxHEIGHT, e.g. "1216x224". Rounded to multiples of 16. Default 1024x1024.',
      },
      tier: {
        type: 'string',
        description: 'Force one backend (codex, agy, comfy, gemini) instead of trying them in order. ' +
          '"gemini" is the metered API and is never used unless named here.',
      },
      decline_local_install: {
        type: 'boolean',
        description: 'Set true ONLY after the user said no to installing a local image model ' +
          '(after an offer_local result). Records the decision so the offer is not repeated.',
      },
    },
    required: ['prompt'],
  },
};

function runGenerator({ prompt, output_path, size, tier, decline_local_install }) {
  const out = resolveOutput(output_path);
  if (out.error) return Promise.resolve({ ok: false, error: out.error });

  const args = [GEN, '--prompt', prompt, '--out', out.path];
  if (size) args.push('--size', size);
  if (tier) args.push('--tier', tier);
  if (decline_local_install === true) args.push('--decline-local');

  return new Promise((done) => {
    const child = execFile(
      process.execPath, args,
      // cwd is this package, not the caller's: the generator writes nothing
      // relative, but anchoring it keeps the chain honest if that ever changes.
      { cwd: ROOT, timeout: Number(process.env.IMAGE_FORGE_TIMEOUT_MS || 900000), maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const line = String(stdout || '').trim().split('\n').pop();
        try {
          const parsed = JSON.parse(line);
          return done(parsed);
        } catch {
          done({
            ok: false,
            error: 'generator produced no usable result',
            detail: String(stderr || err?.message || '').slice(0, 500),
          });
        }
      },
    );
    child.stdin?.end();
  });
}

function describe(result) {
  if (result.ok) {
    return `Generated via ${result.tier} in ${Math.round((result.elapsedMs || 0) / 1000)}s.\n` +
      `${result.path}\n${result.mime}, ${result.bytes} bytes`;
  }
  const tried = (result.attempts || [])
    .map((a) => `  ${a.tier}: ${a.reason}${a.detail ? ` — ${a.detail}` : ''}`)
    .join('\n');

  // A blocked run is not a licence to substitute an SVG. Something here works and
  // is merely switched off or misconfigured, and only the user can flip it back on.
  if (result.tier === 'blocked') {
    const fixes = (result.remedies || []).map((r) => `  - ${r}`).join('\n');
    return `No image yet — a backend is installed but did not run.\n\nTried:\n${tried}\n\n` +
      `To fix:\n${fixes}\n\n` +
      'Do NOT hand-author an SVG instead. Tell the user exactly what to start or set, ' +
      'and retry once they say it is up.';
  }

  // No model is installed but this machine could run one. The decision is the
  // user's (tens of GB of downloads), so hand it over instead of drawing an SVG.
  if (result.tier === 'offer_local') {
    const hw = result.hardware || {};
    const gpu = hw.gpu ? `${hw.gpu.name}, ${hw.gpu.vramMB} MiB VRAM` : 'no GPU detected';
    const disks = (hw.disks || []).map((d) => `${d.root} ${d.freeGB} GB free`).join(', ') || 'unknown';
    const inst = result.install || {};
    const steps = (inst.steps || []).map((s, i) => `  ${i + 1}. ${s}`).join('\n');
    const warn = (result.warnings || []).map((w) => `  - ${w}`).join('\n');
    const dec = result.decline || {};
    return 'No image model is installed, but this machine can run one locally (free, unlimited).\n\n' +
      `Hardware: ${gpu}; ${hw.ramGB} GB RAM; disks: ${disks}\n` +
      (warn ? `Notes:\n${warn}\n` : '') +
      `\nTo install (about ${inst.downloadGB} GB download, ${inst.diskNeededGB} GB free needed):\n${steps}\n\n` +
      'To decline: call generate_image again with decline_local_install: true ' +
      `(writes IMAGE_FORGE_LOCAL=declined to ${dec.envFile}; delete that line to undo).\n\n` +
      'Ask the user whether to install or decline. Do not draw an SVG yet.';
  }

  if (result.tier === 'svg' && result.local?.declined) {
    return `No backend produced an image.\n${tried}\n\n` +
      'The user declined a local model install earlier. Author an SVG instead.';
  }
  if (result.tier === 'svg' && result.local?.feasible === false) {
    return `No backend produced an image.\n${tried}\n\n` +
      `This machine cannot run the local model: ${(result.local.reasons || []).join('; ')}. ` +
      'Author an SVG instead.';
  }

  return `No backend produced an image.\n${tried || '  ' + (result.error || 'unknown')}` +
    (result.tier === 'svg'
      ? '\n\nNo raster backend is installed on this machine. Author an SVG instead.'
      : '');
}

// ---------------------------------------------------------------------------
// stdio JSON-RPC
// ---------------------------------------------------------------------------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  if (id === undefined || id === null) return; // notification
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  if (id === undefined || id === null) return;
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: NAME, version: VERSION },
      });

    case 'notifications/initialized':
      return;

    case 'tools/list':
      return reply(id, { tools: [TOOL] });

    case 'tools/call': {
      if (params?.name !== TOOL.name) {
        return fail(id, -32602, `unknown tool: ${params?.name}`);
      }
      const args = params.arguments || {};
      if (!args.prompt || typeof args.prompt !== 'string') {
        return reply(id, { isError: true, content: [{ type: 'text', text: 'prompt is required' }] });
      }
      const result = await runGenerator(args);
      return reply(id, {
        // An offer is a question for the user, not a failure.
        isError: !result.ok && result.tier !== 'offer_local',
        content: [{ type: 'text', text: describe(result) }],
      });
    }

    case 'ping':
      return reply(id, {});

    default:
      return fail(id, -32601, `method not found: ${method}`);
  }
}

preflight();

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    // A malformed line is the client's problem, and there is no id to answer.
    process.stderr.write(`[${NAME}] ignoring unparseable line\n`);
    return;
  }
  try {
    await handle(msg);
  } catch (e) {
    fail(msg.id, -32603, String(e?.message || e).slice(0, 300));
  }
});
rl.on('close', () => process.exit(0));
