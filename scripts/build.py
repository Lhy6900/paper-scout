#!/usr/bin/env python3
"""Validate public paper and pick data and build the static review page."""

import sys

from schema import (
    ROOT, InputError, arxiv_id, atomic_text, dated_files, fields, json_text,
    load_papers, nonempty_text, row_location,
)


def load_picks(directory, papers):
    picks = {}
    for path, day, rows in dated_files(directory):
        if len(rows) > 5:
            raise InputError(f"{row_location(path, 6, rows[5])}: 每天最多挑 5 篇")
        for index, pick in enumerate(rows, 1):
            location = row_location(path, index, pick)
            try:
                fields(pick, ("arxiv_id", "reason"))
                identifier = arxiv_id(pick["arxiv_id"])
                if identifier not in papers:
                    raise InputError("arXiv 编号未收录于 data/papers/")
                if identifier in picks:
                    raise InputError("重复挑选同一 arXiv 编号")
                if str(day) != papers[identifier]["listed"]:
                    raise InputError("挑选文件的日期必须与论文的 listed 一致")
                reason = nonempty_text(pick["reason"], "reason")
                if reason.splitlines() != [reason]:
                    raise InputError("reason 必须是一行")
            except InputError as exc:
                raise InputError(f"{location}: {exc}") from exc
            picks[identifier] = reason
    return picks


def main():
    try:
        papers = load_papers(ROOT / "data/papers")
        picks = load_picks(ROOT / "data/picks", papers)
        ordered = sorted(papers.values(), key=lambda paper: paper["track"] != "new-route")
        ordered.sort(key=lambda paper: paper["listed"], reverse=True)
        assets = {
            name: (ROOT / "site" / name).read_text(encoding="utf-8")
            for name in ("index.html", "review.js", "styles.css")
        }
        assets["catalog.json"] = json_text({"papers": ordered, "picks": picks})
        assets[".nojekyll"] = ""
        for name, contents in assets.items():
            atomic_text(ROOT / "docs" / name, contents)
        print(f"已生成 docs/：{len(papers)} 篇论文，{len(picks)} 条文献 bot 挑选")
    except (InputError, OSError, UnicodeError) as exc:
        print(f"生成失败：{exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
