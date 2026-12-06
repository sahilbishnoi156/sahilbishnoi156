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

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 540 120" width="540" height="120" role="img" aria-label="GitHub Stats">
  <style>
    .div { stroke: rgba(139,148,158,0.22); stroke-width: 1; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    .sans { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; }
    .lbl { fill: #8b949e; font-size: 10px; letter-spacing: 1.2px; }
    .val { fill: #ffffff; font-size: 24px; font-weight: 700; }
    .sub { fill: #8b949e; font-size: 10.5px; }
    .add { fill: #3fb950; }
    .del { fill: #f85149; }
    ${stepCss}
    @media (prefers-reduced-motion: reduce) {
      .step { display: none; }
      .final { opacity: 1; animation: none; }
    }
    @media (prefers-color-scheme: light) {
      .val { fill: #1f2328; }
      .lbl, .sub { fill: #59636e; }
    }
  </style>

  <line class="div" x1="180" y1="14" x2="180" y2="106" />
  <line class="div" x1="360" y1="14" x2="360" y2="106" />

  <!-- Column 1 -->
  <text class="mono lbl" x="18" y="32">CONTRIBUTIONS</text>
  ${countUp(18, 68, totalContribs)}
  <text class="mono sub" x="18" y="94">${joined} – Present</text>

  <!-- Column 2 -->
  <text class="mono lbl" x="198" y="32">COMMITS &amp; LOC</text>
  ${countUp(198, 68, commits)}
  <text class="mono sub" x="198" y="94"><tspan class="add">+${fmtK(added)}</tspan> / <tspan class="del">-${fmtK(deleted)}</tspan></text>

  <!-- Column 3 -->
  <text class="mono lbl" x="378" y="32">STREAK &amp; REPOS</text>
  ${countUp(378, 68, longest, (n) => `${n}d`, ` <tspan class="sub" font-weight="400">best</tspan>`)}
  <text class="mono sub" x="378" y="94">${current}d streak · ${totalRepos} repos</text>
</svg>`;

writeFileSync("stats.svg", svg);
