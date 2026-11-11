// HelpSite docs from code: a GitHub Action with no dependencies.
//
// A team's coding agent posts suggested edits to HelpSite articles, tagged
// "github:<owner>/<repo>@<branch>:<article id>". This Action:
//   - on a pull request, lists that branch's suggested edits in one PR comment;
//   - on a push to the production branch, finds the pull requests it shipped
//     and accepts their pending suggestions (on-ship: accept), or lists them
//     for a person (on-ship: leave), updating each PR's comment.
// A suggestion that no longer applies (the article was edited meanwhile) is
// never forced: it stays pending, with a link for a person to review it.
"use strict";

const fs = require("node:fs");

const MARKER = "<!-- helpsite-docs-from-code -->";
const ZERO_SHA = /^0+$/;

function input(name, fallback = "") {
  const value = process.env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`];
  return value === undefined || value.trim() === "" ? fallback : value.trim();
}

function sourceKeyPrefix(repo, branch) {
  return `github:${repo}@${branch}:`;
}

/** HelpSite REST client for one site. */
function helpsite({ apiBase, apiKey, siteId, fetchImpl = fetch }) {
  const base = apiBase.replace(/\/$/, "");
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "X-HelpSite-Site-Id": String(siteId),
    Accept: "application/json",
    "Content-Type": "application/json",
  };

  return {
    /** Every suggestion from one branch, newest first. */
    async suggestionsFor(prefix) {
      const all = [];
      for (let page = 1; page <= 20; page++) {
        const url = `${base}/suggestions?per_page=100&page=${page}&source_key_prefix=${encodeURIComponent(prefix)}`;
        const res = await fetchImpl(url, { headers });
        if (!res.ok) throw new Error(`HelpSite GET /suggestions: ${res.status} ${await res.text()}`);
        const { data } = await res.json();
        all.push(...data);
        if (data.length < 100) break;
      }
      return all;
    },

    /** Accept one suggestion. Returns "accepted", "stale" or "failed" with detail. */
    async accept(suggestion) {
      const url = `${base}/articles/${suggestion.article_id}/suggestions/${suggestion.id}/accept`;
      const res = await fetchImpl(url, { method: "POST", headers });
      if (res.ok) return { outcome: "accepted", suggestion: await res.json() };
      const body = await res.json().catch(() => ({}));
      if (res.status === 409 && body.error === "suggestion_stale") {
        return { outcome: "stale", suggestion: { ...suggestion, review_url: body.review_url || suggestion.review_url } };
      }
      return { outcome: "failed", suggestion, detail: `${res.status} ${body.errors ? body.errors.join(", ") : ""}`.trim() };
    },
  };
}

/** GitHub REST client for this repository. */
function github({ token, repo, apiUrl = "https://api.github.com", fetchImpl = fetch }) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const call = async (method, path, body) => {
    const res = await fetchImpl(`${apiUrl}${path}`, {
      method,
      headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status} ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  };

  return {
    /** Commits a push added, from the compare API (the event payload caps at 20). */
    async commitsBetween(before, after) {
      const data = await call("GET", `/repos/${repo}/compare/${before}...${after}?per_page=250`);
      return data.commits.map((c) => c.sha);
    },
    /** Merged pull requests that contain a commit. */
    async mergedPullsFor(sha) {
      const pulls = await call("GET", `/repos/${repo}/commits/${sha}/pulls`);
      return pulls.filter((p) => p.merged_at);
    },
    /** Create or update this Action's one comment on a pull request. */
    async upsertComment(number, body) {
      const comments = await call("GET", `/repos/${repo}/issues/${number}/comments?per_page=100`);
      const mine = comments.find((c) => typeof c.body === "string" && c.body.includes(MARKER));
      if (mine) return call("PATCH", `/repos/${repo}/issues/comments/${mine.id}`, { body });
      return call("POST", `/repos/${repo}/issues/${number}/comments`, { body });
    },
    async hasComment(number) {
      const comments = await call("GET", `/repos/${repo}/issues/${number}/comments?per_page=100`);
      return comments.some((c) => typeof c.body === "string" && c.body.includes(MARKER));
    },
  };
}

function titleOf(s) {
  return s.proposed_title || s.base_title || `Article ${s.article_id}`;
}

const STATUS_LABEL = {
  pending: "Waiting for review",
  accepted: "Accepted",
  rejected: "Rejected",
  superseded: "Replaced by a newer suggestion",
};

/**
 * The PR comment. `results` (from shipping) overrides each suggestion's
 * status line with what just happened to it.
 */
function commentBody({ suggestions, results = new Map(), onShip, productionBranch, shipped = false }) {
  const current = suggestions.filter((s) => s.status !== "superseded");
  if (current.length === 0) {
    return `${MARKER}\n**Help center:** no suggested edits from this branch.`;
  }

  const rows = current.map((s) => {
    const result = results.get(s.id);
    let status = STATUS_LABEL[s.status] || s.status;
    if (result && result.outcome === "accepted") status = "Accepted when this shipped";
    if (result && result.outcome === "stale") status = "Needs a person: the article changed since";
    if (result && result.outcome === "failed") status = `Couldn't accept (${result.detail})`;
    if (!result && s.status === "pending" && s.stale) status = "Needs a person: the article changed since";
    const link = s.review_url ? `[${titleOf(s)}](${s.review_url})` : titleOf(s);
    return `| ${link} | ${status} |`;
  });

  const pending = current.filter((s) => {
    const r = results.get(s.id);
    return r ? r.outcome !== "accepted" : s.status === "pending";
  }).length;

  let footer;
  if (shipped) {
    footer = pending
      ? `${pending} still ${pending === 1 ? "needs" : "need"} a person in HelpSite.`
      : "All accepted. The articles are live.";
  } else {
    footer =
      onShip === "accept"
        ? `They're accepted automatically when this reaches \`${productionBranch}\`.`
        : `They wait in HelpSite for a person to accept, after this reaches \`${productionBranch}\`.`;
  }

  return `${MARKER}\n**Help center:** suggested edits from this branch\n\n| Article | Status |\n|---|---|\n${rows.join("\n")}\n\n${footer}`;
}

