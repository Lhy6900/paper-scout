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
const VIEWS = { all: "全部", pending: "待审", chosen: "我的选择" };
const CHOSEN_DECISIONS = ["reproduce", "archive", "save"];
const ISSUE_URL = "https://github.com/Lhy6900/paper-scout-reviews/issues/new";
const URL_LIMIT = 6000;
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

function notify(message, error = false) {
  const feedback = get("feedback");
  feedback.hidden = false;
  feedback.textContent = message;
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
  const decisionChanged = states.get(id)?.decision !== state?.decision;
  if (decisionChanged) {
    if (state) recentChoices.add(id);
    else recentChoices.delete(id);
  }

  if (state) {
    delete state.opened;
    states.set(id, state);
  } else {
    states.delete(id);
  }
  batches = [];
  get("feedback").hidden = true;
  store();
  syncRow(id);
  const focused = document.activeElement;
  if (decisionChanged && view === "chosen" && sort === "date") {
    const row = rows.get(id);
    const group = choiceGroups.get(state?.decision);
    if (group && row.article.parentElement !== group.section) {
      const following = Array.from(group.section.querySelectorAll(".paper")).find((article) => {
        return rows.get(article.dataset.arxivId).paper.listed < row.paper.listed;
      });
      group.section.insertBefore(row.article, following ?? null);
    }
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
    const state = { ...states.get(id), decision };
    if (!needsOrganization(decision)) delete state.organization;
    setState(id, state);
  });
  const organizations = radioGroup(organizationGroup, "整理方式（必选）", `organization-${id}`, ORGANIZATIONS, (organization) => {
    setState(id, { ...states.get(id), organization });
  });
  const reasonLabel = element("label", "reason");
  const reasonText = element("span");
  const reason = element("input");
  reason.type = "text";
  reason.maxLength = REASON_LIMIT;
  reason.addEventListener("input", () => setState(id, { ...states.get(id), reason: reason.value }));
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
  const state = states.get(id);
  for (const [value, input] of row.decisions) input.checked = value === state?.decision;
  for (const [value, input] of row.organizations) input.checked = value === state?.organization;
  row.organizationGroup.hidden = !needsOrganization(state?.decision);
  if (!row.organizationGroup.hidden && state.organization) row.organizationGroup.removeAttribute("data-missing");
  row.reasonLabel.hidden = !state?.decision;
  row.reasonText.textContent = state?.decision === "reject" ? "不要的原因（可选）" : "理由或备注（可选）";
  if (row.reason.value !== (state?.reason || "")) row.reason.value = state?.reason || "";
  row.stateText.textContent = state?.opened ? "已打开提交页" : "未提交";
  row.clear.hidden = !state?.decision;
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
    const group = view === "chosen" ? choiceGroups.get(states.get(id)?.decision) : dateGroups.get(paper.listed);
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
    const decision = states.get(id)?.decision;
    const recent = recentChoices.has(id);
    const matchesFilters = (!onlyPicks || pickBadge)
      && (!track || paper.track === track)
      && (!code || Boolean(paper.github_url) === (code === "yes"))
      && terms.every((term) => searchable.includes(term));
    const excludedRejection = view === "all" && hideRejected && decision === "reject" && !recent;
    let group = dateGroups.get(paper.listed);
    let inView = !excludedRejection;
    if (view === "pending") inView = !decision || recent;
    if (view === "chosen") {
      group = choiceGroups.get(decision);
      const editingRejection = decision === "reject" && recent;
      if (grouped && editingRejection) group = groups.find(({ section }) => section === article.parentElement);
      inView = Boolean(group) || (!grouped && editingRejection);
    }
    article.hidden = !(inView && matchesFilters);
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
    const messages = { all: "没有符合条件的论文。", pending: "没有符合条件的待审论文。", chosen: "没有符合条件的个人选择。" };
    empty.textContent = messages[view];
  }
}

function refreshSummary() {
  const current = [...rows.keys()].map((id) => states.get(id));
  const opened = current.filter((state) => state?.opened).length;
  const chosen = current.filter((state) => state?.decision).length;
  const rejected = current.filter((state) => state?.decision === "reject").length;
  const unreviewed = rows.size - chosen;
  const unsubmitted = chosen - opened;
  const counts = { all: rows.size, pending: unreviewed, chosen: chosen - rejected };
  for (const button of viewButtons) button.textContent = `${VIEWS[button.value]}（${counts[button.value]} 篇）`;
  get("unreviewed-count").textContent = `还有 ${unreviewed} 篇待审`;
  get("unsubmitted-info").hidden = !unsubmitted;
  get("unsubmitted-count").textContent = `另有 ${unsubmitted} 篇已选未提交`;
  get("rejected-label").textContent = `显示不要的（${rejected} 篇）`;
  get("pending-count").textContent = `还有 ${rows.size - opened} 篇没提交`;
  get("chosen-count").textContent = `已选 ${chosen} 篇 · 按本机打开提交页计`;
  get("submit").disabled = !rows.size;
  get("resubmit").hidden = opened === 0;
  get("copy").disabled = !rows.size;
}

function selectedReviews(includeOpened) {
  const items = [];
  const missing = [];
  for (const [id, row] of rows) {
    const state = states.get(id);
    if (!state || (!includeOpened && state.opened)) continue;
    const { decision, organization, reason } = state;
    if (!complete(state)) {
      missing.push(row);
      row.organizationGroup.setAttribute("data-missing", "");
      continue;
    }
    const review = { arxiv_id: id, decision };
    if (organization) review.organization = organization;
    const normalizedReason = reason?.replace(/\s+/g, " ").replace(/[\x1c-\x1e]/g, " ").trim();
    if (normalizedReason) review.reason = normalizedReason;
    items.push({ paper: row.paper, review });
  }
  if (missing.length) {
    const first = missing[0];
    if (!first.article.isConnected || first.article.hidden) {
      get("filters").reset();
      if (view === "pending") activateView("all");
      else applyFilters();
    }
    first.organizations.values().next().value.focus();
    const titles = missing.map(({ paper }) => `${paper.arxiv_id} ${paper.title}`).join("；");
    notify(`请为以下论文选择整理方式：${titles}`, true);
    return null;
  }
  if (!items.length) {
    notify("没有待提交的选择。可以先选几篇，或点「重新提交」。", true);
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

function issueUrl(items, part, count) {
  const title = count > 1 ? `论文审核（${part}/${count}）` : "论文审核";
  return `${ISSUE_URL}?${new URLSearchParams({ title, body: issueBody(items) })}`;
}

function splitBatches(items) {
  const result = [];
  let batch = [];
  for (const item of items) {
    const combined = [...batch, item];
    const part = result.length + 1;
    // The final part count can only be shorter than this upper bound.
    if (issueUrl(combined, part, items.length).length <= URL_LIMIT) {
      batch = combined;
    } else {
      if (!batch.length || issueUrl([item], part + 1, items.length).length > URL_LIMIT) {
        throw new Error(`论文 ${item.paper.arxiv_id} 的审核网址超过 ${URL_LIMIT} 字符，请缩短备注或复制审核结果。`);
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
    states.get(review.arxiv_id).opened = true;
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

function submit(includeOpened) {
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
get("submit").addEventListener("click", () => submit(false));
get("resubmit").addEventListener("click", () => submit(true));
get("open-next").addEventListener("click", openNext);
get("copy").addEventListener("click", copyReviews);
start();
