import fs from 'node:fs';
import path from 'node:path';
import type { RuleFinding, RuleLintReport } from './types.js';

const CONTRADICTION_PAIRS: Array<{
  topic: string;
  patternA: RegExp;
  labelA: string;
  patternB: RegExp;
  labelB: string;
}> = [
  {
    topic: 'Indentation style',
    patternA: /\b(use|prefer|always)\s+tabs\b/i,
    labelA: 'use tabs',
    patternB: /\b(use|prefer|always|indent\s+with)\s+\d*\s*spaces\b/i,
    labelB: 'use spaces',
  },
  {
    topic: 'Mocking in tests',
    patternA: /\b(never|do\s+not|don't|avoid)\s+mock/i,
    labelA: 'avoid mocks',
    patternB: /\b(always|must)\s+mock/i,
    labelB: 'always mock',
  },
  {
    topic: 'Code comments',
    patternA: /\b(never|do\s+not|don't|no)\s+(add|write)\s+comments\b/i,
    labelA: 'no comments',
    patternB: /\b(always|must)\s+(add|write|comment\s+every)/i,
    labelB: 'always write comments',
  },
  {
    topic: 'Semicolons',
    patternA: /\b(no|omit|never\s+use)\s+semicolons?\b/i,
    labelA: 'no semicolons',
    patternB: /\b(always|require|use)\s+semicolons?\b/i,
    labelB: 'always use semicolons',
  },
  {
    topic: 'Package manager',
    patternA: /\b(only|always)\s+use\s+pnpm\b/i,
    labelA: 'only pnpm',
    patternB: /\b(only|always)\s+use\s+(npm|yarn|bun)\b/i,
    labelB: 'only npm/yarn/bun',
  },
];

const VAGUE_FILLER_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\bwrite\s+clean\s+(and\s+maintainable\s+)?code\b/i, label: 'write clean code' },
  { pattern: /\bfollow\s+(industry\s+)?best\s+practices\b/i, label: 'follow best practices' },
  { pattern: /\bbe\s+careful\s+not\s+to\s+break\b/i, label: 'be careful not to break' },
  { pattern: /\bensure\s+high\s+quality\b/i, label: 'ensure high quality' },
  { pattern: /\bmake\s+sure\s+everything\s+works\b/i, label: 'make sure everything works' },
];

export function estimateTokens(text: string): number {
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  // Calibrated for Markdown + code blocks (~1.33 tokens/word or chars/3.8)
  return Math.max(Math.round(words * 1.33), Math.round(text.length / 3.8));
}

function extractMarkdownLinks(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/(?<!!)\[[^\]\n]+\]\(([^)\n]+)\)/g)) {
    const rawTarget = m[1].trim().split(/\s+/)[0]?.replace(/^<|>$/g, '') ?? '';
    const target = rawTarget.split('#')[0].split('?')[0];
    if (
      !target ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) ||
      target.startsWith('#')
    ) {
      continue;
    }
    out.push(target);
  }
  return out;
}

