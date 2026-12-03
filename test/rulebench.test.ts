import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { discoverRuleFiles, estimateTokens, lintRuleContent } from '../src/lint.js';
import { renderComparisonMarkdown, renderLintMarkdown, renderScorecardSvg } from '../src/report.js';
import { parseTokenMetrics, runBenchmark } from '../src/runner.js';
import { compareBenchmark } from '../src/scorer.js';
import type { RuleBenchConfig, TrialResult } from '../src/types.js';

describe('rulebench hygiene linter', () => {
  it('flags contradictions, stale file paths, duplicates, vague filler, and context bloat', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebench-lint-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/real.ts'), 'export const x = 1;\n');

      const messy = [
        '# Agent Rules',
        '- Always use tabs for indentation.',
        '- Indent with 2 spaces everywhere.',
        '- Never mock external APIs in tests.',
        '- Always mock network calls.',
        '- Write clean code and follow best practices.',
        '- Check `src/real.ts` and `src/deleted-ghost.ts` before edits.',
        '- Always keep pull requests small and focused on one task.',
        '- Always keep pull requests small and focused on one task.',
      ].join('\n');

      const report = lintRuleContent(messy, { filePath: 'CLAUDE.md', repoRoot: tmp });
      assert.equal(report.contradictions.length, 2);
      assert.deepEqual(report.stalePaths, ['src/deleted-ghost.ts']);
      assert.ok(report.findings.some((f) => f.ruleId === 'duplicate-instruction'));
      assert.ok(report.findings.some((f) => f.ruleId === 'vague-filler'));
      assert.ok(report.score < 60);
      assert.ok(estimateTokens(messy) > 40);

      fs.writeFileSync(path.join(tmp, 'CLAUDE.md'), '# Lean\nRun `pnpm verify` before committing.\n');
      const discovered = discoverRuleFiles(tmp);
      assert.deepEqual(discovered, ['CLAUDE.md']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('gives an A grade to a lean, concrete, verifiable rule file', () => {
    const clean = [
      '# Project Rules',
      '- Run `pnpm verify` before opening any pull request.',
      '- Keep zero runtime dependencies in `package.json`.',
      '- Never commit secrets or credentials.',
    ].join('\n');
    const report = lintRuleContent(clean);
    assert.equal(report.grade, 'A');
    assert.equal(report.score, 100);
    assert.equal(report.findings.length, 0);
    assert.ok(renderLintMarkdown([report]).includes('RuleBench Hygiene Audit'));
  });

  it('flags broken relative markdown links while ignoring valid links and external URLs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebench-links-'));
    try {
      fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'docs/GUIDE.md'), '# Guide\n');
      const content = [
        '# Rules',
        'See [Valid](./docs/GUIDE.md#intro) and [External](https://example.com/missing.md).',
        'See [Broken](./docs/MISSING.md) for details.',
        'Run `pnpm test` before committing.',
      ].join('\n');
      const report = lintRuleContent(content, { filePath: 'CLAUDE.md', repoRoot: tmp });
      assert.deepEqual(report.stalePaths, ['./docs/MISSING.md']);
      assert.equal(report.findings.filter((f) => f.ruleId === 'stale-path-reference').length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('rulebench isolated git worktree A/B runner & scorer', () => {
  it('runs real Control vs Treatment trials in isolated git worktrees and proves RuleLift', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rulebench-git-'));
    try {
      execFileSync('git', ['init', '-q', '--initial-branch', 'main'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: repoDir });

      fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'src/math.js'), 'export const add = (a, b) => a - b;\n', 'utf8');
      fs.writeFileSync(
        path.join(repoDir, 'test.mjs'),
        "import assert from 'node:assert/strict';\nimport { add } from './src/math.js';\nassert.equal(add(2, 3), 5);\n",
        'utf8',
      );
      // Simulated agent script: only produces the exact right fix + fewer tokens when CLAUDE.md is present!
      fs.writeFileSync(
        path.join(repoDir, 'fake-agent.mjs'),
        [
          "import fs from 'node:fs';",
          "const hasRule = fs.existsSync('CLAUDE.md');",
          "if (hasRule) {",
          "  fs.writeFileSync('src/math.js', 'export const add = (a, b) => a + b;\\n');",
          "  console.log(JSON.stringify({ usage: { input_tokens: 4000, output_tokens: 900 }, total_cost_usd: 0.025 }));",
          "} else {",
          "  fs.writeFileSync('src/math.js', 'export const add = (a, b) => a * b;\\n');",
          "  console.log(JSON.stringify({ usage: { input_tokens: 9500, output_tokens: 2100 }, total_cost_usd: 0.06 }));",
          "}",
        ].join('\n'),
        'utf8',
      );

      execFileSync('git', ['add', '.'], { cwd: repoDir });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir });

      const config: RuleBenchConfig = {
        name: 'Math Fix Rule Test',
        baseRef: 'HEAD',
        variants: [
          {
            id: 'control',
            label: 'No CLAUDE.md',
            command: 'node fake-agent.mjs',
            ruleTarget: 'CLAUDE.md',
            ruleContent: null,
          },
          {
            id: 'treatment',
            label: 'With CLAUDE.md',
            command: 'node fake-agent.mjs',
            ruleTarget: 'CLAUDE.md',
            ruleContent: '# Rule\nAlways run `node test.mjs` to verify `src/math.js`.\n',
          },
        ],
        tasks: [
          {
            id: 'fix-add',
            title: 'Fix add(a, b) bug',
            prompt: 'Fix add() in src/math.js',
            verifyCommand: 'node test.mjs',
            allowedPaths: ['src'],
          },
        ],
      };

      const result = await runBenchmark(config, repoDir);
      assert.equal(result.control.passedCount, 0);
      assert.equal(result.treatment.passedCount, 1);
      assert.equal(result.deltas.passRatePct, 100);
      assert.ok(result.deltas.tokensPct < 0, 'Treatment should use fewer tokens');
      assert.equal(result.verdict, 'KEEP RULE');
      assert.ok(result.ruleLiftScore > 50);

      const svg = renderScorecardSvg(result);
      assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
      assert.ok(!svg.includes(' & '));
      assert.ok(renderComparisonMarkdown(result).includes('KEEP RULE'));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('flags REGRESSES — DROP when treatment worsens pass rate', () => {
    const trials: TrialResult[] = [
      { taskId: 't1', taskTitle: 'Task', variantId: 'a', passed: true, verifyExitCode: 0, agentExitCode: 0, durationMs: 1000, tokensUsed: 5000, estimatedUsd: 0.02, filesChanged: 1, insertions: 5, deletions: 2, outOfScopeFiles: [], stdoutExcerpt: '' },
      { taskId: 't1', taskTitle: 'Task', variantId: 'b', passed: false, verifyExitCode: 1, agentExitCode: 0, durationMs: 1800, tokensUsed: 9000, estimatedUsd: 0.05, filesChanged: 3, insertions: 40, deletions: 10, outOfScopeFiles: ['README.md'], stdoutExcerpt: '' },
    ];
    const comp = compareBenchmark('Regression Check', { id: 'a', label: 'Base' }, { id: 'b', label: 'Bloated' }, trials);
    assert.equal(comp.verdict, 'REGRESSES — DROP');
    assert.ok(comp.ruleLiftScore < 0);
  });
});

describe('CLI usage summaries', () => {
  it('sums Codex turns without double-counting cached input', () => {
    const turn = '{"type":"turn.completed","usage":{"input_tokens":12,"cached_input_tokens":4,"output_tokens":3}}';
    assert.deepEqual(parseTokenMetrics([turn, turn].join('\n')), { tokens: 30, usd: 0 });
  });
  it('adds Gemini model totals from pretty-printed JSON', () => {
    const models = { first: { tokens: { total: 17 } }, second: { tokens: { total: 5 } } };
    assert.deepEqual(parseTokenMetrics(JSON.stringify({ stats: { models } }, null, 2)), { tokens: 22, usd: 0 });
  });
  it('reads Aider abbreviated counts and per-message cost', () => {
    assert.deepEqual(parseTokenMetrics('Tokens: 1.2k sent, 35 received. Cost: $0.02 message, $0.04 session.'), { tokens: 1235, usd: 0.02 });
  });
});
