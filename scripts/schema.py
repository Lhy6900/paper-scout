"""Shared validation for paper IDs, dates, and JSON inputs."""

import json
import re
from datetime import date
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
ARXIV_ID = r"(?:[0-9]{4}\.[0-9]{4,5}|[a-z][a-z0-9.-]*/[0-9]{7})"
TRACKS = ("new-route", "expert-rua", "student", "humanoid-vla", "real2sim", "other")


class InputError(ValueError):
    pass


def arxiv_id(value):
    if not isinstance(value, str) or not re.fullmatch(ARXIV_ID, value):
        raise InputError("arxiv_id 必须是无版本号的 arXiv 编号")
    return value


def iso_date(value, field):
    if isinstance(value, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        try:
            return date.fromisoformat(value)
        except ValueError:
            pass
    raise InputError(f"{field} 必须是有效的 YYYY-MM-DD 日期")


def fields(value, required, optional=()):
    if not isinstance(value, dict):
        raise InputError("需要 JSON 对象")
    missing = set(required) - value.keys()
    extra = value.keys() - set(required) - set(optional)
    if missing:
        raise InputError(f"缺字段 {', '.join(sorted(missing))}")
    if extra:
        raise InputError(f"未知字段 {', '.join(sorted(extra))}")


def nonempty_text(value, field):
    if not isinstance(value, str) or not value.strip():
        raise InputError(f"{field} 必须是非空文本")
    try:
        value.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise InputError(f"{field} 含无效 Unicode 字符") from exc
    return value


def strict_json(text):
    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise InputError(f"重复 JSON 字段 {key}")
            result[key] = value
        return result

    def reject_constant(value):
        raise InputError(f"无效的 JSON 常量 {value}")

    try:
        return json.loads(text, object_pairs_hook=unique_object, parse_constant=reject_constant)
    except json.JSONDecodeError as exc:
        raise InputError(f"JSON 第 {exc.lineno} 行第 {exc.colno} 列：{exc.msg}") from exc


def read_json(path):
    try:
        return strict_json(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise InputError(f"{path}: {exc}") from exc


def json_text(value):
    return json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + "\n"


def atomic_text(path, contents):
    path.parent.mkdir(parents=True, exist_ok=True)
    stream = NamedTemporaryFile(mode="w", encoding="utf-8", newline="\n", dir=path.parent, delete=False)
    temporary = Path(stream.name)
    try:
        with stream:
            stream.write(contents)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


PAPER_FIELDS = (
    "arxiv_id", "version", "published", "listed", "title", "institutions",
    "abstract_zh", "github_url", "track",
)
DECISIONS = ("reject", "save", "archive", "reproduce")
ARCHIVE_DECISIONS = ("archive", "reproduce")
ORGANIZATION_MODES = ("open-research", "goal-directed")
REASON_LIMIT = 240
SCORE_WEIGHTS = {"new_route": 7, "fit": 6, "evidence": 4, "solid": 3}


def validate_score(score):
    fields(score, ("rubric", "total", *SCORE_WEIGHTS))
    rubric = score["rubric"]
    if not isinstance(rubric, str) or not re.fullmatch(r"v[1-9][0-9]*", rubric):
        raise InputError("rubric 必须是 v1、v2 等版本号")
    for field in (*SCORE_WEIGHTS, "total"):
        value = score[field]
        maximum = 100 if field == "total" else 5
        if type(value) is not int or not 0 <= value <= maximum:
            raise InputError(f"{field} 必须是 0–{maximum} 的整数")
    expected = sum(score[field] * weight for field, weight in SCORE_WEIGHTS.items())
    if score["total"] != expected:
        raise InputError(f"total 与四项分数不符，应为 {expected}")


def https_url(value, field):
    if value is None:
        return
    nonempty_text(value, field)
    try:
        url = urlsplit(value)
        if (
            re.search(r"[\s\\\x00-\x1f\x7f]", value)
            or url.scheme != "https" or not url.hostname or url.username is not None
        ):
            raise ValueError
        _ = url.port
    except ValueError as exc:
        raise InputError(f"{field} 必须是有效的 HTTPS 链接或 null") from exc
    if field == "github_url" and (
        url.hostname != "github.com" or len(url.path.strip("/").split("/")) < 2
    ):
        raise InputError("github_url 必须指向 GitHub 仓库")


def validate_paper(paper, day):
    fields(paper, PAPER_FIELDS, ("project_url", "score"))
    if "score" in paper:
        validate_score(paper["score"])
    arxiv_id(paper["arxiv_id"])
    if type(paper["version"]) is not int or paper["version"] < 1:
        raise InputError("version 必须是正整数")
    published = iso_date(paper["published"], "published")
    if iso_date(paper["listed"], "listed") != day:
        raise InputError("listed 必须与文件名日期一致")
    if published > day:
        raise InputError("published 不得晚于 listed")
    for field in ("title", "abstract_zh"):
        nonempty_text(paper[field], field)
    if not isinstance(paper["institutions"], list):
        raise InputError("institutions 必须是数组")
    for institution in paper["institutions"]:
        nonempty_text(institution, "institutions 的元素")
    for field in ("github_url", "project_url"):
        https_url(paper.get(field), field)
    if paper["track"] not in TRACKS:
        raise InputError(f"track 必须是 {', '.join(TRACKS)} 之一")


def dated_files(directory):
    for path in sorted(directory.glob("*.json")):
        try:
            day = iso_date(path.stem, "文件名")
        except InputError as exc:
            raise InputError(f"{path}: {exc}") from exc
        rows = read_json(path)
        if not isinstance(rows, list):
            raise InputError(f"{path}: 需要 JSON 数组")
        yield path, day, rows


def row_location(path, index, row):
    identifier = row.get("arxiv_id") if isinstance(row, dict) else None
    suffix = f" ({identifier})" if isinstance(identifier, str) else ""
    return f"{path} 第 {index} 篇{suffix}"


def load_papers(directory):
    papers = {}
    locations = {}
    for path, day, rows in dated_files(directory):
        for index, paper in enumerate(rows, 1):
            location = row_location(path, index, paper)
            try:
                validate_paper(paper, day)
                identifier = paper["arxiv_id"]
                if identifier in papers:
                    raise InputError(f"重复 arXiv 编号，首次出现于 {locations[identifier]}")
            except InputError as exc:
                raise InputError(f"{location}: {exc}") from exc
            papers[identifier] = paper
            locations[identifier] = location
    return papers


def validate_review(review):
    fields(review, ("arxiv_id", "decision"), ("organization", "reason"))
    arxiv_id(review["arxiv_id"])
    decision = review["decision"]
    if decision not in DECISIONS:
        raise InputError("decision 无效")
    if decision in ARCHIVE_DECISIONS:
        if review.get("organization") not in ORGANIZATION_MODES:
            raise InputError("归档需要有效的 organization")
    elif "organization" in review:
        raise InputError("只有归档可填写 organization")
    if "reason" in review:
        reason = nonempty_text(review["reason"], "reason")
        if len(reason.encode("utf-16-le")) // 2 > REASON_LIMIT or reason.splitlines() != [reason]:
            raise InputError(f"reason 必须为一行，长度不超过 {REASON_LIMIT}")
