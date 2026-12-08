"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { MARKER, sourceKeyPrefix, helpsite, commentBody, commitInfo, onPullRequest, onPush } = require("./index.js");

const repo = "acme/app";
const suggestion = (over = {}) => ({
  id: 1,
  article_id: 10,
  status: "pending",
  stale: false,
  base_title: "Refunds",
  proposed_title: null,
  review_url: "https://app.helpsite.com/sites/2/articles/10/edit?suggestion=1",
  ...over,
});

const commit = (sha, over = {}) => ({ sha, message: `Change ${sha}`, author: "dev@acme.test", date: "2026-12-05T10:00:00Z", ...over });

function fakeGitHub({ commits = [], pullsBySha = {}, existingComment = false, pulls = [], commitsByPull = {} } = {}) {
  const calls = { comments: [], pullCommits: 0 };
  return {
    calls,
    commitsBetween: async () => commits.map((c) => (typeof c === "string" ? commit(c) : c)),
    mergedPullsFor: async (sha) => pullsBySha[sha] || [],
    mergedPull: async (number) => pulls.find((p) => p.number === number && p.merged_at) || null,
    recentMergedPulls: async () => pulls.filter((p) => p.merged_at),
    pullCommits: async (number) => {
      calls.pullCommits++;
      return commitsByPull[number] || [];
    },
    upsertComment: async (number, body) => calls.comments.push({ number, body }),
    hasComment: async () => existingComment,
  };
}

function fakeHelpSite(byPrefix, acceptOutcomes = {}) {
  const accepted = [];
  return {
    accepted,
    suggestionsFor: async (prefix) => byPrefix[prefix] || [],
    accept: async (s) => {
      accepted.push(s.id);
      return { outcome: acceptOutcomes[s.id] || "accepted", suggestion: s, detail: "500" };
    },
  };
}

const log = () => {};

test("source keys are tagged by repository and branch", () => {
  assert.equal(sourceKeyPrefix("acme/app", "feature/x"), "github:acme/app@feature/x:");
});

test("helpsite client sends the key, the site and the prefix", async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push({ url, opts });
    return { ok: true, json: async () => ({ data: [suggestion()] }) };
  };
  const hs = helpsite({ apiBase: "https://api.example/v1/", apiKey: "sk_x", siteId: 2, fetchImpl });

  const list = await hs.suggestionsFor("github:acme/app@b:");

  assert.equal(list.length, 1);
  assert.match(seen[0].url, /^https:\/\/api\.example\/v1\/suggestions\?/);
  assert.match(seen[0].url, /source_key_prefix=github%3Aacme%2Fapp%40b%3A/);
  assert.equal(seen[0].opts.headers.Authorization, "Bearer sk_x");
  assert.equal(seen[0].opts.headers["X-HelpSite-Site-Id"], "2");
});

test("helpsite accept reports a stale suggestion with its review link", async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 409,
    json: async () => ({ error: "suggestion_stale", review_url: "https://review" }),
  });
  const hs = helpsite({ apiBase: "https://api.example/v1", apiKey: "k", siteId: 2, fetchImpl });

  const result = await hs.accept(suggestion());

  assert.equal(result.outcome, "stale");
  assert.equal(result.suggestion.review_url, "https://review");
});

test("comment lists each suggestion with a review link and what happens on ship", () => {
  const body = commentBody({ suggestions: [suggestion()], onShip: "leave", productionBranch: "main" });

  assert.ok(body.startsWith(MARKER));
  assert.match(body, /\| \[Refunds\]\(https:\/\/app\.helpsite\.com\/sites\/2\/articles\/10\/edit\?suggestion=1\) \| Waiting for review \|/);
  assert.match(body, /wait in HelpSite for a person to accept, after this reaches `main`/);
});

test("comment hides superseded suggestions and says when none are left", () => {
  const body = commentBody({ suggestions: [suggestion({ status: "superseded" })], onShip: "accept", productionBranch: "main" });

  assert.match(body, /no suggested edits from this branch/);
});

test("a PR with no suggestions gets no comment", async () => {
  const gh = fakeGitHub();
  await onPullRequest({
    event: { pull_request: { number: 7, head: { ref: "b", repo: { full_name: repo } } } },
    repo, hs: fakeHelpSite({}), gh, onShip: "leave", productionBranch: "main", log,
  });

  assert.equal(gh.calls.comments.length, 0);
});

