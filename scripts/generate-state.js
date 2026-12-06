import { writeFileSync } from "node:fs";

const TOKENS = (process.env.METRICS_TOKENS || process.env.METRICS_TOKEN || "")
  .split(",")
  .map((t) => t.trim())
  .filter(Boolean);
if (!TOKENS.length) throw new Error("Missing METRICS_TOKEN or METRICS_TOKENS");

const VIEWER_QUERY = `
  query {
    viewer {
      id
      createdAt
    }
  }
`;

const REPOS_QUERY = `
  query($after: String) {
    viewer {
      repositories(first: 100, after: $after, ownerAffiliations: OWNER, isFork: false) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes {
          nameWithOwner
          defaultBranchRef {
            target {
              ... on Commit {
                history(first: 100) {
                  pageInfo { hasNextPage endCursor }
                  nodes {
                    additions
                    deletions
                    author {
                      user { id login }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const MORE_HISTORY_QUERY = `
  query($owner: String!, $name: String!, $after: String!) {
    repository(owner: $owner, name: $name) {
      defaultBranchRef {
        target {
          ... on Commit {
            history(first: 100, after: $after) {
              pageInfo { hasNextPage endCursor }
              nodes {
                additions
                deletions
                author {
                  user { id login }
                }
              }
            }
          }
        }
      }
    }
  }
`;

const CONTRIB_QUERY = `
  query($from: DateTime!, $to: DateTime!) {
    viewer {
      contributionsCollection(from: $from, to: $to) {
        totalCommitContributions
        restrictedContributionsCount
        contributionCalendar {
          totalContributions
          weeks {
            contributionDays { contributionCount date }
          }
        }
      }
    }
  }
`;

async function gql(token, query, variables = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: { Authorization: `bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });

    if (res.status >= 500 && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }

    if (!res.ok) {
      throw new Error(`GitHub GraphQL error: ${res.status} ${res.statusText}`);
    }

    const { data, errors } = await res.json();
    if (errors?.length) throw new Error(JSON.stringify(errors));
    return data;
  }
}

const now = new Date();
const identities = await Promise.all(TOKENS.map((t) => gql(t, VIEWER_QUERY).then((d) => d.viewer)));
const ourIds = new Set(identities.map((v) => v.id));

let earliestCreatedAt = null;
let totalContribs = 0;
let commits = 0;
let totalRepos = 0;
let added = 0;
let deleted = 0;
const dayMap = new Map();

const countCommits = (nodes) => {
  for (const c of nodes) {
    const u = c.author?.user;
    if (u?.login?.endsWith("[bot]")) continue;
    if (u?.id && !ourIds.has(u.id)) continue;
    added += c.additions;
    deleted += c.deletions;
  }
};

for (let i = 0; i < TOKENS.length; i++) {
  const token = TOKENS[i];
  const createdAt = new Date(identities[i].createdAt);
  if (!earliestCreatedAt || createdAt < earliestCreatedAt) {
    earliestCreatedAt = createdAt;
  }

  let repoCursor = null;
  let countedRepoTotal = false;
  while (true) {
    const { viewer } = await gql(token, REPOS_QUERY, { after: repoCursor });
    if (!countedRepoTotal) {
      totalRepos += viewer.repositories.totalCount;
      countedRepoTotal = true;
    }

    for (const repo of viewer.repositories.nodes) {
      const history = repo.defaultBranchRef?.target?.history;
      if (!history) continue;
      countCommits(history.nodes);

      let histCursor = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
      const [owner, name] = repo.nameWithOwner.split("/");
      while (histCursor) {
        const { repository } = await gql(token, MORE_HISTORY_QUERY, {
          owner,
          name,
          after: histCursor,
        });
        const nextHist = repository.defaultBranchRef?.target?.history;
        if (!nextHist) break;
        countCommits(nextHist.nodes);
        histCursor = nextHist.pageInfo.hasNextPage ? nextHist.pageInfo.endCursor : null;
      }
    }

    if (!viewer.repositories.pageInfo.hasNextPage) break;
    repoCursor = viewer.repositories.pageInfo.endCursor;
  }

  // Fetch all-time contributions in <= 1-year windows from createdAt to now
  const accountDays = new Map();
  let cursor = createdAt;
  while (cursor < now) {
    const next = new Date(cursor);
    next.setUTCFullYear(next.getUTCFullYear() + 1);
    const windowEnd = next < now ? next : now;

    const { viewer: chunk } = await gql(token, CONTRIB_QUERY, {
      from: cursor.toISOString(),
      to: windowEnd.toISOString(),
    });
    const col = chunk.contributionsCollection;
    totalContribs += col.contributionCalendar.totalContributions;
    commits += col.totalCommitContributions + col.restrictedContributionsCount;

    for (const w of col.contributionCalendar.weeks) {
      for (const d of w.contributionDays) {
        accountDays.set(d.date, Math.max(accountDays.get(d.date) ?? 0, d.contributionCount));
      }
    }

    cursor = new Date(windowEnd.getTime() + 1);
  }

  for (const [date, count] of accountDays) {
    dayMap.set(date, (dayMap.get(date) ?? 0) + count);
  }
}

