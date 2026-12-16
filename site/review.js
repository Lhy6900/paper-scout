"use strict";

const TRACKS = {
  "new-route": "新路线", "expert-rua": "仿真专家与 RUA", student: "学生策略",
  "humanoid-vla": "人形与 VLA", real2sim: "Real2Sim", other: "其他",
};
const DECISIONS = { reject: "不要", save: "先存着", archive: "归档", reproduce: "归档并考虑复现" };
const ORGANIZATIONS = { "open-research": "开放式调研", "goal-directed": "目标导向" };
const STORAGE_KEY = "paper-scout:reviews:v1";
const SHOW_REJECTED_KEY = "paper-scout:show-rejected:v1";
const VIEW_KEY = "paper-scout:view:v1";
const SORT_KEY = "paper-scout:sort:v1";
const VIEWS = { all: "全部", pending: "待审", chosen: "我的选择", rejected: "不要的" };
const CHOSEN_DECISIONS = ["reproduce", "archive", "save"];
const REVIEW_AUTHOR = "Lhy6900";
const REVIEW_REPO = `${REVIEW_AUTHOR}/paper-scout-reviews`;
const ISSUE_URL = `https://github.com/${REVIEW_REPO}/issues`;
const ISSUES_API = `/repos/${REVIEW_REPO}/issues`;
const GITHUB_TOKEN_KEY = "paper-scout:github-token:v1";
const GITHUB_REFRESH_INTERVAL_MS = 60_000;
const URL_LIMIT = 6000;
const ISSUE_BODY_LIMIT = 65536;
const REASON_LIMIT = 240;
const get = (id) => document.getElementById(id);
const states = new Map();
const rows = new Map();
const dateGroups = new Map();
const choiceGroups = new Map();
const recentChoices = new Set();
const viewButtons = Array.from(get("views").querySelectorAll("button"));
const scoreList = element("div", "score-list");
let view = "all";
let sort = "date";
let batches = [];
let nextBatch = 0;
let githubToken = "";
let githubLogin = "";
let githubSnapshot = null;
let githubBusy = "";
let lastGithubReadAt = 0;
let githubManualSubmit = false;
let editingNote = null;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function externalLink(url, text) {
  const link = element("a", "", text);
  const parsed = new URL(url);
  if (parsed.protocol === "https:") link.href = parsed.href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function needsOrganization(decision) {
  return decision === "archive" || decision === "reproduce";
}

function complete(state) {
  return Boolean(state?.decision && (!needsOrganization(state.decision) || state.organization));
}

function stateFor(id) {
  return states.get(id) ?? githubSnapshot?.reviews.get(id)?.state;
}

function reviewData(id, state) {
  const { decision, organization, reason } = state;
  const review = { arxiv_id: id, decision };
  if (organization) review.organization = organization;
  const normalizedReason = reason?.replace(/[\s\x1c-\x1f\u0085]+/g, " ").trim().replace(/[\ud800-\udfff]/gu, "�");
  if (normalizedReason) review.reason = normalizedReason;
  return review;
}

function sameReview(left, right) {
  return Boolean(left && right && left.decision === right.decision
    && left.organization === right.organization && left.reason === right.reason);
}

function submitted(id) {
  const local = states.get(id);
  if (!githubToken) return local?.opened === true;
  const remote = githubSnapshot?.reviews.get(id)?.state;
  return Boolean(remote && (!local || sameReview(local, remote) || sameReview(reviewData(id, local), remote)));
}

function showMessage(id, message) {
  const node = get(id);
  if (node.textContent !== message) node.textContent = message;
  node.hidden = !message;
}

function notify(message, error = false, issueNumbers = []) {
  const feedback = get("feedback");
  feedback.hidden = false;
  feedback.replaceChildren(message);
  if (issueNumbers.length) {
    feedback.append("（");
    for (const [index, number] of issueNumbers.entries()) {
      if (index) feedback.append("、");
      feedback.append(externalLink(`${ISSUE_URL}/${number}`, `#${number}`));
    }
    feedback.append("）");
  }
  feedback.toggleAttribute("data-error", error);
}

function store() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(states)));
    return true;
  } catch {
    notify("浏览器无法保存选择，刷新后可能丢失。", true);
    return false;
  }
}

function restore() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    for (const [id, value] of Object.entries(saved)) {
      if (!value || !Object.hasOwn(DECISIONS, value.decision)) continue;
      const state = { decision: value.decision };
      if (needsOrganization(state.decision) && Object.hasOwn(ORGANIZATIONS, value.organization)) {
        state.organization = value.organization;
      }
      if (typeof value.reason === "string") {
        state.reason = value.reason.slice(0, REASON_LIMIT);
      }
      if (value.opened === true && complete(state)) state.opened = true;
      states.set(id, state);
    }
  } catch {
    notify("浏览器无法读取已保存的选择。", true);
  }
}

function setState(id, state) {
  const previousDecision = stateFor(id)?.decision;
  if (state) {
    delete state.opened;
    states.set(id, state);
  } else {
    states.delete(id);
  }
  const decision = stateFor(id)?.decision;
  const decisionChanged = previousDecision !== decision;
  if (decisionChanged) {
    if (state || view === "rejected") recentChoices.add(id);
    else recentChoices.delete(id);
  }
  batches = [];
  if (githubBusy !== "submit") get("feedback").hidden = true;
  store();
  syncRow(id);
  const focused = document.activeElement;
  if (decisionChanged && view === "chosen" && sort === "date") {
    placeChosenPaper(rows.get(id), choiceGroups.get(decision));
  }
  refreshSummary();
  applyFilters();
  if (focused !== document.activeElement && rows.get(id).article.contains(focused)) focused.focus();
}

