#!/usr/bin/env python3
"""Fetch and check arXiv results for an inclusive UTC date range."""

import argparse
import re
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from schema import ARXIV_ID, ROOT, InputError, atomic_text, iso_date, json_text, load_papers, strict_json

API = "https://export.arxiv.org/api/query"
PAGE_SIZE = 50
REQUEST_INTERVAL = 3
NEIGHBOR_CATEGORIES = ("cs.AI", "cs.LG", "cs.CV", "cs.CL", "cs.MA")
ROBOT_TERMS = ('robot*', 'humanoid*', '"embodied AI"', '"sim-to-real"', '"vision-language-action"')
ATOM = "{http://www.w3.org/2005/Atom}"
SEARCH = "{http://a9.com/-/spec/opensearch/1.1/}"
VERSIONED_ID = rf"({ARXIV_ID})(?:v([1-9][0-9]*))?"


def queries(first, last):
    dates = f"submittedDate:[{first:%Y%m%d}0000 TO {last:%Y%m%d}2359]"
    categories = " OR ".join(f"cat:{category}" for category in NEIGHBOR_CATEGORIES)
    terms = " OR ".join(f"{field}:{term}" for term in ROBOT_TERMS for field in ("ti", "abs"))
    return {
        "cs.RO": f"cat:cs.RO AND {dates}",
        "robotics-other": f"(({categories}) AND ({terms}) AND {dates}) ANDNOT cat:cs.RO",
    }


class ArxivClient:
    def __init__(self):
        self.next_request = 0.0

    def page(self, query, start):
        params = urlencode({
            "search_query": query, "start": start, "max_results": PAGE_SIZE,
            "sortBy": "submittedDate", "sortOrder": "ascending",
        })
        request = Request(f"{API}?{params}", headers={"User-Agent": "paper-scout/1.0"})
        for attempt in range(3):
            time.sleep(max(0, self.next_request - time.monotonic()))
            self.next_request = time.monotonic() + REQUEST_INTERVAL
            try:
                with urlopen(request, timeout=45) as response:
                    return ET.fromstring(response.read())
            except HTTPError as exc:
                exc.close()
                if exc.code not in (429, 500, 502, 503, 504) or attempt == 2:
                    raise InputError(f"arXiv HTTP {exc.code}，偏移 {start}") from exc
            except (URLError, TimeoutError, OSError) as exc:
                if attempt == 2:
                    raise InputError(f"arXiv 请求失败，偏移 {start}：{exc}") from exc
            except ET.ParseError as exc:
                raise InputError(f"arXiv 返回无效 XML，偏移 {start}：{exc}") from exc
            self.next_request = max(self.next_request, time.monotonic() + REQUEST_INTERVAL * (attempt + 1))


def atom_text(entry, key):
    return " ".join(entry.findtext(ATOM + key, "").split())


def parse_entry(entry, first, last, query_name):
    title = atom_text(entry, "title")
    entry_id = atom_text(entry, "id")
    match = re.fullmatch(rf"https?://arxiv\.org/abs/({ARXIV_ID})v([1-9][0-9]*)", entry_id)
    if not match or title == "Error":
        raise InputError(f"arXiv 返回异常条目：{atom_text(entry, 'summary') or entry_id}")
    identifier, version = match.groups()
    published = atom_text(entry, "published")
    day = iso_date(published[:10], "arXiv published")
    if not first <= day <= last:
        raise InputError(f"{identifier} 的提交日期 {day} 超出请求区间")
    categories = [element.get("term") for element in entry.findall(ATOM + "category")]
    in_robotics = "cs.RO" in categories
    if in_robotics != (query_name == "cs.RO") or (
        not in_robotics and not set(NEIGHBOR_CATEGORIES).intersection(categories)
    ):
        raise InputError(f"{identifier} 的 arXiv 类别不符合查询")
    abstract = atom_text(entry, "summary")
    if not title or not abstract:
        raise InputError(f"{identifier} 缺标题或摘要")
    return {
        "arxiv_id": identifier, "version": int(version), "title": title,
        "published": published, "updated": atom_text(entry, "updated"), "abstract": abstract,
        "categories": categories, "abs_url": f"https://arxiv.org/abs/{identifier}v{version}",
    }


def fetch_query(client, name, query, first, last):
    papers = {}
    total = None
    start = 0
    while total is None or start < total:
        try:
            feed = client.page(query, start)
            if feed.tag != ATOM + "feed":
                raise InputError("arXiv 未返回 Atom feed")
            reported_total = int(feed.findtext(SEARCH + "totalResults", ""))
            reported_start = int(feed.findtext(SEARCH + "startIndex", ""))
            if reported_total < 0 or reported_start != start or (total is not None and reported_total != total):
                raise InputError("arXiv 分页偏移或 totalResults 不一致")
            total = reported_total
            entries = feed.findall(ATOM + "entry")
            for entry in entries:
                paper = parse_entry(entry, first, last, name)
                identifier = paper["arxiv_id"]
                if identifier in papers:
                    raise InputError(f"arXiv 多次返回 {identifier}")
                papers[identifier] = paper
            if len(entries) != min(PAGE_SIZE, total - start):
                raise InputError(f"偏移 {start} 返回 {len(entries)} 篇，累计 {len(papers)} 篇，totalResults={total}")
            start += len(entries)
        except (InputError, ValueError) as exc:
            raise InputError(f"{name}: {exc}") from exc
    return papers, {"query": query, "fetched": len(papers), "totalResults": total}


def read_seen(path):
    if path is None:
        return set()
    try:
        text = path.read_text(encoding="utf-8")
        rows = strict_json(text) if path.suffix.lower() == ".json" else text.splitlines()
        if not isinstance(rows, list):
            raise InputError("需要 arXiv 编号数组")
        identifiers = set()
        for index, value in enumerate(rows, 1):
            if isinstance(value, str) and not value.strip() and path.suffix.lower() != ".json":
                continue
            match = re.fullmatch(VERSIONED_ID, value.strip()) if isinstance(value, str) else None
            if not match:
                raise InputError(f"第 {index} 项不是 arXiv 编号")
            identifiers.add(match[1])
        return identifiers
    except (OSError, ValueError) as exc:
        raise InputError(f"{path}: {exc}") from exc


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--from", dest="first", required=True, metavar="YYYY-MM-DD")
    parser.add_argument("--to", dest="last", required=True, metavar="YYYY-MM-DD")
    parser.add_argument("--seen", type=Path, metavar="FILE")
    args = parser.parse_args()
    try:
        first = iso_date(args.first, "--from")
        last = iso_date(args.last, "--to")
        if first > last:
            raise InputError("--from 不得晚于 --to")
        seen = read_seen(args.seen) | load_papers(ROOT / "data/papers").keys()
        client = ArxivClient()
        stats = {}
        papers = {}
        for name, query in queries(first, last).items():
            results, stats[name] = fetch_query(client, name, query, first, last)
            papers.update(results)
            print(f"{name}: 抓到 {len(results)} 篇 / totalResults={stats[name]['totalResults']}", flush=True)
        candidates = [papers[key] for key in sorted(papers.keys() - seen)]
        path = ROOT / "work" / f"arxiv-{first}-to-{last}.json"
        atomic_text(path, json_text({"queries": stats, "papers": candidates}))
        print(f"去重后 {len(candidates)} 篇，写入 {path.relative_to(ROOT)}")
    except (InputError, OSError) as exc:
        print(f"抓取失败：{exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
