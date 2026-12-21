#!/usr/bin/env node
'use strict';

/**
 * check-required-checks.js
 *
 * Validates that every branch-protection-required check declared for this
 * repository still resolves to a real workflow/job in `.github/workflows/*.yml`.
 *
 * Why: GitHub branch protection rules reference required status checks by
 * name. If a workflow or job is renamed (or deleted), the required check
 * silently stops reporting and PRs can become unmergeable (or, worse, merge
 * without the intended gate). This script fails visibly in CI when the
 * declared list drifts from the workflow definitions.
 *
 * Usage:
 *   node scripts/ci/check-required-checks.js [options]
 *
 * Options:
 *   --workflows-dir <dir>   Directory containing workflow YAML files.
 *                           Default: .github/workflows
 *   --config <file>         JSON file declaring required checks.
 *                           Default: .github/required-checks.json
 *   --format <text|json>    Output format. Default: text
 *   --help                  Show this help and exit 0
 *
 * Exit codes:
 *   0  All required checks resolve to a workflow/job.
 *   1  One or more required checks are missing or renamed.
 *   2  Usage error, unreadable config, or no workflows found.
 *
 * Config format (.github/required-checks.json):
 *   {
 *     "requiredChecks": [
 *       { "workflow": "CI", "job": "test" },
 *       { "workflow": "CI", "job": "lint" }
 *     ]
 *   }
 *
 * A required check matches when a workflow whose `name:` equals
 * `required.workflow` contains a job whose key (or `name:`) equals
 * `required.job`. Workflow files without a top-level `name:` fall back to
 * their file name without the `.yml`/`.yaml` extension.
 *
 * Assumptions / operator notes:
 *   - Only top-level `name:` and `jobs:` keys are parsed. This script is a
 *     lightweight structural check, not a full YAML parser; it intentionally
 *     avoids adding a dependency to the CI image.
 *   - Job-level `name:` overrides the job key for matching, mirroring how
 *     GitHub reports the check name.
 *   - Matrix jobs are matched by their declared job key/name; per-matrix
 *     suffixes (e.g. "test (18.x)") are not expanded.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_WORKFLOWS_DIR = path.join('.github', 'workflows');
const DEFAULT_CONFIG = path.join('.github', 'required-checks.json');

function parseArgs(argv) {
  const args = {
    workflowsDir: DEFAULT_WORKFLOWS_DIR,
    config: DEFAULT_CONFIG,
    format: 'text',
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--workflows-dir') {
      args.workflowsDir = argv[++i];
      if (!args.workflowsDir) throw new Error('--workflows-dir requires a value');
    } else if (arg === '--config') {
      args.config = argv[++i];
      if (!args.config) throw new Error('--config requires a value');
    } else if (arg === '--format') {
      args.format = argv[++i];
      if (!args.format) throw new Error('--format requires a value');
      if (args.format !== 'text' && args.format !== 'json') {
        throw new Error(`Unsupported --format: ${args.format} (expected text or json)`);
      }
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return args;
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node scripts/ci/check-required-checks.js [options]',
      '',
      'Options:',
      `  --workflows-dir <dir>   Workflow directory (default: ${DEFAULT_WORKFLOWS_DIR})`,
      `  --config <file>         Required checks JSON (default: ${DEFAULT_CONFIG})`,
      '  --format <text|json>    Output format (default: text)',
      '  --help                  Show this help',
      '',
      'Exit codes: 0 ok, 1 missing/renamed required check, 2 usage/config error',
      '',
    ].join('\n')
  );
}

/**
 * Strip a trailing YAML comment from a scalar value, respecting quotes.
 */
function stripComment(value) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(value[i - 1])) return value.slice(0, i).trimEnd();
    }
  }
  return value.trimEnd();
}

/**
 * Unquote a simple YAML scalar (single or double quoted).
 */