function radioGroup(parent, legendText, name, options, onChange) {
  parent.append(element("legend", "", legendText));
  const inputs = new Map();
  for (const [value, labelText] of Object.entries(options)) {
    const label = element("label", "choice");
    const input = element("input");
    Object.assign(input, { type: "radio", name, value });
    input.addEventListener("change", () => onChange(value));
    label.append(input, element("span", "", labelText));
    parent.append(label);
    inputs.set(value, input);
  }
  return inputs;
}

function reviewControls(paper) {
  const id = paper.arxiv_id;
  const controls = element("div", "review-controls");
  const decisionGroup = element("fieldset", "choices");
  const organizationGroup = element("fieldset", "organization");
  const decisions = radioGroup(decisionGroup, "审核选择", `decision-${id}`, DECISIONS, (decision) => {
    const state = { ...stateFor(id), decision };
    if (!needsOrganization(decision)) delete state.organization;
    setState(id, state);
  });
  const organizations = radioGroup(organizationGroup, "整理方式（必选）", `organization-${id}`, ORGANIZATIONS, (organization) => {
    setState(id, { ...stateFor(id), organization });
  });
  const reasonLabel = element("label", "reason");
  const reasonText = element("span");
  const reason = element("input");
  reason.type = "text";
  reason.maxLength = REASON_LIMIT;
  reason.addEventListener("input", () => {
    const state = stateFor(id) ?? (editingNote?.id === id ? editingNote.state : null);
    if (state) setState(id, { ...state, reason: reason.value });
  });
  reason.addEventListener("blur", () => {
    if (editingNote?.id !== id) return;
    editingNote = null;
    syncRow(id);
    syncChosenPaper(id, rows.get(id));
    applyFilters();
  });
  reasonLabel.append(reasonText, reason);
  const stateLine = element("div", "paper-state");
  const stateText = element("span");
  const clear = element("button", "text-button clear-choice", "清除选择");
  clear.type = "button";
  clear.addEventListener("click", () => {
    decisions.values().next().value.focus();
    setState(id, null);
  });
  stateLine.append(stateText, clear);
  controls.append(decisionGroup, organizationGroup, reasonLabel, stateLine);
  return { controls, decisions, organizations, organizationGroup, reasonLabel, reasonText, reason, stateText, clear };
}

function syncRow(id) {
  const row = rows.get(id);
  const state = stateFor(id);
  const isSubmitted = submitted(id);
  for (const [value, input] of row.decisions) input.checked = value === state?.decision;
  for (const [value, input] of row.organizations) input.checked = value === state?.organization;
  row.organizationGroup.hidden = !needsOrganization(state?.decision);
  if (!row.organizationGroup.hidden && state.organization) row.organizationGroup.removeAttribute("data-missing");
  if (editingNote?.id !== id) {
    row.reasonLabel.hidden = !state?.decision;
    row.reasonText.textContent = state?.decision === "reject" ? "不要的原因（可选）" : "理由或备注（可选）";
    if (row.reason.value !== (state?.reason || "")) row.reason.value = state?.reason || "";
  }
  if (githubToken) {
    row.stateText.textContent = isSubmitted ? "已提交到 GitHub" : "未提交";
  } else {
    row.stateText.textContent = isSubmitted ? "已打开提交页" : "未提交";
  }
  const hasRemote = githubSnapshot?.reviews.has(id);
  row.clear.textContent = hasRemote ? "撤销本机改动" : "清除选择";
  row.clear.hidden = !states.has(id) || Boolean(hasRemote && isSubmitted);
  row.stateText.parentElement.hidden = !state?.decision;
}

function makePickBadge() {
  const label = "文献 bot 挑的";
  const badge = element("span", "pick-badge");
  badge.title = label;
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 32 24");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  // Fixed inline artwork for the robot and star.
  svg.innerHTML = `<title>文献 bot 挑的</title>
    <path d="M10 3v4 M8 3h4 M3 11H1v5h2 M17 11h2v5h-2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
    <rect x="3" y="7" width="14" height="13" rx="3" fill="none" stroke="currentColor" stroke-width="1.5"/>
    <path d="M7 12h.01 M13 12h.01 M8 16h4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
    <path d="m25 3 1.8 4.4 4.7.4-3.6 3.1 1.1 4.6-4-2.4-4 2.4 1.1-4.6-3.6-3.1 4.7-.4Z" fill="currentColor"/>`;
  badge.append(svg);
  return badge;
}

