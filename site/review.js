"use strict";

const TRACKS = {
  "new-route": "新路线", "expert-rua": "仿真专家与 RUA", student: "学生策略",
  "humanoid-vla": "人形与 VLA", real2sim: "Real2Sim", other: "其他",
};
const DECISIONS = { reject: "不要", save: "先存着", archive: "归档", reproduce: "归档并考虑复现" };
const ORGANIZATIONS = { "open-research": "开放式调研", "goal-directed": "目标导向" };
const STORAGE_KEY = "paper-scout:reviews:v1";
const SHOW_REJECTED_KEY = "paper-scout:show-rejected:v1";
const ISSUE_URL = "https://github.com/Lhy6900/paper-scout-reviews/issues/new";
const URL_LIMIT = 6000;
const REASON_LIMIT = 240;
const get = (id) => document.getElementById(id);
const states = new Map();
const rows = new Map();
const groups = new Map();
const recentlyRejected = new Set();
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
  if (state?.decision !== "reject") recentlyRejected.delete(id);
  else if (states.get(id)?.decision !== "reject") recentlyRejected.add(id);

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
  refreshSummary();
  applyFilters();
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
  row.stateText.textContent = state?.opened ? "已打开提交页" : "";
  row.clear.hidden = !state?.decision;
  row.stateText.parentElement.hidden = !state?.decision;
}

function paperElement(paper, pick) {
  const id = paper.arxiv_id;
  const article = element("article", "paper");
  article.dataset.arxivId = id;
  const description = element("div");
  const meta = element("div", "paper-meta");
  meta.append(element("span", "track-label", TRACKS[paper.track]), element("span", "arxiv-id", `arXiv:${id}`));
  const title = element("h3");
  title.id = `title-${id}`;
  title.append(externalLink(`https://arxiv.org/abs/${id}v${paper.version}`, paper.title));
  article.setAttribute("aria-labelledby", title.id);
  description.append(meta, title);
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
  let pickNote;
  if (pick) {
    pickNote = element("p", "pick-note", `文献 bot：${pick}`);
    pickNote.hidden = !get("show-picks").checked;
    description.append(pickNote);
  }
  const review = reviewControls(paper);
  article.append(description, review.controls);
  return {
    ...review, paper, article, pickNote,
    searchable: [paper.title, ...paper.institutions, paper.abstract_zh, id].join("\n").toLowerCase(),
  };
}

function addPaper(paper, pick) {
  if (!groups.has(paper.listed)) {
    const section = element("section", "date-group");
    const heading = element("header", "date-header");
    const day = element("h2", "", paper.listed);
    day.id = `date-${paper.listed}`;
    const count = element("p");
    heading.append(day, count);
    section.append(heading);
    section.setAttribute("aria-labelledby", day.id);
    get("papers").append(section);
    groups.set(paper.listed, { section, count, total: 0, visible: 0 });
  }
  const group = groups.get(paper.listed);
  const row = paperElement(paper, pick);
  group.section.append(row.article);
  group.total += 1;
  rows.set(paper.arxiv_id, row);
  syncRow(paper.arxiv_id);
}

function applyFilters(keepFocus = true) {
  const terms = get("search").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const track = get("track").value;
  const code = get("code").value;
  const review = get("review-status").value;
  const hideRejected = !get("show-rejected").checked;
  for (const group of groups.values()) group.visible = 0;
  let matches = 0;
  let hiddenRejected = false;
  for (const [id, row] of rows) {
    const { paper, article, searchable } = row;
    const state = states.get(id);
    const matchesFilters = (!track || paper.track === track)
      && (!code || Boolean(paper.github_url) === (code === "yes"))
      && (!review || complete(state) === (review === "done"))
      && terms.every((term) => searchable.includes(term));
    const excludedRejection = hideRejected && state?.decision === "reject";
    const editing = keepFocus && article.contains(document.activeElement);
    article.hidden = !((matchesFilters && !excludedRejection) || editing || recentlyRejected.has(id));
    if (!article.hidden) {
      groups.get(paper.listed).visible += 1;
      matches += 1;
    } else if (matchesFilters && excludedRejection) {
      hiddenRejected = true;
    }
  }
  for (const { section, count, total, visible } of groups.values()) {
    section.hidden = !visible;
    count.textContent = visible === total ? `${total} 篇` : `${visible} / ${total} 篇`;
  }
  const empty = get("empty");
  empty.hidden = Boolean(matches);
  if (hiddenRejected) {
    empty.textContent = "符合当前筛选条件的论文都标了不要，勾选「显示不要的」可以看到。";
  } else {
    empty.textContent = rows.size ? "没有符合条件的论文。" : "暂无候选论文。";
  }
}

function refreshSummary() {
  const current = [...rows.keys()].map((id) => states.get(id));
  const opened = current.filter((state) => state?.opened).length;
  const chosen = current.filter((state) => state?.decision).length;
  const rejected = current.filter((state) => state?.decision === "reject").length;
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
    if (first.article.hidden) {
      get("filters").reset();
      applyFilters(false);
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

async function start() {
  for (const [value, label] of Object.entries(TRACKS)) get("track").add(new Option(label, value));
  get("show-picks").checked = false;
  const showRejected = get("show-rejected");
  try {
    showRejected.defaultChecked = localStorage.getItem(SHOW_REJECTED_KEY) === "true";
  } catch {
    notify("浏览器无法读取已保存的筛选设置。", true);
  }
  showRejected.checked = showRejected.defaultChecked;
  restore();
  try {
    const response = await fetch("./catalog.json");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const catalog = await response.json();
    for (const paper of catalog.papers) addPaper(paper, catalog.picks[paper.arxiv_id]);
    applyFilters(false);
    refreshSummary();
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
    try {
      localStorage.setItem(SHOW_REJECTED_KEY, String(target.checked));
    } catch {
      notify("浏览器无法保存筛选设置，刷新后可能重置。", true);
    }
  }
  recentlyRejected.clear();
  applyFilters(false);
});
get("filters").addEventListener("submit", (event) => event.preventDefault());
get("papers").addEventListener("focusout", (event) => {
  const article = event.target.closest("article");
  if (article && !article.contains(event.relatedTarget)) applyFilters(false);
});
get("show-picks").addEventListener("change", (event) => {
  for (const { pickNote } of rows.values()) if (pickNote) pickNote.hidden = !event.target.checked;
});
get("submit").addEventListener("click", () => submit(false));
get("resubmit").addEventListener("click", () => submit(true));
get("open-next").addEventListener("click", openNext);
get("copy").addEventListener("click", copyReviews);
start();