test("a PR whose suggestions were all withdrawn updates its old comment", async () => {
  const gh = fakeGitHub({ existingComment: true });
  await onPullRequest({
    event: { pull_request: { number: 7, head: { ref: "b", repo: { full_name: repo } } } },
    repo, hs: fakeHelpSite({}), gh, onShip: "leave", productionBranch: "main", log,
  });

  assert.equal(gh.calls.comments.length, 1);
  assert.match(gh.calls.comments[0].body, /no suggested edits/);
});

test("a fork's PR is skipped", async () => {
  const gh = fakeGitHub();
  const hs = fakeHelpSite({ [sourceKeyPrefix(repo, "b")]: [suggestion()] });
  await onPullRequest({
    event: { pull_request: { number: 7, head: { ref: "b", repo: { full_name: "someone/app" } } } },
    repo, hs, gh, onShip: "leave", productionBranch: "main", log,
  });

  assert.equal(gh.calls.comments.length, 0);
});

test("shipping accepts the pending suggestions of every PR in the push, including a release PR's", async () => {
  const gh = fakeGitHub({
    commits: ["c1", "c2"],
    pullsBySha: {
      c1: [{ number: 5, merged_at: "x", head: { ref: "feature-a" } }],
      c2: [{ number: 9, merged_at: "x", head: { ref: "staging" } }, { number: 6, merged_at: "x", head: { ref: "feature-b" } }],
    },
  });
  const hs = fakeHelpSite(
    {
      [sourceKeyPrefix(repo, "feature-a")]: [suggestion({ id: 1 }), suggestion({ id: 2, status: "rejected" })],
      [sourceKeyPrefix(repo, "feature-b")]: [suggestion({ id: 3 })],
    },
    { 3: "stale" },
  );

  const results = await onPush({
    event: { ref: "refs/heads/main", before: "abc", after: "def" },
    repo, hs, gh, onShip: "accept", productionBranch: "main", log,
  });

  assert.deepEqual(hs.accepted, [1, 3]);
  assert.deepEqual(results.map((r) => r.outcome), ["accepted", "stale"]);
  const byPr = Object.fromEntries(gh.calls.comments.map((c) => [c.number, c.body]));
  assert.match(byPr[5], /Accepted when this shipped/);
  assert.match(byPr[5], /All accepted/);
  assert.match(byPr[6], /Needs a person: the article changed since/);
  assert.match(byPr[6], /1 still needs a person/);
  assert.equal(byPr[9], undefined);
});

test("on-ship leave lists but never accepts", async () => {
  const gh = fakeGitHub({ commits: ["c1"], pullsBySha: { c1: [{ number: 5, merged_at: "x", head: { ref: "feature-a" } }] } });
  const hs = fakeHelpSite({ [sourceKeyPrefix(repo, "feature-a")]: [suggestion()] });

  await onPush({
    event: { ref: "refs/heads/main", before: "abc", after: "def" },
    repo, hs, gh, onShip: "leave", productionBranch: "main", log,
  });

  assert.deepEqual(hs.accepted, []);
  assert.match(gh.calls.comments[0].body, /1 still needs a person/);
});

test("a push to another branch ships nothing", async () => {
  const gh = fakeGitHub({ commits: ["c1"] });
  const results = await onPush({
    event: { ref: "refs/heads/staging", before: "abc", after: "def" },
    repo, hs: fakeHelpSite({}), gh, onShip: "accept", productionBranch: "main", log,
  });

  assert.deepEqual(results, []);
  assert.equal(gh.calls.comments.length, 0);
});

// Cherry-picks and direct pushes reach main with no PR of their own.
const shipped = (gh, hs) =>
  onPush({ event: { ref: "refs/heads/main", before: "abc", after: "def" }, repo, hs, gh, onShip: "accept", productionBranch: "main", log });

test("a cherry-pick with the (cherry picked from commit) line ships its original PR", async () => {
  const gh = fakeGitHub({
    commits: [commit("p1", { message: "Add roles\n\n(cherry picked from commit 4990dbcd)" })],
    pullsBySha: { "4990dbcd": [{ number: 7, merged_at: "x", head: { ref: "feature-a" } }] },
  });
  const hs = fakeHelpSite({ [sourceKeyPrefix(repo, "feature-a")]: [suggestion()] });

  await shipped(gh, hs);

  assert.deepEqual(hs.accepted, [1]);
  assert.equal(gh.calls.comments[0].number, 7);
});