function extractBacktickPaths(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/`([^`\n]+)`/g)) {
    const token = m[1].trim();
    // Match plausible relative file paths containing a slash and a file extension
    if (
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]{1,8}$/.test(token) &&
      !token.startsWith('http') &&
      !token.includes('*') &&
      !token.includes('{') &&
      !token.includes('<')
    ) {
      out.push(token);
    }
  }
  return out;
}

export function lintRuleContent(
  content: string,
  options: { filePath?: string; repoRoot?: string } = {},
): RuleLintReport {
  const filePath = options.filePath ?? 'CLAUDE.md';
  const rawLines = content.split(/\r?\n/);
  const lines = rawLines.length;
  const words = content.trim() ? content.trim().split(/\s+/).length : 0;
  const estimatedTokens = estimateTokens(content);
  const findings: RuleFinding[] = [];
  const stalePaths: string[] = [];
  const contradictions: RuleLintReport['contradictions'] = [];

  // 1. Context bloat checks
  if (estimatedTokens > 3000 || lines > 260) {
    findings.push({
      ruleId: 'context-bloat-severe',
      severity: 'error',
      line: 1,
      message: `Rule file uses ~${estimatedTokens} tokens (${lines} lines) on every single session turn.`,
      suggestion: 'Trim root instructions under 150 lines (~1,500 tokens) and move deep guides into on-demand docs or SKILL.md files.',
    });
  } else if (estimatedTokens > 1600 || lines > 160) {
    findings.push({
      ruleId: 'context-bloat-warn',
      severity: 'warn',
      line: 1,
      message: `Rule file is getting heavy (~${estimatedTokens} tokens, ${lines} lines).`,
      suggestion: 'Consider progressive disclosure: keep universal commands & boundaries in root and link detailed specs.',
    });
  }

  // 2. Contradiction detection
  for (const pair of CONTRADICTION_PAIRS) {
    let lineA = -1;
    let lineB = -1;
    for (let i = 0; i < rawLines.length; i++) {
      if (lineA === -1 && pair.patternA.test(rawLines[i])) lineA = i + 1;
      if (lineB === -1 && pair.patternB.test(rawLines[i])) lineB = i + 1;
    }
    if (lineA !== -1 && lineB !== -1) {
      contradictions.push({
        topic: pair.topic,
        lineA,
        lineB,
        detail: `Line ${lineA} ("${pair.labelA}") conflicts with line ${lineB} ("${pair.labelB}").`,
      });
      findings.push({
        ruleId: 'contradictory-rule',
        severity: 'error',
        line: lineB,
        message: `Contradictory ${pair.topic.toLowerCase()} rule: line ${lineA} vs line ${lineB}.`,
        suggestion: `Keep one unambiguous ${pair.topic.toLowerCase()} instruction and remove the conflicting rule.`,
      });
    }
  }

  // 3. Stale path references on disk + vague filler + duplicate bullets
  const seenBullets = new Map<string, number>();
  let inCodeFence = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (line.trim().startsWith('```')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    // Duplicate bullet rules
    const bullet = line.trim().match(/^[-*]\s+(.+)$/)?.[1]?.toLowerCase().replace(/\s+/g, ' ');
    if (bullet && bullet.length >= 20) {
      const prevLine = seenBullets.get(bullet);
      if (prevLine !== undefined) {
        findings.push({
          ruleId: 'duplicate-instruction',
          severity: 'warn',
          line: i + 1,
          message: `Duplicate rule repeats line ${prevLine}.`,
          suggestion: 'Deduplicate repeated instructions to save startup context tokens.',
        });
      } else {
        seenBullets.set(bullet, i + 1);
      }
    }

    // Vague filler
    for (const vague of VAGUE_FILLER_PATTERNS) {
      if (vague.pattern.test(line)) {
        findings.push({
          ruleId: 'vague-filler',
          severity: 'info',
          line: i + 1,
          message: `Vague instruction ("${vague.label}") burns tokens without testable criteria.`,
          suggestion: 'Replace with an executable command (e.g. "run `pnpm verify` before committing") or a concrete constraint.',
        });
      }
    }

    // Stale file path and relative markdown link verification against repoRoot
    if (options.repoRoot) {
      const ruleDir = path.dirname(path.resolve(options.repoRoot, filePath));
      const checkTarget = (rel: string, fromRuleDir: boolean) => {
        const cleanRel = rel.startsWith('/') ? rel.slice(1) : rel;
        const fromRoot = path.resolve(options.repoRoot!, cleanRel);
        const fromDir = fromRuleDir && !rel.startsWith('/') ? path.resolve(ruleDir, rel) : fromRoot;
        if (!fs.existsSync(fromRoot) && !fs.existsSync(fromDir) && !stalePaths.includes(rel)) {
          stalePaths.push(rel);
          findings.push({
            ruleId: 'stale-path-reference',
            severity: 'warn',
            line: i + 1,
            message: `Referenced path \`${rel}\` does not exist in the repository.`,
            suggestion: 'Update or remove stale paths so agents do not waste tool calls looking for missing files.',
          });
        }
      };

      for (const rel of extractBacktickPaths(line)) {
        checkTarget(rel, false);
      }
      for (const target of extractMarkdownLinks(line)) {
        checkTarget(target, true);
      }
    }
  }

  // 4. Missing verification command check
  const hasVerifyCmd = /\b(test|verify|lint|typecheck|pytest|cargo\s+test|go\s+test|vitest|jest)\b/i.test(content);
  if (!hasVerifyCmd && lines >= 5) {
    findings.push({
      ruleId: 'missing-verify-command',
      severity: 'info',
      line: 1,
      message: 'No test or verification command found in rule file.',
      suggestion: 'State the exact test/typecheck command agents must run before concluding a task.',
    });
  }

  // Compute hygiene score (0..100)
  let penalty = 0;
  for (const f of findings) {
    if (f.severity === 'error') penalty += 22;
    else if (f.severity === 'warn') penalty += 10;
    else penalty += 4;
  }
  const score = Math.max(0, Math.min(100, 100 - penalty));
  const grade: RuleLintReport['grade'] =
    score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 68 ? 'C' : score >= 50 ? 'D' : 'F';

  return {
    filePath,
    lines,
    words,
    estimatedTokens,
    score,
    grade,
    stalePaths,
    contradictions,
    findings,
  };
}

export function lintRuleFile(filePath: string, repoRoot = process.cwd()): RuleLintReport {
  const abs = path.resolve(repoRoot, filePath);
  const content = fs.readFileSync(abs, 'utf8');
  return lintRuleContent(content, { filePath, repoRoot });
}

export function discoverRuleFiles(repoRoot = process.cwd()): string[] {
  const candidates = [
    'CLAUDE.md',
    'AGENTS.md',
    'GEMINI.md',
    '.github/copilot-instructions.md',
  ];
  const found: string[] = [];
  for (const rel of candidates) {
    if (fs.existsSync(path.join(repoRoot, rel))) found.push(rel);
  }
  // Discover SKILL.md files under skills/ or .agents/skills/
  for (const base of ['skills', '.agents/skills', '.claude/skills']) {
    const dir = path.join(repoRoot, base);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const skillMd = path.join(base, entry.name, 'SKILL.md');
        if (fs.existsSync(path.join(repoRoot, skillMd))) {
          found.push(skillMd.replaceAll('\\', '/'));
        }
      }
    } catch {
      // ignore unreadable dirs
    }
  }
  return found;
}
