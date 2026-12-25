const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const SAFETY_DOCS_DIR = path.join(ROOT_DIR, 'docs', 'safety');
const RESULTS_MD_PATH = path.join(SAFETY_DOCS_DIR, 'test-results.md');
const RESULTS_JSON_PATH = path.join(SAFETY_DOCS_DIR, 'test-results.json');
const ID_REGEX = /SAFE-[A-Z]+-\d+/;

function getShortCommit() {
  const res = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
  });
  return res.status === 0 ? res.stdout.trim() : 'unknown';
}

function getBugCommentLines(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  } catch {
    return [];
  }
}

function hasBugAnnotation(lines, testTitle) {
  const idx = lines.findIndex((line) => line.includes(testTitle));
  if (idx === -1) return false;
  const start = Math.max(0, idx - 6);
  const window = lines.slice(start, idx + 1).join('\n');
  return /\bBUG:/.test(window);
}

function mapStatus(rawStatus, isBugSkip) {
  if (rawStatus === 'passed') return 'PASS';
  if (rawStatus === 'failed') return 'FAIL';
  if (rawStatus === 'todo') return 'PENDING';
  if (rawStatus === 'pending' || rawStatus === 'skipped') {
    return isBugSkip ? 'BUG' : 'SKIPPED';
  }
  return String(rawStatus).toUpperCase();
}

function escapeCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function run() {
  fs.mkdirSync(SAFETY_DOCS_DIR, { recursive: true });
  const tmpJsonPath = path.join(
    os.tmpdir(),
    `baseer-safety-vitest-${process.pid}-${Date.now()}.json`,
  );

  const vitestBin = path.join(
    ROOT_DIR,
    'node_modules',
    'vitest',
    'vitest.mjs',
  );
  const useDirectNode = fs.existsSync(vitestBin);
  const proc = useDirectNode
    ? spawnSync(
        process.execPath,
        [vitestBin, 'run', '--reporter=json', `--outputFile=${tmpJsonPath}`, 'test/safety'],
        { cwd: ROOT_DIR, encoding: 'utf8' },
      )
    : spawnSync(
        'npx',
        ['vitest', 'run', '--reporter=json', `--outputFile=${tmpJsonPath}`, 'test/safety'],
        { cwd: ROOT_DIR, encoding: 'utf8', shell: true },
      );

  if (!fs.existsSync(tmpJsonPath)) {
    console.error('Safety report failed: vitest did not produce JSON output.');
    if (proc.stderr) console.error(proc.stderr);
    process.exit(1);
  }

  let report;
  try {
    report = JSON.parse(fs.readFileSync(tmpJsonPath, 'utf8'));
  } finally {
    try {
      fs.unlinkSync(tmpJsonPath);
    } catch {
      // ignore temp cleanup failure
    }
  }

  const rows = [];
  const counts = { PASS: 0, FAIL: 0, PENDING: 0, BUG: 0, SKIPPED: 0 };

  for (const suite of report.testResults || []) {
    const fileAbs = suite.name || '';
    const fileRel = path.relative(ROOT_DIR, fileAbs).replace(/\\/g, '/');
    const sourceLines = getBugCommentLines(fileAbs);

    for (const assertion of suite.assertionResults || []) {
      const title = assertion.title || assertion.fullName || '';
      const idMatch = title.match(ID_REGEX);
      const id = idMatch ? idMatch[0] : 'UNASSIGNED';
      const scenario = idMatch
        ? title.replace(ID_REGEX, '').replace(/^[\s:–—-]+/, '').trim()
        : title;
      const isBugSkip =
        (assertion.status === 'skipped' || assertion.status === 'pending') &&
        hasBugAnnotation(sourceLines, title);
      const status = mapStatus(assertion.status, isBugSkip);

      counts[status] = (counts[status] ?? 0) + 1;
      rows.push({
        id,
        scenario,
        status,
        testFile: fileRel,
      });
    }
  }

  rows.sort((a, b) => a.id.localeCompare(b.id) || a.scenario.localeCompare(b.scenario));

  const generatedAt = new Date().toISOString();
  const commit = getShortCommit();
  const total = rows.length;

  const jsonOutput = {
    date: generatedAt,
    commit,
    totals: {
      total,
      pass: counts.PASS,
      fail: counts.FAIL,
      pending: counts.PENDING,
      bug: counts.BUG,
      skipped: counts.SKIPPED,
    },
    results: rows,
  };

  const mdLines = [
    '# Safety Test Results',
    '',
    `- **Date:** ${generatedAt}`,
    `- **Commit:** \`${commit}\``,
    `- **Totals:** ${total} total — **PASS:** ${counts.PASS} | **FAIL:** ${counts.FAIL} | **PENDING:** ${counts.PENDING} | **BUG:** ${counts.BUG}${counts.SKIPPED ? ` | **SKIPPED:** ${counts.SKIPPED}` : ''}`,
    '',
    '| ID | Scenario | Status | Test File |',
    '| --- | --- | --- | --- |',
    ...rows.map(
      (r) =>
        `| ${escapeCell(r.id)} | ${escapeCell(r.scenario)} | ${r.status} | \`${escapeCell(r.testFile)}\` |`,
    ),
    '',
  ];

  fs.writeFileSync(RESULTS_JSON_PATH, JSON.stringify(jsonOutput, null, 2) + '\n', 'utf8');
  fs.writeFileSync(RESULTS_MD_PATH, mdLines.join('\n'), 'utf8');

  console.log(
    `Safety report written (${commit}): PASS=${counts.PASS} FAIL=${counts.FAIL} PENDING=${counts.PENDING} BUG=${counts.BUG} TOTAL=${total}`,
  );

  process.exitCode = proc.status === 0 && counts.FAIL === 0 && total > 0 ? 0 : 1;
}

run();