test("a cherry-picked squash commit ships the PR its (#number) names", async () => {
  const gh = fakeGitHub({
    commits: [commit("p1", { message: "Add roles (#12)" })],
    pulls: [{ number: 12, merged_at: "x", head: { ref: "feature-a" } }],
  });
  const hs = fakeHelpSite({ [sourceKeyPrefix(repo, "feature-a")]: [suggestion()] });

  await shipped(gh, hs);

  assert.deepEqual(hs.accepted, [1]);
});

test("a plain cherry-pick ships the merged PR with the same message, author and date", async () => {
  const original = commit("orig", { message: "HSD-1: Add roles" });
  const gh = fakeGitHub({
    commits: [{ ...original, sha: "picked" }],
    pulls: [
      { number: 3, merged_at: "x", head: { ref: "other" } },
      { number: 4, merged_at: "x", head: { ref: "feature-a" } },
      { number: 5, merged_at: null, head: { ref: "closed-unmerged" } },
    ],
    commitsByPull: { 3: [commit("x", { message: "HSD-1: Add roles", date: "2026-11-01T00:00:00Z" })], 4: [original], 5: [original] },
  });
  const hs = fakeHelpSite({
    [sourceKeyPrefix(repo, "feature-a")]: [suggestion()],
    [sourceKeyPrefix(repo, "other")]: [suggestion({ id: 2 })],
  });

  await shipped(gh, hs);

  assert.deepEqual(hs.accepted, [1]);
});

test("a commit that matches two different commits is skipped, not guessed", async () => {
  const same = commit("c", { message: "Fix lint" });
  const gh = fakeGitHub({
    commits: [{ ...same, sha: "picked" }],
    pulls: [
      { number: 3, merged_at: "x", head: { ref: "a" } },
      { number: 4, merged_at: "x", head: { ref: "b" } },
    ],
    commitsByPull: { 3: [same], 4: [{ ...same, sha: "d" }] },
  });
  const hs = fakeHelpSite({ [sourceKeyPrefix(repo, "a")]: [suggestion()], [sourceKeyPrefix(repo, "b")]: [suggestion({ id: 2 })] });
  const lines = [];

  await onPush({ event: { ref: "refs/heads/main", before: "abc", after: "def" }, repo, hs, gh, onShip: "accept", productionBranch: "main", log: (l) => lines.push(l) });

  assert.deepEqual(hs.accepted, []);
  assert.match(lines.join("\n"), /matches #3 and #4: skipped/);
});

test("recent PRs' commits are read once per push, however many commits it has", async () => {
  const gh = fakeGitHub({
    commits: [commit("p1"), commit("p2"), commit("p3")],
    pulls: [{ number: 3, merged_at: "x", head: { ref: "a" } }, { number: 4, merged_at: "x", head: { ref: "b" } }],
  });

  await shipped(gh, fakeHelpSite({}));

  assert.equal(gh.calls.pullCommits, 2);
});

test("commitInfo reads the compare API's and the push event's commit shapes", () => {
  assert.deepEqual(
    commitInfo({ sha: "a", commit: { message: "Msg\n", author: { email: "d@x", date: "2026-12-05T10:00:00Z" } } }),
    { sha: "a", message: "Msg", author: "d@x", date: "2026-12-05T10:00:00Z" },
  );
  assert.deepEqual(
    commitInfo({ id: "b", message: "Msg", author: { email: "d@x" }, timestamp: "2026-12-05T10:00:00Z" }),
    { sha: "b", message: "Msg", author: "d@x", date: "2026-12-05T10:00:00Z" },
  );
});

test("one original commit in stacked PRs ships both PRs", async () => {
  const original = commit("orig", { message: "HSD-2: Kit section" });
  const gh = fakeGitHub({
    commits: [{ ...original, sha: "picked" }],
    pulls: [
      { number: 80, merged_at: "x", head: { ref: "parent" } },
      { number: 76, merged_at: "x", head: { ref: "child" } },
    ],
    commitsByPull: { 80: [original], 76: [original] },
  });
  const hs = fakeHelpSite({ [sourceKeyPrefix(repo, "child")]: [suggestion()] });

  await shipped(gh, hs);

  assert.deepEqual(hs.accepted, [1]);
});