// Compute current & longest streak across all days
const days = [...dayMap.entries()]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([, contributionCount]) => ({ contributionCount }));
let longest = 0;
let run = 0;
for (const d of days) {
  run = d.contributionCount > 0 ? run + 1 : 0;
  if (run > longest) longest = run;
}
let current = 0;
for (let i = days.length - 1; i >= 0; i--) {
  if (days[i].contributionCount > 0) current++;
  else if (i < days.length - 1) break;
}

const joined = earliestCreatedAt.toLocaleDateString("en-US", {
  month: "short",
  year: "numeric",
});
const fmtNum = (n) => n.toLocaleString("en-US");
const fmtK = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

const STEPS = 8;
const stepCss = Array.from({ length: STEPS }, (_, i) => {
  const pct = (n) => `${((n / (STEPS - 1)) * 100).toFixed(1)}%`;
  if (i === 0) {
    return `.s0 { animation: k0 1s steps(1, end) forwards; } @keyframes k0 { 0% { opacity: 1; } ${pct(1)}, 100% { opacity: 0; } }`;
  }
  if (i === STEPS - 1) {
    return `.s${i} { opacity: 0; animation: k${i} 1s steps(1, end) forwards; } @keyframes k${i} { 0% { opacity: 0; } 100% { opacity: 1; } }`;
  }
  return `.s${i} { opacity: 0; animation: k${i} 1s steps(1, end) forwards; } @keyframes k${i} { 0% { opacity: 0; } ${pct(i)} { opacity: 1; } ${pct(i + 1)}, 100% { opacity: 0; } }`;
}).join("\n    ");