function unquote(value) {
  const v = value.trim();
  if (v.length >= 2) {
    if (v[0] === '"' && v[v.length - 1] === '"') {
      return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    if (v[0] === "'" && v[v.length - 1] === "'") {
      return v.slice(1, -1).replace(/''/g, "'");
    }
  }
  return v;
}

function indentOf(line) {
  let n = 0;
  while (n < line.length && line[n] === ' ') n++;
  return n;
}

/**
 * Parse a workflow YAML file just enough to extract:
 *   - the workflow name (top-level `name:`)
 *   - the job names (keys under top-level `jobs:`, or their `name:` override)
 *
 * Returns { name, jobs: string[] }.
 */
function parseWorkflow(content, fileName) {
  const lines = content.split(/\r?\n/);
  let workflowName = null;
  const jobs = [];

  let inJobs = false;
  let jobsIndent = -1;
  let currentJob = null;
  let currentJobIndent = -1;
  let jobNameOverride = null;

  const flushJob = () => {
    if (currentJob !== null) {
      jobs.push(jobNameOverride !== null ? jobNameOverride : currentJob);
    }
    currentJob = null;
    currentJobIndent = -1;
    jobNameOverride = null;
  };

  for (const rawLine of lines) {
    // Skip blank lines and full-line comments.
    if (rawLine.trim() === '' || rawLine.trim().startsWith('#')) continue;

    const indent = indentOf(rawLine);
    const trimmed = rawLine.trim();

    if (!inJobs) {
      if (indent === 0) {
        const m = /^name\s*:\s*(.*)$/.exec(trimmed);
        if (m) {
          const val = unquote(stripComment(m[1]));
          if (val !== '') workflowName = val;
          continue;
        }
        if (/^jobs\s*:\s*(#.*)?$/.test(trimmed)) {
          inJobs = true;
          jobsIndent = indent;
          continue;
        }
      }
      continue;
    }

    // Inside the jobs block.
    if (indent <= jobsIndent) {
      // Left the jobs block.
      flushJob();
      inJobs = false;
      // Re-evaluate this line at top level (e.g. another top-level key).
      if (indent === 0) {
        const m = /^name\s*:\s*(.*)$/.exec(trimmed);
        if (m) {
          const val = unquote(stripComment(m[1]));
          if (val !== '') workflowName = val;
        }
      }
      continue;
    }

    if (currentJob === null) {
      // First level under jobs: defines a job key.
      const m = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (m) {
        currentJob = unquote(m[1]);
        currentJobIndent = indent;
        jobNameOverride = null;
      }
      continue;
    }

    if (indent === currentJobIndent) {
      // Sibling job key.
      flushJob();
      const m = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (m) {
        currentJob = unquote(m[1]);
        currentJobIndent = indent;
        jobNameOverride = null;
      }
      continue;
    }

    if (indent > currentJobIndent && jobNameOverride === null) {
      const m = /^name\s*:\s*(.*)$/.exec(trimmed);
      if (m) {
        const val = unquote(stripComment(m[1]));
        if (val !== '') jobNameOverride = val;
      }
    }
  }

  flushJob();

  if (workflowName === null) {
    workflowName = fileName.replace(/\.ya?ml$/i, '');
  }

  return { name: workflowName, jobs };
}

function loadWorkflows(workflowsDir) {
  let entries;
  try {
    entries = fs.readdirSync(workflowsDir);
  } catch (err) {
    throw new Error(`Cannot read workflows directory "${workflowsDir}": ${err.message}`);
  }

  const files = entries
    .filter((f) => /\.ya?ml$/i.test(f))
    .sort();

  if (files.length === 0) {
    throw new Error(`No workflow YAML files found in "${workflowsDir}"`);
  }

  const workflows = [];
  for (const file of files) {
    const fullPath = path.join(workflowsDir, file);
    let content;
    try {
      content = fs.readFileSync(fullPath, 'utf8');
    } catch (err) {
      throw new Error(`Cannot read workflow file "${fullPath}": ${err.message}`);
    }
    const parsed = parseWorkflow(content, file);
    workflows.push({ file, name: parsed.name, jobs: parsed.jobs });
  }

  return workflows;
}

function loadConfig(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read required-checks config "${configPath}": ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in "${configPath}": ${err.message}`);
  }

  if (!parsed || !Array.isArray(parsed.requiredChecks)) {
    throw new Error(
      `Config "${configPath}" must contain a "requiredChecks" array of { workflow, job } objects`
    );
  }

  const required = [];
  for (let i = 0; i < parsed.requiredChecks.length; i++) {
    const entry = parsed.requiredChecks[i];
    if (
      !entry ||
      typeof entry.workflow !== 'string' ||
      entry.workflow.trim() === '' ||
      typeof entry.job !== 'string' ||
      entry.job.trim() === ''
    ) {
      throw new Error(
        `Config "${configPath}" entry #${i} is invalid: expected non-empty string "workflow" and "job"`
      );
    }
    required.push({ workflow: entry.workflow, job: entry.job });
  }

  return required;
}