function paperElement(paper, pick) {
  const id = paper.arxiv_id;
  const article = element("article", "paper");
  article.dataset.arxivId = id;
  const description = element("div");
  const meta = element("div", "paper-meta");
  const listed = element("time", "listed-date", paper.listed);
  listed.dateTime = paper.listed;
  meta.append(element("span", "track-label", TRACKS[paper.track]), element("span", "arxiv-id", `arXiv:${id}`), listed);
  const title = element("h3");
  title.id = `title-${id}`;
  title.append(externalLink(`https://arxiv.org/abs/${id}v${paper.version}`, paper.title));
  article.setAttribute("aria-labelledby", title.id);
  const titleRow = element("div", "title-row");
  titleRow.append(title);
  description.append(meta, titleRow);
  if (paper.score) {
    const { total, new_route, fit, evidence, solid } = paper.score;
    const score = element("span", "score-total", String(total));
    score.title = `总分 ${total} / 100`;
    titleRow.append(score);
    description.append(element("p", "score-detail", `新路线 ${new_route} · 契合 ${fit} · 实验 ${evidence} · 扎实 ${solid}`));
  }
  if (paper.institutions.length) description.append(element("p", "institutions", paper.institutions.join(" · ")));
  const abstract = element("p", "abstract", paper.abstract_zh);
  const links = element("div", "paper-links");
  if (paper.abstract_zh.length > 105) {
    abstract.classList.add("clamped");
    abstract.id = `abstract-${id}`;
    const expand = element("button", "text-button", "展开摘要");
    expand.type = "button";
    expand.setAttribute("aria-expanded", "false");
    expand.setAttribute("aria-controls", abstract.id);
    expand.addEventListener("click", () => {
      const collapsed = abstract.classList.toggle("clamped");
      expand.setAttribute("aria-expanded", String(!collapsed));
      expand.textContent = collapsed ? "展开摘要" : "收起摘要";
    });
    links.append(expand);
  }
  links.append(paper.github_url ? externalLink(paper.github_url, "GitHub ↗") : element("span", "", "没找到代码"));
  if (paper.project_url) links.append(externalLink(paper.project_url, "项目页 ↗"));
  description.append(abstract, links);
  let pickNote, pickBadge;
  if (pick) {
    pickNote = element("p", "pick-note", `文献 bot：${pick}`);
    pickBadge = makePickBadge();
    pickNote.hidden = pickBadge.hidden = !get("show-picks").checked;
    titleRow.append(pickBadge);
    description.append(pickNote);
  }
  const review = reviewControls(paper);
  article.append(description, review.controls);
  return {
    ...review, paper, article, pickNote, pickBadge,
    searchable: [paper.title, ...paper.institutions, paper.abstract_zh, id].join("\n").toLowerCase(),
  };
}

function paperGroup(kind, key, label) {
  const section = element("section", `paper-group ${kind}-group`);
  const header = element("header", "group-header");
  const heading = element("h2", "", label);
  heading.id = `${kind}-${key}`;
  const count = element("p");
  header.append(heading, count);
  section.append(header);
  section.setAttribute("aria-labelledby", heading.id);
  return { section, count, total: 0, visible: 0 };
}

function addPaper(paper, pick) {
  if (!dateGroups.has(paper.listed)) dateGroups.set(paper.listed, paperGroup("date", paper.listed, paper.listed));
  rows.set(paper.arxiv_id, paperElement(paper, pick));
  syncRow(paper.arxiv_id);
}

function activeGroups() {
  const groups = [...(view === "chosen" ? choiceGroups : dateGroups).values()];
  return view === "pending" ? groups.reverse() : groups;
}

function placeChosenPaper({ article, paper }, group) {
  if (!group || article.parentElement === group.section) return;
  const following = Array.from(group.section.querySelectorAll(".paper")).find((other) => {
    return rows.get(other.dataset.arxivId).paper.listed < paper.listed;
  });
  group.section.insertBefore(article, following ?? null);
}

function syncChosenPaper(id, row) {
  if (view !== "chosen" || sort !== "date" || editingNote?.id === id) return;
  const decision = stateFor(id)?.decision;
  const group = choiceGroups.get(decision);
  if (group) placeChosenPaper(row, group);
  else if (decision !== "reject" || !recentChoices.has(id)) row.article.remove();
}

function arrangePapers() {
  const container = get("paper-groups");
  if (sort === "score") {
    const ordered = [...rows.values()].sort(({ paper: left }, { paper: right }) => {
      const difference = (right.score?.total ?? -1) - (left.score?.total ?? -1);
      return difference || right.listed.localeCompare(left.listed);
    });
    scoreList.replaceChildren(...ordered.map(({ article }) => article));
    container.replaceChildren(scoreList);
    return;
  }
  for (const [id, { article, paper }] of rows) {
    const group = view === "chosen" ? choiceGroups.get(stateFor(id)?.decision) : dateGroups.get(paper.listed);
    if (group) group.section.append(article);
    else article.remove();
  }
  container.replaceChildren(...activeGroups().map(({ section }) => section));
}

function showView(nextView) {
  view = nextView;
  recentChoices.clear();
  history.scrollRestoration = view === "pending" ? "manual" : "auto";
  for (const button of viewButtons) button.setAttribute("aria-pressed", String(button.value === view));
  get("rejected-filter").hidden = view !== "all";
  get("pending-info").hidden = view !== "pending";
  get("chosen-info").hidden = view !== "chosen";
  arrangePapers();
  applyFilters();
  window.scrollTo(0, 0);
}