const countUp = (x, y, target, format = fmtNum, suffix = "") =>
  Array.from({ length: STEPS }, (_, i) => {
    const val = Math.round((target * i) / (STEPS - 1));
    const cls = i === STEPS - 1 ? `sans val s${i} final` : `sans val s${i} step`;
    return `<text class="${cls}" x="${x}" y="${y}">${format(val)}${suffix}</text>`;
  }).join("\n  ");

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 860 120" width="860" height="120" role="img" aria-label="Sahil Poonia — Software and AI Engineer">
  <style>
    .bg { fill: #070707; }
    .frame { fill: none; stroke: #262626; stroke-width: 1; }
    .corner { fill: none; stroke: #737373; stroke-width: 1.2; }
    .div { stroke: rgba(139,148,158,0.22); stroke-width: 1; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    .sans { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
    .muted { fill: #7a7a7a; font-size: 10.5px; letter-spacing: 2px; }
    .title { fill: #ffffff; font-size: 26px; font-weight: 700; letter-spacing: -0.6px; }
    .sub { fill: #a3a3a3; font-size: 12.5px; }
    .lbl { fill: #8b949e; font-size: 10px; letter-spacing: 1.2px; }
    .val { fill: #ffffff; font-size: 24px; font-weight: 700; }
    .stat-sub { fill: #8b949e; font-size: 10.5px; }
    .add { fill: #3fb950; }
    .del { fill: #f85149; }
    .dot { fill: #ffffff; animation: pulse 2s ease-in-out infinite; }
    .cursor { fill: #ffffff; animation: blink 1.1s steps(1) infinite; }
    .scan { fill: url(#scanGrad); animation: sweep 5.5s linear infinite; }
    .scan-light { fill: url(#scanGradLight); display: none; }
    ${stepCss}

    @media (prefers-reduced-motion: reduce) {
      .step { display: none; }
      .final { opacity: 1; animation: none; }
      .dot, .cursor, .scan { animation: none; }
    }
    @media (prefers-color-scheme: light) {
      .bg { fill: #ffffff; }
      .frame { stroke: #d0d7de; }
      .corner { stroke: #8c959f; }
      .muted, .sub, .lbl, .stat-sub { fill: #59636e; }
      .title, .val, .dot, .cursor { fill: #1f2328; }
      .scan-dark { display: none; }
      .scan-light { display: block; }
    }

    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }
    @keyframes blink { 0%, 49% { opacity: 1; } 50%, 100% { opacity: 0; } }
    @keyframes sweep { 0% { transform: translateX(-180px); } 100% { transform: translateX(920px); } }
  </style>

  <defs>
    <linearGradient id="scanGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0" />
      <stop offset="50%" stop-color="#ffffff" stop-opacity="0.06" />
      <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
    </linearGradient>
    <linearGradient id="scanGradLight" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#000000" stop-opacity="0" />
      <stop offset="50%" stop-color="#000000" stop-opacity="0.04" />
      <stop offset="100%" stop-color="#000000" stop-opacity="0" />
    </linearGradient>
    <clipPath id="clip">
      <rect x="1" y="1" width="858" height="118" rx="4" />
    </clipPath>
  </defs>

  <rect class="bg" x="1" y="1" width="858" height="118" rx="4" />
  <g clip-path="url(#clip)">
    <rect class="scan scan-dark" x="0" y="0" width="160" height="120" />
    <rect class="scan scan-light" x="0" y="0" width="160" height="120" />
  </g>
  <rect class="frame" x="1" y="1" width="858" height="118" rx="4" />

  <!-- Reticle corners -->
  <path class="corner" d="M 10 22 L 10 10 L 22 10" />
  <path class="corner" d="M 838 10 L 850 10 L 850 22" />
  <path class="corner" d="M 10 98 L 10 110 L 22 110" />
  <path class="corner" d="M 838 110 L 850 110 L 850 98" />

  <!-- Hero left -->
  <circle class="dot" cx="30" cy="26" r="3" />
  <text class="mono muted" x="42" y="30">OPEN TO SOFTWARE ENGINEERING ROLES</text>
  <text class="sans title" x="28" y="66">Software and AI Engineer.</text>
  <text class="mono sub" x="28" y="94">$ whoami → ex-Amazon SDE Intern <tspan class="cursor">█</tspan></text>

  <!-- Stats right -->
  <line class="div" x1="538" y1="16" x2="538" y2="104" />

  <text class="mono lbl" x="560" y="32">CONTRIBUTIONS</text>
  ${countUp(560, 68, totalContribs)}
  <text class="mono stat-sub" x="560" y="94">${joined} – Present</text>

  <line class="div" x1="696" y1="20" x2="696" y2="100" />

  <text class="mono lbl" x="716" y="32">COMMITS &amp; LOC</text>
  ${countUp(716, 68, commits)}
  <text class="mono stat-sub" x="716" y="94"><tspan class="add">+${fmtK(added)}</tspan> / <tspan class="del">-${fmtK(deleted)}</tspan></text>
</svg>`;

writeFileSync("hero.svg", svg);