/**
 * Compare required checks against discovered workflows.
 * Returns an array of failure objects: { workflow, job, reason, detail }.
 */
function validate(requiredChecks, workflows) {
  const failures = [];

  const byName = new Map();
  for (const wf of workflows) {
    if (!byName.has(wf.name)) byName.set(wf.name, []);
    byName.get(wf.name).push(wf);
  }

  for (const req of requiredChecks) {
    const matches = byName.get(req.workflow);
    if (!matches || matches.length === 0) {
      failures.push({
        workflow: req.workflow,
        job: req.job,
        reason: 'missing-workflow',
        detail: `No workflow named "${req.workflow}" found in workflows directory.`,
      });
      continue;
    }

    const jobFound = matches.some((wf) => wf.jobs.includes(req.job));
    if (!jobFound) {
      const available = matches.flatMap((wf) => wf.jobs);
      failures.push({
        workflow: req.workflow,
        job: req.job,
        reason: 'missing-job',
        detail:
          `Workflow "${req.workflow}" has no job named "${req.job}". ` +
          `Available jobs: ${available.length ? available.join(', ') : '(none)'}.`,
      });
    }
  }

  return failures;
}

function formatText(failures, requiredChecks, workflows) {
  if (failures.length === 0) {
    return (
      `OK: all ${requiredChecks.length} required check(s) resolve to a workflow/job ` +
      `across ${workflows.length} workflow file(s).\n`
    );
  }

  const lines = [];
  lines.push(
    `FAIL: ${failures.length} of ${requiredChecks.length} required check(s) do not match any workflow/job.`
  );
  lines.push('');
  for (const f of failures) {
    lines.push(`  - required check: workflow="${f.workflow}" job="${f.job}"`);
    lines.push(`    reason: ${f.reason}`);
    lines.push(`    detail: ${f.detail}`);
  }
  lines.push('');
  lines.push(
    'Action: update .github/required-checks.json to match the current workflow/job names, ' +
      'or restore the renamed workflow/job. Branch protection rules on GitHub must also be ' +
      'updated if a check name changed.'
  );
  lines.push('');
  return lines.join('\n');
}

function formatJson(failures, requiredChecks, workflows) {
  return (
    JSON.stringify(
      {
        ok: failures.length === 0,
        requiredCount: requiredChecks.length,
        workflowCount: workflows.length,
        failures,
      },
      null,
      2
    ) + '\n'
  );
}

function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 2;
  }

  if (args.help) {
    printHelp();
    return 0;
  }

  let workflows;
  let requiredChecks;
  try {
    workflows = loadWorkflows(args.workflowsDir);
    requiredChecks = loadConfig(args.config);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 2;
  }

  const failures = validate(requiredChecks, workflows);
  const output =
    args.format === 'json'
      ? formatJson(failures, requiredChecks, workflows)
      : formatText(failures, requiredChecks, workflows);

  if (failures.length === 0) {
    process.stdout.write(output);
    return 0;
  }

  process.stderr.write(output);
  return 1;
}

module.exports = {
  parseArgs,
  parseWorkflow,
  loadWorkflows,
  loadConfig,
  validate,
  formatText,
  formatJson,
  main,
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}