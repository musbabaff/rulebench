import { exec, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareBenchmark } from './scorer.js';
import type { BenchmarkComparison, BenchTask, BenchVariant, RuleBenchConfig, TrialResult } from './types.js';

function execAsync(
  command: string,
  options: { cwd: string; timeoutMs: number; env?: NodeJS.ProcessEnv },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    exec(
      command,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, ...options.env },
      },
      (err, stdout, stderr) => {
        const exitCode = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
        resolve({
          exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
  });
}

export function parseTokenMetrics(stdout: string): { tokens: number; usd: number } {
  // Attempt to parse Claude Code / Codex / custom JSON usage objects from stdout
  // Gemini --output-format json can pretty-print a single multi-model summary.
  try {
    const models = JSON.parse(stdout)?.stats?.models;
    if (models && typeof models === 'object') {
      let tokens = 0;
      for (const model of Object.values(models) as { tokens?: { total?: number } }[]) {
        tokens += Number(model?.tokens?.total) || 0;
      }
      if (tokens > 0) return { tokens, usd: 0 };
    }
  } catch {
    // Other CLIs interleave summaries with text or emit JSON lines.
  }
  let aiderTokens = 0;
  let aiderCost = 0;
  for (const match of stdout.matchAll(/^Tokens:\s*([\d,.]+k?) sent,\s*([\d,.]+k?) received\.?[^\n]*$/gim)) {
    for (const count of match.slice(1, 3)) {
      aiderTokens += Math.round(parseFloat(count.replace(/,/g, '')) * (/k$/i.test(count) ? 1000 : 1));
    }
    const cost = /Cost:\s*\$([\d.]+) message/i.exec(match[0]);
    aiderCost += Number(cost?.[1] ?? 0);
  }
  if (aiderTokens > 0) return { tokens: aiderTokens, usd: aiderCost };
  const turns = stdout.split(/\r?\n/).flatMap(line => {
    try {
      const event = JSON.parse(line);
      return event?.type === 'turn.completed' && event.usage ? [event.usage] : [];
    } catch {
      return [];
    }
  });
  if (turns.length) {
    const tokens = turns.reduce((sum, usage) => sum + Number(usage.input_tokens || 0) + Number(usage.output_tokens || 0), 0);
    return { tokens, usd: 0 };
  }
  const lines = stdout.trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const usage = (obj.usage ?? obj) as Record<string, unknown>;
      const input = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
      const output = Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0;
      const total = Number(usage.total_tokens ?? obj.tokens ?? 0) || input + output;
      const usd =
        Number(obj.total_cost_usd ?? obj.cost_usd ?? obj.usd ?? 0) ||
        Number(((input * 3 + output * 15) / 1_000_000).toFixed(4));
      if (total > 0) return { tokens: total, usd };
    } catch {
      // ignore non-JSON lines
    }
  }
  return { tokens: 0, usd: 0 };
}

function readGitDiffStats(worktreeDir: string): {
  files: string[];
  insertions: number;
  deletions: number;
} {
  try {
    // Stage untracked files with intent-to-add so git diff --numstat includes newly created files
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd: worktreeDir,
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean);

    const numstat = execFileSync('git', ['diff', '--numstat'], {
      cwd: worktreeDir,
      encoding: 'utf8',
    }).trim();

    const files = new Set<string>(untracked);
    let insertions = 0;
    let deletions = 0;

    for (const line of numstat.split('\n')) {
      if (!line.trim()) continue;
      const [ins, del, file] = line.split('\t');
      if (file) files.add(file.replaceAll('\\', '/'));
      insertions += Number(ins) || 0;
      deletions += Number(del) || 0;
    }

    for (const u of untracked) {
      try {
        const content = fs.readFileSync(path.join(worktreeDir, u), 'utf8');
        insertions += content.split('\n').length;
      } catch {
        // ignore binary/unreadable
      }
    }

    return { files: [...files].sort(), insertions, deletions };
  } catch {
    return { files: [], insertions: 0, deletions: 0 };
  }
}