function summaryLine(results) {
  const count = (o) => results.filter((r) => r.outcome === o).length;
  return `Accepted ${count("accepted")}, needs a person ${count("stale")}, failed ${count("failed")}.`;
}

async function onPullRequest({ event, repo, hs, gh, onShip, productionBranch, log }) {
  const pr = event.pull_request;
  if (pr.head.repo && pr.head.repo.full_name !== repo) {
    log("Pull request from a fork: skipped (forks can't read the repository secret).");
    return;
  }
  const suggestions = await hs.suggestionsFor(sourceKeyPrefix(repo, pr.head.ref));
  // Don't add a comment to PRs that never touched the help center.
  if (suggestions.length === 0 && !(await gh.hasComment(pr.number))) {
    log(`No suggested edits for ${pr.head.ref}.`);
    return;
  }
  await gh.upsertComment(pr.number, commentBody({ suggestions, onShip, productionBranch }));
  log(`Listed ${suggestions.length} suggested edit(s) on #${pr.number}.`);
}

async function onPush({ event, repo, hs, gh, onShip, productionBranch, log }) {
  const branch = (event.ref || "").replace(/^refs\/heads\//, "");
  if (branch !== productionBranch) {
    log(`Push to ${branch}, not ${productionBranch}: nothing to ship.`);
    return [];
  }

  const shas =
    event.before && !ZERO_SHA.test(event.before)
      ? await gh.commitsBetween(event.before, event.after)
      : (event.commits || []).map((c) => c.id);

  // A release PR (staging into main) and the feature PRs inside it all count.
  const pulls = new Map();
  for (const sha of shas) {
    for (const pull of await gh.mergedPullsFor(sha)) pulls.set(pull.number, pull);
  }

  const all = [];
  for (const pull of pulls.values()) {
    if (pull.head.ref === productionBranch) continue;
    const suggestions = await hs.suggestionsFor(sourceKeyPrefix(repo, pull.head.ref));
    if (suggestions.length === 0) continue;

    const results = new Map();
    if (onShip === "accept") {
      for (const s of suggestions.filter((x) => x.status === "pending")) {
        const result = await hs.accept(s);
        results.set(s.id, result);
        all.push({ ...result, pull: pull.number });
      }
    }
    await gh.upsertComment(pull.number, commentBody({ suggestions, results, onShip, productionBranch, shipped: true }));
    log(`#${pull.number} (${pull.head.ref}): ${suggestions.length} suggested edit(s).`);
  }
  if (onShip === "accept") log(summaryLine(all));
  return all;
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const eventName = process.env.GITHUB_EVENT_NAME;
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const onShip = input("on-ship", "leave");
  if (!["accept", "leave"].includes(onShip)) throw new Error(`on-ship must be accept or leave, not "${onShip}"`);

  const args = {
    event,
    repo,
    onShip,
    productionBranch: input("production-branch", "main").replace(/^refs\/heads\//, ""),
    hs: helpsite({ apiBase: input("api-base", "https://api.helpsite.com/v1"), apiKey: input("api-key"), siteId: input("site-id") }),
    gh: github({ token: input("github-token"), repo, apiUrl: process.env.GITHUB_API_URL || "https://api.github.com" }),
    log: (line) => console.log(line),
  };
  if (!input("api-key") || !input("site-id")) throw new Error("api-key and site-id are required");

  if (eventName === "pull_request" || eventName === "pull_request_target") return onPullRequest(args);
  if (eventName === "push") {
    const results = await onPush(args);
    if (process.env.GITHUB_STEP_SUMMARY && results.length) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Help center\n\n${summaryLine(results)}\n`);
    }
    return;
  }
  console.log(`Event ${eventName}: nothing to do.`);
}

module.exports = { MARKER, sourceKeyPrefix, helpsite, github, commentBody, onPullRequest, onPush };

if (require.main === module) {
  main().catch((error) => {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