function applyFilters() {
  const terms = get("search").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const track = get("track").value;
  const code = get("code").value;
  const hideRejected = !get("show-rejected").checked;
  const showPicks = get("show-picks").checked;
  const onlyPicks = showPicks && get("only-picks").checked;
  const grouped = sort === "date";
  const groups = grouped ? activeGroups() : [];
  for (const group of groups) group.total = group.visible = 0;
  let matches = 0;
  let visiblePicks = 0;
  let hiddenRejected = false;
  for (const [id, { paper, article, searchable, pickBadge }] of rows) {
    const decision = stateFor(id)?.decision;
    const recent = recentChoices.has(id);
    const editing = editingNote?.id === id;
    const matchesFilters = (!onlyPicks || pickBadge)
      && (!track || paper.track === track)
      && (!code || Boolean(paper.github_url) === (code === "yes"))
      && terms.every((term) => searchable.includes(term));
    const excludedRejection = view === "all" && hideRejected && decision === "reject" && !recent;
    let group = dateGroups.get(paper.listed);
    let inView = !excludedRejection;
    if (view === "pending") inView = !decision || recent;
    if (view === "rejected") inView = decision === "reject" || recent;
    if (view === "chosen") {
      group = choiceGroups.get(decision);
      const editingRejection = decision === "reject" && recent;
      if (grouped && (editingRejection || editing)) group = groups.find(({ section }) => section === article.parentElement);
      inView = Boolean(group) || (!grouped && editingRejection);
    }
    article.hidden = !editing && !(inView && matchesFilters);
    if (grouped && group) group.total += 1;
    if (!article.hidden) {
      if (grouped) group.visible += 1;
      matches += 1;
      if (showPicks && pickBadge) visiblePicks += 1;
    } else if (matchesFilters && excludedRejection) {
      hiddenRejected = true;
    }
  }
  for (const { section, count, total, visible } of groups.values()) {
    section.hidden = !visible;
    count.textContent = visible === total ? `${total} 篇` : `${visible} / ${total} 篇`;
  }
  get("pick-summary").hidden = !showPicks;
  const pickCount = get("pick-count");
  const pickCountText = showPicks ? `文献 bot 挑了 ${visiblePicks} 篇` : "";
  if (pickCount.textContent !== pickCountText) pickCount.textContent = pickCountText;

  const empty = get("empty");
  empty.hidden = Boolean(matches);
  if (hiddenRejected) {
    empty.textContent = "符合当前筛选条件的论文都标了不要，勾选「显示不要的」可以看到。";
  } else if (!rows.size) {
    empty.textContent = "暂无候选论文。";
  } else {
    const messages = {
      all: "没有符合条件的论文。",
      pending: "没有符合条件的待审论文。",
      chosen: "没有符合条件的个人选择。",
      rejected: "没有符合条件的已标为「不要」的论文。",
    };
    empty.textContent = messages[view];
  }
}

function refreshSummary() {
  let submittedCount = 0;
  let chosen = 0;
  let rejected = 0;
  let missingReviews = 0;
  for (const id of rows.keys()) {
    const state = stateFor(id);
    if (!state?.decision) continue;
    chosen += 1;
    if (state.decision === "reject") rejected += 1;
    if (submitted(id)) submittedCount += 1;
    else if (githubSnapshot && state.opened) missingReviews += 1;
  }
  const unreviewed = rows.size - chosen;
  const unsubmitted = chosen - submittedCount;
  const counts = { all: rows.size, pending: unreviewed, chosen: chosen - rejected, rejected };
  for (const button of viewButtons) button.textContent = `${VIEWS[button.value]}（${counts[button.value]} 篇）`;
  get("unreviewed-count").textContent = `还有 ${unreviewed} 篇待审`;
  get("unsubmitted-info").hidden = !unsubmitted;
  get("unsubmitted-count").textContent = `另有 ${unsubmitted} 篇已选未提交`;
  get("rejected-label").textContent = `显示不要的（${rejected} 篇）`;
  if (githubToken) {
    get("pending-count").textContent = `${unsubmitted} 篇待提交`;
    get("chosen-count").textContent = `已选 ${chosen} 篇 · ${submittedCount} 篇已提交到 GitHub`;
    get("chosen-source").textContent = "显示 GitHub 审核记录和本机选择。";
  } else {
    get("pending-count").textContent = `还有 ${rows.size - submittedCount} 篇没提交`;
    get("chosen-count").textContent = `已选 ${chosen} 篇 · 按本机打开提交页计`;
    get("chosen-source").textContent = "这里只显示这个浏览器里的选择。";
  }
  showMessage("github-missing-reviews", missingReviews
    ? `有 ${missingReviews} 篇打开过提交页但 GitHub 上没有，可能没点 Create。` : "");
  const submitButton = get("submit");
  submitButton.disabled = !rows.size || Boolean(githubBusy) || (Boolean(githubToken) && !githubLogin);
  if (githubBusy === "submit") submitButton.textContent = "提交中…";
  else if (githubLogin && githubLogin !== REVIEW_AUTHOR) submitButton.textContent = "打开 GitHub 提交页";
  else submitButton.textContent = "提交审核";
  get("resubmit").hidden = Boolean(githubToken) || submittedCount === 0;
  get("submit-manually").hidden = !githubManualSubmit;
  get("submit-manually").disabled = Boolean(githubBusy);
  get("copy").disabled = !rows.size;
}

function selectedReviews(includeSubmitted) {
  const items = [];
  const missing = [];
  for (const [id, row] of rows) {
    const state = stateFor(id);
    if (!state || (!includeSubmitted && submitted(id))) continue;
    if (!complete(state)) {
      missing.push(row);
      row.organizationGroup.setAttribute("data-missing", "");
      continue;
    }
    const review = states.has(id) ? reviewData(id, state) : { arxiv_id: id, ...state };
    items.push({ paper: row.paper, review });
  }
  if (missing.length) {
    const first = missing[0];
    if (!first.article.isConnected || first.article.hidden) {
      get("filters").reset();
      if (view === "pending" || view === "rejected") activateView("all");
      else applyFilters();
    }
    first.organizations.values().next().value.focus();
    const titles = missing.map(({ paper }) => `${paper.arxiv_id} ${paper.title}`).join("；");
    notify(`请为以下论文选择整理方式：${titles}`, true);
    return null;
  }
  if (!items.length) {
    notify(githubToken ? "没有待提交的选择。" : "没有待提交的选择。可以先选几篇，或点「重新提交」。", true);
    return null;
  }
  return items;
}

