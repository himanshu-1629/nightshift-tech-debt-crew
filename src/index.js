import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import dotenv from 'dotenv';
import { traced } from '@future-agi/omega-sdk';

dotenv.config();

const SONAR_TOKEN = (process.env.SONAR_TOKEN || '').trim();
const SONAR_PROJECT_KEY = (process.env.SONAR_PROJECT_KEY || '').trim();
const TARGET_REPO_PATH = path.resolve((process.env.TARGET_REPO_PATH || '').trim());
const MAX_ISSUES_PER_RUN = Number.parseInt(process.env.MAX_ISSUES_PER_RUN || '2', 10);
const DELAY_BETWEEN_ISSUES_MS = Number.parseInt(process.env.DELAY_BETWEEN_ISSUES_MS || '5000', 10);
const TIRION_TIMEOUT_MS = 360000;

const SAFE_BIN_DIRS = [
  path.dirname(process.execPath),
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  path.join(os.homedir(), '.local', 'bin'),
  path.join(os.homedir(), '.cargo', 'bin'),
  path.join(os.homedir(), '.npm-global', 'bin'),
];
const BIN_CACHE = new Map();

function resolveBin(name) {
  if (BIN_CACHE.has(name)) return BIN_CACHE.get(name);
  for (const dir of SAFE_BIN_DIRS) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) {
      BIN_CACHE.set(name, candidate);
      return candidate;
    }
  }
  throw new Error(`Executable "${name}" not found in configured safe directories.`);
}

const RUNS_DIR = path.resolve('runs');
const LOG_FILE = path.join(RUNS_DIR, 'night-shift.log');
const STATE_FILE = path.join(RUNS_DIR, 'state.json');
const REPORT_FILE = path.join(RUNS_DIR, 'morning-report.md');

const SENSITIVE_PATH_RE =
  /(^|\/)(\.env(\..+)?|.*(auth|login|jwt|token|secret|security|password|cred|config).*|package(-lock)?\.json|tsconfig.*\.json|dockerfile)$/i;
const SENSITIVE_MSG_RE =
  /\b(auth|secret|credential|password|jwt|token|injection|xss|csrf|hardcoded|crypt|permission)\b/i;

let shuttingDown = false;

fs.mkdirSync(RUNS_DIR, { recursive: true });

function logMessage(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, `${line}\n`, 'utf-8');
}

function handleShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logMessage(`[INTERRUPT] Received ${signal} — preserving atomic checkpoint at ${STATE_FILE}.`);
  process.exit(130);
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertConfig() {
  if (!SONAR_TOKEN || SONAR_TOKEN.includes('your_sonarcloud') || SONAR_TOKEN.includes('dummy')) {
    throw new Error('Set a real SONAR_TOKEN in .env before running.');
  }
  if (!SONAR_PROJECT_KEY) {
    throw new Error('Set SONAR_PROJECT_KEY in .env (e.g., himanshu-1629_ALIGNX).');
  }
  if (!process.env.TARGET_REPO_PATH || !fs.existsSync(path.join(TARGET_REPO_PATH, '.git'))) {
    throw new Error(`TARGET_REPO_PATH is not a valid git repo: ${TARGET_REPO_PATH}`);
  }
}

function saveStateAtomic(state) {
  state.lastUpdatedAt = new Date().toISOString();
  const tmpFile = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf-8');
  fs.renameSync(tmpFile, STATE_FILE);
}

