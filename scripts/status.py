#!/usr/bin/env python3
"""Generate a private review handoff and knowledge-base progress report."""

import argparse
from datetime import datetime, timedelta, timezone
from html import escape
from pathlib import Path
import re
import sys

from read_reviews import latest_reviews, load_issues
from schema import ARXIV_ID, ORGANIZATION_MODES, ROOT, InputError, arxiv_id, atomic_text, iso_date, load_papers

BEIJING = timezone(timedelta(hours=8))
DECISIONS = {"reproduce": "归档并考虑复现", "archive": "归档", "save": "先存着"}
ORGANIZATIONS = {"open-research": "开放式调研", "goal-directed": "目标导向"}
REFERENCE = re.compile(
    rf"(?:\barxiv\.org/(?:abs|pdf)/|\barxiv:[ \t]*)({ARXIV_ID})(?:v[0-9]+)?(?![a-z0-9_/]|\.[0-9])",
    re.IGNORECASE,
)


def load_handoffs(directory):
    path = directory / "handoffs.tsv"
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return {}
    handoffs = {}
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            columns = line.split("\t")
            if len(columns) != 3:
                raise InputError("每行须为 arXiv 编号、整理方式、交接日期三列")
            identifier, organization, handed_off = columns
            arxiv_id(identifier)
            if organization not in ORGANIZATION_MODES:
                raise InputError("整理方式须为 open-research 或 goal-directed")
            date = iso_date(handed_off, "交接日期")
            key = (identifier, organization)
            handoffs[key] = max(date, handoffs.get(key, date))
        except InputError as exc:
            raise InputError(f"{path} 第 {number} 行：{exc}") from exc
    return handoffs


def index_sources(directory):
    sources = {}
    for path in sorted(directory.glob("*.md")):
        if not path.is_file():
            continue
        identifiers = {match.lower() for match in REFERENCE.findall(path.read_text(encoding="utf-8"))}
        for identifier in identifiers:
            sources.setdefault(identifier, []).append(path.name)
    return sources


def markdown_text(text):
    text = escape(" ".join(text.split()), quote=False).replace("|", "&#124;")
    return re.sub(r"([\\`*_\[\]~])", r"\\\1", text)


def paper_link(identifier, papers):
    title = papers.get(identifier, {}).get("title", identifier)
    return f"[{markdown_text(title)}](https://arxiv.org/abs/{identifier})"


def render_status(reviews, papers, handoffs, sources):
    groups = {decision: [] for decision in DECISIONS}
    followups = []
    for timestamp, review in reviews:
        decision = review["decision"]
        if decision not in groups:
            continue
        identifier = review["arxiv_id"]
        link = paper_link(identifier, papers)
        organization = review.get("organization")
        date = timestamp.astimezone(BEIJING).date().isoformat()
        cells = [link, identifier, ORGANIZATIONS.get(organization, "—"), markdown_text(review.get("reason", "")) or "—", date]
        if decision != "save":
            handed_off = handoffs.get((identifier, organization))
            files = sources.get(identifier, [])
            cells.extend([str(handed_off) if handed_off else "未交", "、".join(map(markdown_text, files)) or "没找到"])
            if handed_off and not files:
                followups.append(f"- {link}（{identifier}，{handed_off} 交接）")
        groups[decision].append("| " + " | ".join(cells) + " |")

    generated = datetime.now(BEIJING).strftime("%Y-%m-%d %H:%M")
    counts = " · ".join(f"{label} {len(groups[decision])} 篇" for decision, label in DECISIONS.items())
    lines = ["# 交接和入库进度", "", f"生成于 {generated}（北京时间）", "", counts,
             "", "## 已交但知识库里没找到", "", *(followups or ["暂无。"])]
    for decision, label in DECISIONS.items():
        rows = groups[decision]
        lines.extend(["", f"## {label}（{len(rows)} 篇）", ""])
        if not rows:
            lines.append("暂无。")
            continue
        columns = ["论文", "arXiv 编号", "整理方式", "备注", "审核日期"]
        if decision != "save":
            columns.extend(["交接给文献 bot", "知识库"])
        lines.extend(["| " + " | ".join(columns) + " |", "| " + " | ".join(["---"] * len(columns)) + " |", *rows])
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private-repo", required=True, type=Path, metavar="DIR", help="含 handoffs.tsv 的私有审核仓库检出目录")
    parser.add_argument("--kb-sources", required=True, type=Path, metavar="DIR", help="知识库来源 Markdown 目录")
    parser.add_argument("--fixture", type=Path, metavar="FILE", help="本地 GitHub REST issue 数组")
    parser.add_argument("--out", type=Path, metavar="FILE", help="输出 Markdown 文件（默认 stdout）")
    args = parser.parse_args()
    try:
        for directory in (args.private_repo, args.kb_sources):
            if not directory.is_dir():
                raise InputError(f"目录不存在或不可读：{directory}")
        handoffs = load_handoffs(args.private_repo)
        sources = index_sources(args.kb_sources)
        papers = load_papers(ROOT / "data/papers")
        reviews = latest_reviews(load_issues(args.fixture))
        markdown = render_status(reviews, papers, handoffs, sources)
        if args.out is None:
            sys.stdout.write(markdown)
        else:
            atomic_text(args.out, markdown)
    except (InputError, OSError, UnicodeError) as exc:
        print(f"生成进度失败：{exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