function issueBody(items) {
  const plain = (text) => text.replace(/[\\`*_[\]<>#~|]/g, "\\$&").replace(/\s+/g, " ");
  const lines = items.map(({ paper, review }) => {
    const { decision, organization, reason } = review;
    const shortened = Array.from(paper.title).slice(0, 64).join("");
    const title = plain(shortened) + (shortened.length < paper.title.length ? "…" : "");
    let line = `- ${review.arxiv_id} · ${title}：${DECISIONS[decision]}`;
    if (organization) line += ` · ${ORGANIZATIONS[organization]}`;
    if (reason) line += ` · ${plain(reason)}`;
    return line;
  });
  const payload = { schema_version: 1, reviews: items.map(({ review }) => review) };
  return `${lines.join("\n")}\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`;
}

function issueTitle(part, count) {
  return count > 1 ? `论文审核（${part}/${count}）` : "论文审核";
}

function issueUrl(items, part, count) {
  const query = new URLSearchParams({ title: issueTitle(part, count), body: issueBody(items) });
  return `${ISSUE_URL}/new?${query}`;
}

function splitBatches(items, direct = false) {
  const fits = (batch, part) => direct
    ? issueBody(batch).length <= ISSUE_BODY_LIMIT
    // The final part count can only be shorter than this upper bound.
    : issueUrl(batch, part, items.length).length <= URL_LIMIT;
  const result = [];
  let batch = [];
  for (const item of items) {
    const combined = [...batch, item];
    const part = result.length + 1;
    if (fits(combined, part)) {
      batch = combined;
    } else {
      if (!batch.length || !fits([item], part + 1)) {
        const limit = direct ? `正文超过 ${ISSUE_BODY_LIMIT}` : `审核网址超过 ${URL_LIMIT}`;
        throw new Error(`论文 ${item.paper.arxiv_id} 的${limit} 字符，请缩短备注或复制审核结果。`);
      }
      result.push(batch);
      batch = [item];
    }
  }
  result.push(batch);
  return result;
}

function openNext() {
  const items = batches[nextBatch];
  const url = issueUrl(items, nextBatch + 1, batches.length);
  const tab = window.open("about:blank", "_blank");
  if (!tab) {
    const message = "浏览器拦截了提交页。请允许弹出窗口，或复制审核结果。";
    if (get("submission").open) get("submission-progress").textContent = message;
    else notify(message, true);
    return;
  }
  tab.opener = null;
  tab.location.replace(url);
  for (const { review } of items) {
    const local = states.get(review.arxiv_id);
    if (local) local.opened = true;
    syncRow(review.arxiv_id);
  }
  nextBatch += 1;
  const label = batches.length > 1 ? `（${nextBatch}/${batches.length}）` : "";
  const message = `已打开提交页${label}，请在 GitHub 确认提交。`;
  if (store()) notify(message);
  refreshSummary();
  const dialog = get("submission");
  if (nextBatch < batches.length) {
    get("submission-progress").textContent = message;
    if (!dialog.open) dialog.showModal();
    get("open-next").focus();
  } else {
    if (dialog.open) dialog.close();
    batches = [];
  }
}

function submitManually(includeOpened) {
  const items = selectedReviews(includeOpened);
  if (!items) return;
  try {
    batches = splitBatches(items);
    nextBatch = 0;
    openNext();
  } catch (error) {
    notify(error.message, true);
  }
}

function jsonObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasFields(value, required, optional = []) {
  return jsonObject(value) && required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

// Keep the issue fence and payload checks aligned with scripts/read_reviews.py and scripts/schema.py.
function parseReviewPayload(body) {
  if (typeof body !== "string") throw new Error("invalid issue body");
  const fence = /(?:^|\n)```json[ \t]*\r?\n((?:[^\n]*\n)*?)```[ \t]*\r?(?=\n|$)/g;
  const blocks = [...body.matchAll(fence)];
  if (blocks.length !== 1) throw new Error("invalid issue fences");
  const text = blocks[0][1];
  const payload = JSON.parse(text);
  if (!hasFields(payload, ["schema_version", "reviews"]) || payload.schema_version !== 1
      || !Array.isArray(payload.reviews) || !payload.reviews.length) {
    throw new Error("invalid issue payload");
  }

  // JSON.parse checks the grammar but loses duplicate keys and the spelling of numbers.
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g);
  const containers = [];
  for (const [index, token] of tokens.entries()) {
    if (token === "{" || token === "[") {
      containers.push(token === "{" ? new Set() : null);
    } else if (token === "}" || token === "]") {
      containers.pop();
    } else if (token.startsWith('"') && tokens[index + 1] === ":") {
      const key = JSON.parse(token);
      const keys = containers.at(-1);
      if (keys.has(key)) throw new Error("duplicate issue field");
      keys.add(key);
      if (containers.length === 1 && key === "schema_version" && tokens[index + 2] !== "1") {
        throw new Error("invalid version number");
      }
    }
  }

  const identifiers = new Set();
  for (const review of payload.reviews) {
    if (!hasFields(review, ["arxiv_id", "decision"], ["organization", "reason"])) {
      throw new Error("invalid review fields");
    }
    const { arxiv_id: id, decision, organization, reason } = review;
    if (typeof id !== "string" || !/^(?:[0-9]{4}\.[0-9]{4,5}|[a-z][a-z0-9.-]*\/[0-9]{7})$/.test(id)
        || identifiers.has(id) || typeof decision !== "string" || !Object.hasOwn(DECISIONS, decision)) {
      throw new Error("invalid review ID or decision");
    }
    identifiers.add(id);
    if (needsOrganization(decision) ? typeof organization !== "string" || !Object.hasOwn(ORGANIZATIONS, organization)
      : Object.hasOwn(review, "organization")) {
      throw new Error("invalid review organization");
    }
    if (Object.hasOwn(review, "reason")) {
      // Match Python's whitespace-only, splitlines, UTF-8 and UTF-16 checks.
      const blank = /^[\x09-\x0d\x1c-\x20\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*$/;
      const invalidText = /[\n\r\v\f\x1c-\x1e\u0085\u2028\u2029\ud800-\udfff]/u;
      if (typeof reason !== "string" || reason.length > REASON_LIMIT || blank.test(reason) || invalidText.test(reason)) {
        throw new Error("invalid review reason");
      }
    }
  }
  return payload.reviews;
}

function validIssueNumber(number) {
  return Number.isSafeInteger(number) && number > 0;
}

function collectGithubReview(issue, snapshot) {
  if (jsonObject(issue) && (!jsonObject(issue.user) || issue.user.login !== REVIEW_AUTHOR || Object.hasOwn(issue, "pull_request"))) return;
  const number = issue?.number;
  try {
    const stamp = issue?.created_at;
    if (!validIssueNumber(number) || typeof stamp !== "string"
        || !/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/.test(stamp)
        || new Date(stamp).toISOString() !== stamp.replace("Z", ".000Z")) {
      throw new Error("invalid issue metadata");
    }
    for (const { arxiv_id: id, ...state } of parseReviewPayload(issue.body)) {
      if (!snapshot.history.has(id)) snapshot.history.set(id, []);
      snapshot.history.get(id).push(state);
      const previous = snapshot.reviews.get(id);
      if (!previous || stamp > previous.stamp || (stamp === previous.stamp && number > previous.number)) {
        snapshot.reviews.set(id, { stamp, number, state });
      }
    }
  } catch {
    snapshot.invalid.add(validIssueNumber(number) ? `#${number}` : "编号无效");
  }
}

class GithubError extends Error {
  constructor(status, rateLimited = false) {
    super();
    this.status = status;
    this.rateLimited = rateLimited;
  }
}

function githubErrorMessage(error, writing = false) {
  if (!(error instanceof GithubError)) return "GitHub 返回的数据格式有误，请稍后重试。";
  if (error.status === 0) return "无法连接 GitHub，请检查网络后重试。";
  if (error.status === 401) return "GitHub 认证失败（401）。令牌可能已过期、撤销或无效，请重新连接。";
  if (error.rateLimited) return `GitHub 请求达到频率限制（${error.status}），请稍后再试。`;
  if (error.status === 403 || error.status === 404) {
    if (writing) return `GitHub 拒绝创建 issue（${error.status}）。请用具有 Issues: Read and write 权限的令牌重新连接，或打开 GitHub 提交页。`;
    const reason = error.status === 403 ? "拒绝访问审核仓库" : "找不到审核仓库，或令牌无权访问";
    return `GitHub ${reason}（${error.status}）。请检查令牌选中的仓库及 Issues 权限，再重新连接。`;
  }
  if (writing && error.status === 410) return "审核仓库关闭了 Issues（410），GitHub 无法创建 issue。";
  if (writing && error.status === 422) return "GitHub 未接受本批 issue 的内容或请求（422）。请检查审核内容，或稍后再试。";
  return `GitHub ${writing ? "提交" : "读取"}失败（HTTP ${error.status}），请稍后重试。`;
}

async function githubRequest(token, path, issue) {
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (issue) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(`https://api.github.com${path}`, {
      headers,
      method: issue ? "POST" : "GET",
      body: issue ? JSON.stringify(issue) : undefined,
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new GithubError(0);
  }
  if (!response.ok) {
    const rateLimited = response.status === 429 || (response.status === 403
      && (response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0"));
    throw new GithubError(response.status, rateLimited);
  }
  return response;
}

async function readGithubReviews(token) {
  lastGithubReadAt = Date.now();
  const snapshot = { reviews: new Map(), history: new Map(), invalid: new Set() };
  const pageSize = 100;
  for (let page = 1; ; page += 1) {
    const query = new URLSearchParams({ state: "all", creator: REVIEW_AUTHOR, per_page: pageSize, page });
    const response = await githubRequest(token, `${ISSUES_API}?${query}`);
    const issues = await response.json();
    if (!Array.isArray(issues)) throw new Error("invalid issue list");
    for (const issue of issues) collectGithubReview(issue, snapshot);
    const links = response.headers.get("link");
    // GitHub exposes Link over CORS. A full page also covers intermediaries that omit it.
    if (!(/;\s*rel="next"/.test(links ?? "") || (!links && issues.length === pageSize))) return snapshot;
  }
}

function updateGithubControls() {
  const dialog = get("github-connection");
  const busy = Boolean(githubBusy);
  const connect = get("connect-github");
  const disconnect = get("disconnect-github");
  showMessage("github-status", githubLogin ? `已连接：${githubLogin}`
    : githubBusy === "connect" && !dialog.open ? "正在连接 GitHub…" : "");
  connect.textContent = githubToken ? "重新连接" : "连接 GitHub";
  connect.hidden = Boolean(githubLogin) && get("github-error").hidden && !githubManualSubmit;
  connect.disabled = busy;
  disconnect.hidden = !githubToken;
  disconnect.disabled = busy;
  get("github-author-warning").hidden = !githubLogin || githubLogin === REVIEW_AUTHOR;
  get("github-token").disabled = busy;
  get("cancel-github").disabled = busy;
  get("verify-github").disabled = busy;
  get("verify-github").textContent = githubBusy === "connect" ? "正在验证…" : "验证并连接";
  refreshSummary();
}

function reconcileLocalReviews(snapshot) {
  let changed = false;
  for (const [id, local] of states) {
    const latest = snapshot.reviews.get(id);
    if (!latest) continue;
    const normalized = reviewData(id, local);
    const matches = (remote) => sameReview(local, remote) || sameReview(normalized, remote);
    // A matching older issue only proves submission for choices whose GitHub page was opened.
    if (matches(latest.state) || (local.opened === true && snapshot.history.get(id).some(matches))) {
      states.delete(id);
      recentChoices.delete(id);
      changed = true;
    }
  }
  if (changed) store();
}

function applyGithubSnapshot(snapshot) {
  const focused = document.activeElement;
  const focusedId = focused?.closest(".paper")?.dataset.arxivId;
  if (snapshot && focusedId && rows.get(focusedId)?.reason === focused && editingNote?.id !== focusedId) {
    // Keep the note and its card in place until the editor loses focus.
    editingNote = { id: focusedId, state: stateFor(focusedId) };
  }
  githubSnapshot = snapshot;
  if (snapshot) reconcileLocalReviews(snapshot);
  const invalid = snapshot?.invalid;
  showMessage("github-invalid-issues", invalid?.size ? `以下 GitHub issue 的审核格式无效：${[...invalid].join("、")}。` : "");
  for (const [id, row] of rows) {
    syncRow(id);
    syncChosenPaper(id, row);
  }
  refreshSummary();
  applyFilters();
}

async function refreshGithubOnReturn() {
  if (document.visibilityState !== "visible" || !githubLogin || githubBusy
      || Date.now() - lastGithubReadAt < GITHUB_REFRESH_INTERVAL_MS) return;
  githubBusy = "refresh";
  updateGithubControls();
  try {
    applyGithubSnapshot(await readGithubReviews(githubToken));
    showMessage("github-error", "");
  } catch (error) {
    showMessage("github-error", githubErrorMessage(error));
  } finally {
    githubBusy = "";
    updateGithubControls();
  }
}

async function connectGithub(token, fromForm = false) {
  if (githubBusy || !token) return;
  githubBusy = "connect";
  showMessage("github-form-feedback", "");
  updateGithubControls();
  try {
    const user = await (await githubRequest(token, "/user")).json();
    const login = user?.login;
    if (typeof login !== "string" || !/^[a-z0-9][a-z0-9_-]{0,38}$/i.test(login) || login === token) {
      throw new Error("invalid login");
    }
    const snapshot = await readGithubReviews(token);
    if (fromForm) {
      try {
        localStorage.setItem(GITHUB_TOKEN_KEY, token);
      } catch {
        showMessage("github-form-feedback", "浏览器无法保存令牌。请允许本地存储后重新连接。");
        return;
      }
      get("github-connection").close();
    }
    githubToken = token;
    githubLogin = login;
    githubManualSubmit = false;
    get("feedback").hidden = true;
    showMessage("github-error", "");
    applyGithubSnapshot(snapshot);
  } catch (error) {
    showMessage(fromForm ? "github-form-feedback" : "github-error", githubErrorMessage(error));
  } finally {
    githubBusy = "";
    updateGithubControls();
    if (fromForm) {
      if (get("github-connection").open) get("github-token").focus();
      else get("disconnect-github").focus();
    }
  }
}

function disconnectGithub() {
  if (githubBusy) return;
  try {
    localStorage.removeItem(GITHUB_TOKEN_KEY);
  } catch {
    showMessage("github-error", "浏览器无法删除已保存的令牌，请在浏览器设置中清除此站点的存储。");
    updateGithubControls();
    return;
  }
  githubToken = githubLogin = "";
  githubManualSubmit = false;
  get("feedback").hidden = true;
  showMessage("github-error", "");
  applyGithubSnapshot(null);
  updateGithubControls();
  get("connect-github").focus();
}

async function submitGithubReviews() {
  if (githubBusy) return;
  githubBusy = "submit";
  githubManualSubmit = false;
  updateGithubControls();
  notify("正在读取 GitHub 上的最新审核记录…");
  try {
    // Check before every attempt, including retries after a lost POST response.
    applyGithubSnapshot(await readGithubReviews(githubToken));
    showMessage("github-error", "");
    const items = selectedReviews(false);
    if (!items) return;
    const parts = splitBatches(items, true);
    const created = new Set();
    let failure;
    try {
      for (const [index, part] of parts.entries()) {
        notify(`正在提交审核（${index + 1}/${parts.length}）…`);
        const issue = { title: issueTitle(index + 1, parts.length), body: issueBody(part) };
        const response = await githubRequest(githubToken, ISSUES_API, issue);
        const result = await response.json();
        if (!validIssueNumber(result?.number)) throw new Error("invalid created issue number");
        created.add(result.number);
      }
    } catch (error) {
      failure = error;
    }

    let snapshot;
    try {
      snapshot = await readGithubReviews(githubToken);
      for (const { review } of items) {
        const remote = snapshot.reviews.get(review.arxiv_id);
        if (sameReview(review, remote?.state)) created.add(remote.number);
      }
      applyGithubSnapshot(snapshot);
    } catch (error) {
      showMessage("github-error", githubErrorMessage(error));
    }
    const confirmed = snapshot && items.every(({ review }) => sameReview(review, snapshot.reviews.get(review.arxiv_id)?.state));
    if (confirmed) {
      notify("已提交到 GitHub", false, [...created]);
    } else if (failure) {
      githubManualSubmit = failure instanceof GithubError && !failure.rateLimited && [403, 404].includes(failure.status);
      if (failure instanceof GithubError && failure.status === 401) {
        showMessage("github-error", githubErrorMessage(failure));
      }
      const message = `${githubErrorMessage(failure, true)} 本机选择已保留。`;
      if (created.size) {
        notify(`GitHub 已收到部分审核。${message} 已提交`, true, [...created]);
      } else {
        notify(message, true);
      }
    } else {
      notify("已提交到 GitHub", false, [...created]);
      if (snapshot) showMessage("github-error", "暂未同步到全部新记录，下次提交前会再次读取 GitHub。");
    }
  } catch (error) {
    const message = githubErrorMessage(error);
    showMessage("github-error", message);
    notify("读取 GitHub 审核记录失败，本机选择已保留。", true);
  } finally {
    githubBusy = "";
    updateGithubControls();
  }
}

async function copyReviews() {
  const items = selectedReviews(true);
  if (!items) return;
  const body = issueBody(items);
  try {
    await navigator.clipboard.writeText(body);
    notify("已复制审核结果，可粘贴到 GitHub 的 issue 正文。");
  } catch {
    const text = get("copy-text");
    text.value = body;
    get("manual-copy").showModal();
    text.focus();
    text.select();
  }
}

function savePreference(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    notify("浏览器无法保存筛选设置，刷新后可能重置。", true);
  }
}

function activateView(nextView) {
  showView(nextView);
  savePreference(VIEW_KEY, nextView);
}

async function start() {
  for (const [value, label] of Object.entries(TRACKS)) get("track").add(new Option(label, value));
  for (const decision of CHOSEN_DECISIONS) choiceGroups.set(decision, paperGroup("choice", decision, DECISIONS[decision]));
  const showPicks = get("show-picks");
  showPicks.checked = false;
  get("only-picks").checked = false;
  const showRejected = get("show-rejected");
  try {
    showRejected.defaultChecked = localStorage.getItem(SHOW_REJECTED_KEY) === "true";
    const savedView = localStorage.getItem(VIEW_KEY);
    if (Object.hasOwn(VIEWS, savedView)) view = savedView;
    if (localStorage.getItem(SORT_KEY) === "score") sort = "score";
  } catch {
    notify("浏览器无法读取已保存的筛选设置。", true);
  }
  showRejected.checked = showRejected.defaultChecked;
  const sortControl = get("sort");
  for (const option of sortControl.options) option.defaultSelected = option.value === sort;
  sortControl.value = sort;
  restore();
  try {
    githubToken = localStorage.getItem(GITHUB_TOKEN_KEY) || "";
  } catch {
    showMessage("github-error", "浏览器无法读取已保存的 GitHub 连接。");
  }
  const connection = connectGithub(githubToken);
  try {
    const response = await fetch("./catalog.json");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const catalog = await response.json();
    for (const paper of catalog.papers) addPaper(paper, catalog.picks[paper.arxiv_id]);
    showView(view);
    refreshSummary();
    showPicks.disabled = false;
  } catch {
    get("empty").hidden = false;
    get("empty").textContent = "加载论文失败。请刷新页面后重试。";
  } finally {
    await connection;
    get("papers").setAttribute("aria-busy", "false");
  }
}

get("filters").addEventListener("input", (event) => {
  const { target } = event;
  if (target.id === "show-rejected") {
    // Submission can reset the other filters to reveal an incomplete review.
    target.defaultChecked = target.checked;
    savePreference(SHOW_REJECTED_KEY, String(target.checked));
  }
  if (target.id !== "only-picks") recentChoices.clear();
  if (target.id === "sort") {
    sort = target.value;
    for (const option of target.options) option.defaultSelected = option.value === sort;
    target.value = sort;
    savePreference(SORT_KEY, sort);
    arrangePapers();
  }
  applyFilters();
});
get("filters").addEventListener("submit", (event) => event.preventDefault());
for (const button of viewButtons) {
  button.addEventListener("click", () => {
    if (button.value !== view) activateView(button.value);
  });
}
get("show-picks").addEventListener("change", (event) => {
  const showPicks = event.target.checked;
  if (!showPicks) get("only-picks").checked = false;
  for (const { pickNote, pickBadge } of rows.values()) {
    if (pickNote) pickNote.hidden = pickBadge.hidden = !showPicks;
  }
  applyFilters();
});
get("connect-github").addEventListener("click", () => {
  showMessage("github-form-feedback", "");
  get("github-connection").showModal();
});
get("disconnect-github").addEventListener("click", disconnectGithub);
get("cancel-github").addEventListener("click", () => get("github-connection").close());
get("github-connection").addEventListener("cancel", (event) => {
  if (githubBusy) event.preventDefault();
});
get("github-connection").addEventListener("close", () => { get("github-token").value = ""; });
get("github-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = get("github-token");
  const token = input.value.trim();
  input.value = "";
  if (token) connectGithub(token, true);
  else showMessage("github-form-feedback", "请粘贴 GitHub 令牌。");
});
get("submit").addEventListener("click", () => {
  if (githubLogin === REVIEW_AUTHOR) submitGithubReviews();
  else submitManually(false);
});
get("resubmit").addEventListener("click", () => submitManually(true));
get("submit-manually").addEventListener("click", () => submitManually(false));
get("open-next").addEventListener("click", openNext);
get("copy").addEventListener("click", copyReviews);
document.addEventListener("visibilitychange", refreshGithubOnReturn);
start();