function applyVariantRule(repoRoot: string, worktreeDir: string, variant: BenchVariant): void {
  if (!variant.ruleTarget) return;
  const dest = path.join(worktreeDir, variant.ruleTarget);
  if (variant.ruleContent === null) {
    if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });
    return;
  }
  if (typeof variant.ruleContent === 'string') {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, variant.ruleContent, 'utf8');
    return;
  }
  if (variant.ruleSourceFile) {
    const src = path.resolve(repoRoot, variant.ruleSourceFile);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function computeOutOfScope(changedFiles: string[], allowedPaths?: string[], ignoredRuleTarget?: string): string[] {
  const filtered = changedFiles.filter((f) => f !== ignoredRuleTarget);
  if (!allowedPaths || allowedPaths.length === 0) return [];
  return filtered.filter((f) => !allowedPaths.some((prefix) => f === prefix || f.startsWith(`${prefix}/`)));
}

async function runSingleTrial(
  repoRoot: string,
  baseRef: string,
  variant: BenchVariant,
  task: BenchTask,
): Promise<TrialResult> {
  const worktreeDir = path.join(
    os.tmpdir(),
    `rulebench-${variant.id}-${task.id}-${crypto.randomBytes(4).toString('hex')}`,
  );

  execFileSync('git', ['worktree', 'add', '--detach', worktreeDir, baseRef], {
    cwd: repoRoot,
    stdio: 'ignore',
  });

  try {
    applyVariantRule(repoRoot, worktreeDir, variant);

    const renderedCmd = variant.command
      .replaceAll('{{prompt}}', task.prompt.replaceAll('"', '\\"'))
      .replaceAll('{{worktree}}', worktreeDir);

    const started = Date.now();
    const agentRes = await execAsync(renderedCmd, {
      cwd: worktreeDir,
      timeoutMs: task.timeoutMs ?? 120_000,
      env: {
        RULEBENCH_TASK_ID: task.id,
        RULEBENCH_VARIANT_ID: variant.id,
        RULEBENCH_PROMPT: task.prompt,
      },
    });
    const durationMs = Math.max(1, Date.now() - started);

    const verifyRes = await execAsync(task.verifyCommand, {
      cwd: worktreeDir,
      timeoutMs: task.timeoutMs ?? 60_000,
    });

    const diff = readGitDiffStats(worktreeDir);
    const metrics = parseTokenMetrics(agentRes.stdout);
    const outOfScopeFiles = computeOutOfScope(diff.files, task.allowedPaths, variant.ruleTarget);
    const diffWithinMax =
      task.maxDiffLines === undefined || diff.insertions + diff.deletions <= task.maxDiffLines;

    return {
      taskId: task.id,
      taskTitle: task.title,
      variantId: variant.id,
      passed: verifyRes.exitCode === 0 && outOfScopeFiles.length === 0 && diffWithinMax,
      verifyExitCode: verifyRes.exitCode,
      agentExitCode: agentRes.exitCode,
      durationMs,
      tokensUsed: metrics.tokens,
      estimatedUsd: metrics.usd,
      filesChanged: diff.files.filter((f) => f !== variant.ruleTarget).length,
      insertions: diff.insertions,
      deletions: diff.deletions,
      outOfScopeFiles,
      stdoutExcerpt: agentRes.stdout.trim().slice(0, 240),
    };
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', worktreeDir], {
        cwd: repoRoot,
        stdio: 'ignore',
      });
    } catch {
      fs.rmSync(worktreeDir, { recursive: true, force: true });
    }
  }
}

export async function runBenchmark(
  config: RuleBenchConfig,
  repoRoot = process.cwd(),
): Promise<BenchmarkComparison> {
  const resolvedRoot = path.resolve(repoRoot);
  const baseRef = config.baseRef ?? 'HEAD';
  const [control, treatment] = config.variants;
  const trials: TrialResult[] = [];

  for (const task of config.tasks) {
    trials.push(await runSingleTrial(resolvedRoot, baseRef, control, task));
    trials.push(await runSingleTrial(resolvedRoot, baseRef, treatment, task));
  }

  return compareBenchmark(
    config.name,
    { id: control.id, label: control.label },
    { id: treatment.id, label: treatment.label },
    trials,
  );
}

export function createStarterBenchConfig(cwd = process.cwd()): string {
  const target = path.join(cwd, 'rulebench.json');
  const starter: RuleBenchConfig = {
    name: `${path.basename(path.resolve(cwd))} — CLAUDE.md A/B Eval`,
    baseRef: 'HEAD',
    variants: [
      {
        id: 'control',
        label: 'Without CLAUDE.md',
        command: 'claude -p "{{prompt}}" --output-format json',
        ruleTarget: 'CLAUDE.md',
        ruleContent: null,
      },
      {
        id: 'treatment',
        label: 'With CLAUDE.md',
        command: 'claude -p "{{prompt}}" --output-format json',
        ruleTarget: 'CLAUDE.md',
        ruleSourceFile: 'CLAUDE.md',
      },
    ],
    tasks: [
      {
        id: 'fix-edge-case',
        title: 'Handle empty input gracefully with regression test',
        prompt: 'Add empty-input validation to the primary parser and add a unit test. Run tests before finishing.',
        verifyCommand: 'npm test',
        allowedPaths: ['src', 'test'],
        maxDiffLines: 120,
      },
    ],
  };
  fs.writeFileSync(target, `${JSON.stringify(starter, null, 2)}\n`, 'utf8');
  return target;
}