function loadState() {
  if (fs.existsSync(STATE_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
      return {
        startedAt: parsed.startedAt || new Date().toISOString(),
        lastUpdatedAt: parsed.lastUpdatedAt || new Date().toISOString(),
        baseBranch: parsed.baseBranch || null,
        inProgress: parsed.inProgress || null,
        fixed: Array.isArray(parsed.fixed) ? parsed.fixed : [],
        crashRecovered: Array.isArray(parsed.crashRecovered) ? parsed.crashRecovered : [],
        failed: Array.isArray(parsed.failed) ? parsed.failed : [],
        skipped: Array.isArray(parsed.skipped) ? parsed.skipped : [],
      };
    } catch (err) {
      logMessage(`Warning: failed to parse ${STATE_FILE} (${err.message}). Starting fresh state.`);
    }
  }
  return {
    startedAt: new Date().toISOString(),
    lastUpdatedAt: new Date().toISOString(),
    baseBranch: null,
    inProgress: null,
    fixed: [],
    crashRecovered: [],
    failed: [],
    skipped: [],
  };
}

function git(args) {
  return execFileSync(resolveBin('git'), args, {
    cwd: TARGET_REPO_PATH,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function branchExists(name) {
  try {
    git(['show-ref', '--verify', '--quiet', `refs/heads/${name}`]);
    return true;
  } catch {
    return false;
  }
}

function resolveBaseBranch(state) {
  if (state.baseBranch && branchExists(state.baseBranch)) return state.baseBranch;
  if (branchExists('main')) return 'main';
  if (branchExists('master')) return 'master';
  return git(['rev-parse', '--abbrev-ref', 'HEAD']);
}

function getRelativePath(component) {
  if (!component) return '';
  const idx = component.indexOf(':');
  return idx >= 0 ? component.slice(idx + 1) : component;
}

function checkGatekeeper(issue) {
  const relPath = getRelativePath(issue.component);
  const type = issue.type || '';
  const msg = issue.message || '';
  const hasSecurityImpact = Array.isArray(issue.impacts)
    ? issue.impacts.some((i) => i.softwareQuality === 'SECURITY')
    : false;

  if (!relPath || !fs.existsSync(path.join(TARGET_REPO_PATH, relPath))) {
    return { safe: false, relPath, reason: `File missing in local clone: ${relPath || issue.component}` };
  }
  if (type === 'VULNERABILITY' || type === 'SECURITY_HOTSPOT' || hasSecurityImpact) {
    return { safe: false, relPath, reason: `Security issue (${type || 'SECURITY impact'}) left for human review` };
  }
  if (SENSITIVE_PATH_RE.test(relPath)) {
    return { safe: false, relPath, reason: `Sensitive/config path blocked: ${relPath}` };
  }
  if (SENSITIVE_MSG_RE.test(msg)) {
    return { safe: false, relPath, reason: `Sensitive keywords in issue message: ${msg}` };
  }
  return { safe: true, relPath, reason: 'Safe maintainability/reliability issue' };
}

async function scanSonarIssues() {
  logMessage(`Stage 1 (Scanner): Fetching open issues from SonarQube Cloud for ${SONAR_PROJECT_KEY}...`);
  const url =
    `https://sonarcloud.io/api/issues/search?componentKeys=${encodeURIComponent(SONAR_PROJECT_KEY)}` +
    `&statuses=OPEN&ps=100`;

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${SONAR_TOKEN}` },
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`SonarQube API returned ${response.status} ${response.statusText}: ${body.slice(0, 300)}`);
  }

  const data = await response.json();
  const issues = Array.isArray(data.issues) ? data.issues : [];
  logMessage(`Stage 1 (Scanner): Fetched ${issues.length} open issues (total reported: ${data.total ?? issues.length}).`);
  return issues;
}

function mergeSkipped(existing, incoming) {
  const byKey = new Map(existing.map((item) => [item.key, item]));
  for (const item of incoming) {
    byKey.set(item.key, item);
  }
  return Array.from(byKey.values());
}

function runNpmScript(subDirName, scriptName) {
  const subDir = path.join(TARGET_REPO_PATH, subDirName);
  if (!fs.existsSync(path.join(subDir, 'node_modules'))) {
    throw new Error(`Missing ${subDirName}/node_modules — run "npm install" inside ${subDir} first.`);
  }
  logMessage(`Running "npm run ${scriptName}" inside ${subDirName}/...`);
  execFileSync(resolveBin('npm'), ['run', scriptName], {
    cwd: subDir,
    stdio: 'inherit',
  });
}

function validateChangedFiles(changedFiles) {
  const touchedFrontend = changedFiles.some((f) => f.startsWith('frontend/'));
  const touchedBackend = changedFiles.some((f) => f.startsWith('backend/'));
  const sensitiveModified = changedFiles.filter((f) => SENSITIVE_PATH_RE.test(f));

  if (sensitiveModified.length > 0) {
    throw new Error(`Refusing commit: sensitive/config file modified (${sensitiveModified.join(', ')})`);
  }

  if (touchedFrontend) {
    runNpmScript('frontend', 'build');
    const frontendFiles = changedFiles
      .filter((f) => f.startsWith('frontend/') && /\.(t|j)sx?$/i.test(f))
      .map((f) => f.slice('frontend/'.length));
    if (frontendFiles.length > 0) {
      logMessage(`Running scoped oxlint on: ${frontendFiles.join(', ')}`);
      execFileSync(resolveBin('npx'), ['--no-install', 'oxlint', ...frontendFiles], {
        cwd: path.join(TARGET_REPO_PATH, 'frontend'),
        stdio: 'inherit',
      });
    }
  }
  if (touchedBackend) {
    runNpmScript('backend', 'typecheck');
    runNpmScript('backend', 'build');
  }
  const pyFiles = changedFiles.filter((f) => /\.py$/i.test(f));
  if (pyFiles.length > 0) {
    logMessage(`Checking Python syntax on: ${pyFiles.join(', ')}`);
    execFileSync(
      resolveBin('python3'),
      ['-B', '-c', "import ast, sys; [ast.parse(open(p, encoding='utf-8').read(), p) for p in sys.argv[1:]]", ...pyFiles],
      { cwd: TARGET_REPO_PATH, stdio: 'inherit' }
    );
  }
  if (!touchedFrontend && !touchedBackend && pyFiles.length === 0) {
    logMessage('No frontend/, backend/, or Python files touched; skipping workspace build checks.');
  }
}

function cleanupAndReturn(baseBranch) {
  try {
    git(['reset', '--hard', 'HEAD']);
    git(['clean', '-fd']);
  } catch (err) {
    logMessage(`Cleanup warning: ${err.message}`);
  }
  try {
    git(['checkout', baseBranch]);
  } catch (err) {
    logMessage(`Checkout ${baseBranch} warning: ${err.message}`);
  }
}

function processIssue(issue, state, baseBranch, isResume) {
  const issueKey = issue.key || issue.issueKey;
  const relPath = issue.relPath || getRelativePath(issue.component);
  const branchName = `nightshift/fix-${issueKey.toLowerCase()}`;
  const existingBranch = branchExists(branchName);
  const isCrashRecovered = isResume || existingBranch;

  logMessage(
    isCrashRecovered
      ? `Stage 3 (Worker) [CRASH-RECOVERY]: Resuming ${issueKey} on branch ${branchName} (${relPath}:${issue.line || 1})`
      : `Stage 3 (Worker): Processing ${issueKey} on branch ${branchName} (${relPath}:${issue.line || 1})`
  );

  // Persist checkpoint BEFORE invoking Tirion so Ctrl+C leaves a resumable record.
  state.inProgress = {
    issueKey,
    branch: branchName,
    relPath,
    line: issue.line || 1,
    message: issue.message || '',
    type: issue.type || 'CODE_SMELL',
    severity: issue.severity || 'MAJOR',
    startedAt: new Date().toISOString(),
  };
  saveStateAtomic(state);

  try {
    if (existingBranch) {
      git(['checkout', branchName]);
      git(['reset', '--hard', 'HEAD']);
      git(['clean', '-fd']);
    } else {
      git(['checkout', baseBranch]);
      git(['checkout', '-b', branchName]);
    }

    const prompt =
      `Fix SonarQube issue ${issueKey} in ${relPath} around line ${issue.line || 1}: ` +
      `${issue.message}. Make the smallest clean fix only in ${relPath}. ` +
      `Do not touch .env, auth, security, or config files. Do not commit or push.`;

    logMessage(`Spawning tirion CLI for ${issueKey}...`);
    execFileSync(resolveBin('tirion'), ['--prompt', prompt, '--format', 'result-json'], {
      cwd: TARGET_REPO_PATH,
      stdio: 'inherit',
      timeout: TIRION_TIMEOUT_MS,
    });

    if (shuttingDown) return;

    const statusOut = git(['status', '--porcelain']);
    if (!statusOut) {
      logMessage(`No file changes produced for ${issueKey}; reverting to ${baseBranch}.`);
      state.failed.push({
        issueKey,
        relPath,
        reason: 'Tirion produced no diff',
        timestamp: new Date().toISOString(),
      });
      state.inProgress = null;
      cleanupAndReturn(baseBranch);
      saveStateAtomic(state);
      return;
    }

    git(['add', '-A']);
    const changedFiles = git(['diff', '--cached', '--name-only'])
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    tracedValidateChangedFiles(changedFiles);

    git(['commit', '-m', `fix(nightshift): resolve ${issueKey}`, '-m', issue.message || 'Resolve SonarQube issue']);

    let pushed = false;
    try {
      git(['push', '-u', 'origin', branchName]);
      pushed = true;
      logMessage(`Pushed ${branchName} to origin.`);
    } catch (pushErr) {
      logMessage(`Push skipped/failed for ${branchName}: ${pushErr.message}`);
    }

    git(['checkout', baseBranch]);

    const record = {
      issueKey,
      relPath,
      branch: branchName,
      pushed,
      files: changedFiles,
      message: issue.message || '',
      timestamp: new Date().toISOString(),
    };

    if (isCrashRecovered) {
      state.crashRecovered.push(record);
    } else {
      state.fixed.push(record);
    }
    state.inProgress = null;
    saveStateAtomic(state);
    logMessage(`Stage 4 (Verifier): Completed ${issueKey} (${isCrashRecovered ? 'crash-recovered' : 'fixed'}).`);
  } catch (err) {
    if (shuttingDown || err.signal === 'SIGINT' || err.status === 130) {
      logMessage(`[INTERRUPT] Preserving inProgress checkpoint for ${issueKey}.`);
      process.exit(130);
    }
    if (err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM' || err.status === 143) {
      const secs = Math.round(TIRION_TIMEOUT_MS / 1000);
      logMessage(`[TIMEOUT] Tirion timed out on ${issueKey} after ~${secs}s — reverting cleanly and continuing.`);
      state.failed.push({
        issueKey,
        relPath,
        reason: `Tirion timed out after ${secs}s`,
        timestamp: new Date().toISOString(),
      });
      state.inProgress = null;
      cleanupAndReturn(baseBranch);
      saveStateAtomic(state);
      return;
    }
    logMessage(`Issue ${issueKey} failed: ${err.message}`);
    state.failed.push({
      issueKey,
      relPath,
      reason: err.message.slice(0, 300),
      timestamp: new Date().toISOString(),
    });
    state.inProgress = null;
    cleanupAndReturn(baseBranch);
    saveStateAtomic(state);
  }
}

function generateMorningReport(state) {
  const lines = [
    '# Morning Report - Tech Debt Night Crew',
    '',
    `Generated at: ${new Date().toUTCString()}`,
    `Target Repo: \`${TARGET_REPO_PATH}\``,
    `SonarQube Project: \`${SONAR_PROJECT_KEY}\``,
    '',
    '## Summary',
    `- **Fixed Issues:** ${state.fixed.length}`,
    `- **Crash-Recovered Issues:** ${state.crashRecovered.length}`,
    `- **Failed / Reverted Issues:** ${state.failed.length}`,
    `- **Skipped by Risk Gatekeeper:** ${state.skipped.length}`,
    state.inProgress ? `- **Interrupted In-Progress:** ${state.inProgress.issueKey}` : '- **Interrupted In-Progress:** None',
    '',
    '## Fixed Issues',
    state.fixed.length === 0
      ? '_None yet._'
      : state.fixed
          .map((i) => `- **${i.issueKey}** (\`${i.relPath}\` -> \`${i.branch}\`, pushed: ${i.pushed ? 'yes' : 'no'}) at ${i.timestamp}`)
          .join('\n'),
    '',
    '## Crash-Recovered & Resumed Issues',
    state.crashRecovered.length === 0
      ? '_None yet._'
      : state.crashRecovered
          .map((i) => `- **${i.issueKey}** (\`${i.relPath}\` -> \`${i.branch}\`, pushed: ${i.pushed ? 'yes' : 'no'}) at ${i.timestamp}`)
          .join('\n'),
    '',
    '## Failed / Reverted Issues',
    state.failed.length === 0
      ? '_None._'
      : state.failed.map((i) => `- **${i.issueKey}** (\`${i.relPath}\`): ${i.reason}`).join('\n'),
    '',
    '## Skipped Issues (Risk Gatekeeper)',
    state.skipped.length === 0
      ? '_None._'
      : state.skipped.map((i) => `- **${i.key}** (\`${i.relPath}\`): ${i.reason}`).join('\n'),
    '',
  ];

  fs.writeFileSync(REPORT_FILE, lines.join('\n'), 'utf-8');
  logMessage(`Stage 4 (Reporter): Updated ${REPORT_FILE}.`);
}

async function isOnline() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch('https://sonarcloud.io/api/system/status', {
      method: 'GET',
      signal: controller.signal,
    });
    return res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function waitForNetwork(pollMs = 30000) {
  let announced = false;
  while (!shuttingDown) {
    if (await isOnline()) {
      if (announced) logMessage('[NETWORK] Back online — resuming run.');
      return true;
    }
    if (!announced) {
      logMessage(`[NETWORK] Offline or unreachable — pausing and checking every ${pollMs / 1000}s...`);
      announced = true;
    }
    await sleep(pollMs);
  }
  return false;
}

async function pushPendingBranches(state) {
  const pending = [...state.fixed, ...state.crashRecovered].filter(
    (item) => item.pushed === false && item.branch && branchExists(item.branch)
  );
  if (pending.length === 0) return;
  let updated = false;
  for (const item of pending) {
    if (shuttingDown) break;
    try {
      git(['push', '-u', 'origin', item.branch]);
      item.pushed = true;
      updated = true;
      logMessage(`[SYNC] Pushed delayed branch ${item.branch} to origin.`);
    } catch (err) {
      logMessage(`[SYNC] Will retry push later for ${item.branch}: ${err.message}`);
    }
  }
  if (updated) saveStateAtomic(state);
}

const tracedScanSonarIssues = traced(scanSonarIssues, { name: 'scanner.scan_sonar_issues', kind: 'tool' });
const tracedCheckGatekeeper = traced(checkGatekeeper, { name: 'gatekeeper.evaluate_issue', kind: 'chain' });
const tracedValidateChangedFiles = traced(validateChangedFiles, { name: 'verifier.validate_changes', kind: 'tool' });
const tracedProcessIssue = traced(processIssue, { name: 'worker.process_issue', kind: 'agent' });
const tracedGenerateMorningReport = traced(generateMorningReport, { name: 'reporter.generate_morning_report', kind: 'chain' });

async function main() {
  assertConfig();
  logMessage('=== Tech Debt Night Crew Started ===');

  const state = loadState();
  const baseBranch = resolveBaseBranch(state);
  state.baseBranch = baseBranch;
  saveStateAtomic(state);

  const completedKeys = new Set([
    ...state.fixed.map((i) => i.issueKey),
    ...state.crashRecovered.map((i) => i.issueKey),
    ...state.failed.map((i) => i.issueKey),
  ]);

  const queue = [];
  if (state.inProgress && !completedKeys.has(state.inProgress.issueKey)) {
    logMessage(`[CRASH-RECOVERY] Found interrupted issue in state.json: ${state.inProgress.issueKey}`);
    queue.push({ issue: state.inProgress, isResume: true });
  }

  const dirty = git(['status', '--porcelain']);
  if (dirty && queue.length === 0) {
    throw new Error(`Target repo has uncommitted changes on ${git(['rev-parse', '--abbrev-ref', 'HEAD'])}. Clean it before running.`);
  }

  await waitForNetwork();
  if (shuttingDown) return;
  const issues = await tracedScanSonarIssues();
  logMessage(`Stage 2 (Gatekeeper): Evaluating ${issues.length} issues...`);

  const newSkipped = [];
  for (const issue of issues) {
    if (completedKeys.has(issue.key) || state.inProgress?.issueKey === issue.key) {
      continue;
    }
    const verdict = tracedCheckGatekeeper(issue);
    if (verdict.safe) {
      logMessage(`[GATEKEEPER] SAFE ${issue.key} -> ${verdict.relPath}:${issue.line || 1}`);
      queue.push({ issue: { ...issue, relPath: verdict.relPath }, isResume: false });
    } else {
      logMessage(`[GATEKEEPER] SKIP ${issue.key} -> ${verdict.reason}`);
      newSkipped.push({ key: issue.key, relPath: verdict.relPath, reason: verdict.reason });
    }
  }

  state.skipped = mergeSkipped(state.skipped, newSkipped);
  saveStateAtomic(state);

  const toRun = queue.slice(0, MAX_ISSUES_PER_RUN);
  logMessage(`Processing ${toRun.length} issue(s) this run (MAX_ISSUES_PER_RUN=${MAX_ISSUES_PER_RUN}).`);

  const netRetries = new Map();
  for (let i = 0; i < toRun.length; i += 1) {
    if (shuttingDown) break;
    const item = toRun[i];
    const issueKey = item.issue.key || item.issue.issueKey;

    await waitForNetwork();
    if (shuttingDown) break;

    const failedBefore = state.failed.length;
    tracedProcessIssue(item.issue, state, baseBranch, item.isResume);

    if (state.failed.length > failedBefore) {
      const onlineNow = await isOnline();
      const retries = netRetries.get(issueKey) || 0;
      if (!onlineNow && retries < 3) {
        const lastFail = state.failed.pop();
        state.inProgress = {
          issueKey,
          branch: `nightshift/fix-${issueKey.toLowerCase()}`,
          relPath: item.issue.relPath || getRelativePath(item.issue.component),
          line: item.issue.line || 1,
          message: item.issue.message || '',
          type: item.issue.type || 'CODE_SMELL',
          severity: item.issue.severity || 'MAJOR',
          startedAt: new Date().toISOString(),
        };
        saveStateAtomic(state);
        netRetries.set(issueKey, retries + 1);
        logMessage(`[NETWORK] Dropped during ${issueKey} (${lastFail?.reason || 'offline'}) — waiting to retry (${retries + 1}/3).`);
        await waitForNetwork();
        item.isResume = true;
        i -= 1;
        continue;
      }
    }

    await pushPendingBranches(state);
    tracedGenerateMorningReport(state);
    if (i < toRun.length - 1 && DELAY_BETWEEN_ISSUES_MS > 0 && !shuttingDown) {
      logMessage(`Pacing: waiting ${DELAY_BETWEEN_ISSUES_MS}ms before next issue...`);
      await sleep(DELAY_BETWEEN_ISSUES_MS);
    }
  }

  await pushPendingBranches(state);

  tracedGenerateMorningReport(state);
  logMessage('=== Tech Debt Night Crew Completed ===');
}

main().catch((err) => {
  logMessage(`Fatal error: ${err.message}`);
  process.exit(1);
});
