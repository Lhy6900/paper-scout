#!/usr/bin/env python3
"""Read and merge review issues, optionally from an offline GitHub REST fixture."""

import argparse
from datetime import datetime
import re
from pathlib import Path
import subprocess
import sys

from schema import InputError, fields, json_text, read_json, strict_json, validate_review

REPO = "Lhy6900/paper-scout-reviews"
AUTHOR = "Lhy6900"
JSON_BLOCK = re.compile(r"^```json[ \t]*\r?\n(.*?)^```[ \t]*\r?$", re.MULTILINE | re.DOTALL)


def load_issues(fixture):
    if fixture is not None:
        issues = read_json(fixture)
        if not isinstance(issues, list):
            raise InputError(f"{fixture}: 需要 GitHub REST issue 数组")
        return issues
    endpoint = f"repos/{REPO}/issues?state=all&creator={AUTHOR}&per_page=100"
    try:
        result = subprocess.run(
            ["gh", "api", "--paginate", "--slurp", endpoint],
            check=True, capture_output=True, text=True, encoding="utf-8",
        )
    except subprocess.CalledProcessError as exc:
        raise InputError(f"gh 读取审核 issue 失败：{exc.stderr.strip()}") from exc
    except FileNotFoundError as exc:
        raise InputError("找不到 gh 命令") from exc
    pages = strict_json(result.stdout)
    if not isinstance(pages, list) or any(not isinstance(page, list) for page in pages):
        raise InputError("gh 返回的 issue 分页格式无效")
    return [issue for page in pages for issue in page]


def issue_payload(body):
    """Validate the issue payload and retain optional notes on every decision."""
    if not isinstance(body, str):
        raise InputError("正文必须是文本")
    blocks = JSON_BLOCK.findall(body)
    if len(blocks) != 1:
        raise InputError("正文必须含一个完整的 ```json 代码块")
    payload = strict_json(blocks[0])
    fields(payload, ("schema_version", "reviews"))
    if type(payload["schema_version"]) is not int or payload["schema_version"] != 1:
        raise InputError("schema_version 必须为 1")
    reviews = payload["reviews"]
    if not isinstance(reviews, list) or not reviews:
        raise InputError("reviews 必须为非空数组")
    identifiers = set()
    for index, review in enumerate(reviews, 1):
        try:
            validate_review(review)
            identifier = review["arxiv_id"]
            if identifier in identifiers:
                raise InputError(f"重复 arXiv 编号 {identifier}")
            identifiers.add(identifier)
        except InputError as exc:
            raise InputError(f"reviews 第 {index} 项：{exc}") from exc
    return reviews


def latest_reviews(issues):
    """Return the latest validated reviews with their issue timestamps."""
    latest = {}
    for issue in issues:
        if not isinstance(issue, dict):
            raise InputError("issue 必须是 JSON 对象")
        author = issue.get("user")
        if not isinstance(author, dict) or author.get("login") != AUTHOR or "pull_request" in issue:
            continue
        number = issue.get("number")
        try:
            if type(number) is not int or number < 1:
                raise InputError("number 必须是正整数")
            stamp = issue.get("created_at")
            if not isinstance(stamp, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z", stamp):
                raise InputError("created_at 必须为 UTC 时间戳")
            rank = (datetime.fromisoformat(stamp[:-1] + "+00:00"), number)
            for review in issue_payload(issue.get("body")):
                identifier = review["arxiv_id"]
                if identifier not in latest or rank > latest[identifier][0]:
                    latest[identifier] = (rank, review)
        except (InputError, ValueError) as exc:
            raise InputError(f"issue #{number}: {exc}") from exc
    ordered = (latest[key] for key in sorted(latest))
    return [(stamp, review) for (stamp, _), review in ordered]


def merge_issues(issues):
    return {"schema_version": 1, "reviews": [review for _, review in latest_reviews(issues)]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", type=Path, metavar="FILE", help="本地 GitHub REST issue 数组")
    args = parser.parse_args()
    try:
        sys.stdout.write(json_text(merge_issues(load_issues(args.fixture))))
    except (InputError, OSError, UnicodeError) as exc:
        print(f"读取审核失败：{exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
