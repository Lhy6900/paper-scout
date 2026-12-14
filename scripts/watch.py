#!/usr/bin/env python3
"""从审核结果补充观察名单，检查代码、权重和 GitHub 仓库的变化。"""

import argparse
import csv
from datetime import datetime, timezone
from html import unescape
from html.parser import HTMLParser
from http.client import HTTPException
from io import StringIO
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from fetch import REQUEST_INTERVAL
from read_reviews import load_issues, merge_issues
from schema import ARXIV_ID, InputError, arxiv_id, atomic_text, iso_date, load_papers, nonempty_text, strict_json

COLUMNS = (
    "arxiv_id", "title", "added", "repo_url", "waiting_for", "last_pushed_at",
    "last_release", "weights_seen", "last_checked", "status",
)
DEFAULT_PROXY = "http://127.0.0.1:7897"
WATCH_DECISIONS = {"save", "archive", "reproduce"}
WAITING_LABELS = {"code": "代码", "weights": "权重", "code+weights": "代码和权重"}
WAITING = {"", *WAITING_LABELS}
CITED_ARXIV_ID = re.compile(rf"(?<![\w.])({ARXIV_ID})(?:v[1-9][0-9]*)?(?![\w]|\.[0-9])", re.I)
COLLECTION_NAME = re.compile(r"awesome|papers|paperlists?|arxivdaily|dailyarxiv")
URL = re.compile(r"https?://[^\s<>\"'`)\]]+", re.IGNORECASE)
NON_REPOS = {"apps", "collections", "features", "orgs", "search", "sponsors", "topics", "users"}
CODE_SUFFIXES = {
    ".c", ".cc", ".cpp", ".cs", ".cu", ".cuh", ".go", ".h", ".hpp", ".ipynb", ".jl",
    ".java", ".lua", ".m", ".py", ".r", ".rs", ".sh", ".urdf",
}
SITE_DIRECTORIES = {".github", "docs", "site", "website"}
WEIGHT_FILE = re.compile(r"\.(?:ckpt|safetensors|pth|pt|onnx|gguf|tflite|h5|keras|npz)$", re.I)
WEIGHT_WORD = re.compile(r"\b(?:checkpoints?|weights?|pre[- ]?trained(?: models?)?)\b", re.I)
WEIGHT_ARCHIVE = re.compile(r"\b(?:checkpoints?|weights?)\.(?:zip|tar|tar\.gz|tgz)$", re.I)
NOT_RELEASED = re.compile(
    r"\b(?:coming soon|not (?:yet )?(?:available|released)|to be released|will (?:be )?release[ds]?|todo)\b", re.I,
)
BASE_MODEL = re.compile(r"\b(?:base model|backbone|baseline)\b", re.I)
CHECKPOINT_COMMAND = re.compile(r"\b(?:bash|sh|python3?)\s+\S*download[_-](?:weights|checkpoints?)\.(?:sh|py)\b", re.I)
HF_RESERVED = {"api", "blog", "collections", "datasets", "docs", "join", "models", "organizations", "papers", "settings", "spaces"}
TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")


def web_url(value):
    try:
        parsed = urlsplit(value)
        if (parsed.scheme in {"https", "http"} and parsed.hostname and parsed.username is None
                and not re.search(r"[\s\\\x00-\x1f\x7f]", value)):
            return parsed
    except ValueError:
        pass
    return None


def repo_url(value):
    parsed = web_url(value or "")
    if not parsed or parsed.hostname not in {"github.com", "www.github.com"}:
        return ""
    parts = parsed.path.strip("/").split("/")
    if len(parts) < 2 or parts[0].lower() in NON_REPOS:
        return ""
    owner, name = parts[0], parts[1].removesuffix(".git")
    if re.fullmatch(r"[\w.-]+/[\w.-]+", f"{owner}/{name}", re.ASCII) and name not in {".", ".."}:
        return f"https://github.com/{owner}/{name}"
    return ""


def arxiv_url(identifier):
    return f"https://arxiv.org/abs/{identifier}"


class PageLinks(HTMLParser):
    def __init__(self, document, base, abstract_only):
        super().__init__()
        self.base = base
        self.abstract_only = abstract_only
        self.depth = 0
        self.found_abstract = False
        self.hidden = None
        self.links = []
        self.feed(document)
        self.close()
        if abstract_only and not self.found_abstract:
            raise InputError(f"{base} 未返回 arXiv 摘要页")

    def add(self, value):
        try:
            link = urljoin(self.base, value)
        except ValueError:
            return
        if web_url(link):
            self.links.append(link)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "div" and (self.depth or attrs.get("id") == "abs"):
            self.depth += 1
            self.found_abstract = True
        if tag in {"script", "style"}:
            self.hidden = tag
        if tag == "a" and attrs.get("href") and (self.depth or not self.abstract_only):
            self.add(attrs["href"])

    def handle_endtag(self, tag):
        if tag == "div" and self.depth:
            self.depth -= 1
        if tag == self.hidden:
            self.hidden = None

    def handle_data(self, data):
        if not self.hidden and (self.depth or not self.abstract_only):
            for link in URL.findall(data):
                self.add(link.rstrip(".,;:"))


class ArxivRedirects(HTTPRedirectHandler):
    def __init__(self, pace):
        self.pace = pace

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        request = super().redirect_request(req, fp, code, msg, headers, newurl)
        if request:
            self.pace(request.full_url)
        return request


def stamp(value):
    if isinstance(value, str) and TIMESTAMP.fullmatch(value):
        try:
            datetime.fromisoformat(value[:-1] + "+00:00")
            return value
        except ValueError:
            pass
    raise InputError("需要有效的 UTC 时间戳（YYYY-MM-DDTHH:MM:SSZ）")


class Client:
    def __init__(self, proxy=None):
        self.next_arxiv = 0.0
        proxies = {"http": proxy, "https": proxy} if proxy else {}
        self.opener = build_opener(ProxyHandler(proxies), ArxivRedirects(self.pace))

    def pace(self, url):
        host = urlsplit(url).hostname or ""
        if host == "arxiv.org" or host.endswith(".arxiv.org"):
            time.sleep(max(0, self.next_arxiv - time.monotonic()))
            self.next_arxiv = time.monotonic() + REQUEST_INTERVAL

    def page(self, url, abstract_only=False):
        request = Request(url, headers={"User-Agent": "paper-scout/1.0"})
        self.pace(url)
        try:
            with self.opener.open(request, timeout=25) as response:
                html = response.read().decode(response.headers.get_content_charset() or "utf-8", errors="replace")
                return PageLinks(html, response.geturl(), abstract_only).links
        except HTTPError as exc:
            exc.close()
            raise InputError(f"{url} HTTP {exc.code}（{exc.reason}）") from exc
        except (URLError, OSError, HTTPException, LookupError) as exc:
            raise InputError(f"{url} 网络请求失败：{exc}") from exc

    def api(self, endpoint, *, raw=False, paginate=False, absent=(), query=()):
        command = ["gh", "api", "--method", "GET", endpoint]
        if raw:
            command += ["--header", "Accept: application/vnd.github.raw+json"]
        if paginate:
            command += ["--paginate", "--slurp"]
        for parameter in query:
            command += ["--raw-field", parameter]
        try:
            result = subprocess.run(command, capture_output=True, text=True, encoding="utf-8", timeout=90)
        except (OSError, UnicodeError, subprocess.TimeoutExpired) as exc:
            raise InputError(f"gh api {endpoint} 请求失败：{exc}") from exc
        if result.returncode:
            message = result.stderr.strip() or f"退出码 {result.returncode}"
            match = re.search(r"\(HTTP (\d{3})\)", message)
            if match and int(match[1]) in absent:
                return None
            raise InputError(f"gh api {endpoint}：{message}")
        if raw:
            return result.stdout
        try:
            return strict_json(result.stdout)
        except InputError as exc:
            raise InputError(f"gh api {endpoint}：{exc}") from exc

    def readme(self, base):
        return self.api(f"{base}/readme", raw=True, absent=(404,)) or ""

    def has_code(self, base):
        tree = self.api(f"{base}/git/trees/HEAD?recursive=1", absent=(409,))
        if tree is None:  # GitHub returns 409 for an empty repository.
            return False
        if not isinstance(tree, dict) or not isinstance(tree.get("tree"), list):
            raise InputError(f"gh api {base} 返回无效的 Git 文件树")
        for entry in tree["tree"]:
            path = PurePosixPath(entry["path"])
            if (entry["type"] == "blob" and path.suffix.lower() in CODE_SUFFIXES
                    and SITE_DIRECTORIES.isdisjoint(path.parts)):
                return True
        if tree.get("truncated"):
            raise InputError(f"gh api {base} 的 Git 文件树被截断，无法确认代码")
        return False

    def search(self, query):
        result = self.api("search/repositories", query=(f"q={query}", "per_page=15"))
        if not isinstance(result, dict) or not isinstance(result.get("items"), list):
            raise InputError(f"GitHub 仓库搜索返回无效结果：{query}")
        if result.get("incomplete_results"):
            raise InputError(f"GitHub 仓库搜索未完成：{query}")
        items = result["items"]
        if any(not isinstance(item, dict) or not isinstance(item.get("html_url"), str) for item in items):
            raise InputError(f"GitHub 仓库搜索结果缺少仓库链接：{query}")
        return items

    def snapshot(self, url, need_weights):
        base = repo_endpoint(url)
        info = self.api(base)
        if not isinstance(info, dict) or "pushed_at" not in info:
            raise InputError(f"gh api {base} 缺少 pushed_at")
        pushed = "" if info["pushed_at"] is None else stamp(info["pushed_at"])
        url = repo_url(info.get("html_url")) or url
        base = repo_endpoint(url)
        tags = self.api(f"{base}/tags?per_page=1")
        if not isinstance(tags, list) or (tags and not isinstance(tags[0].get("name"), str)):
            raise InputError(f"gh api {base}/tags 返回无效的 tag")
        tag = tags[0]["name"] if tags else ""
        releases = self.api(f"{base}/releases?per_page=100", paginate=True)
        if not isinstance(releases, list) or any(not isinstance(page, list) for page in releases):
            raise InputError(f"gh api {base}/releases 返回无效的分页")
        published = [release for page in releases for release in page if release.get("published_at") and not release.get("draft")]
        published.sort(key=lambda release: (stamp(release["published_at"]), int(release["id"])), reverse=True)
        latest = published[0] if published else None
        weights = ""
        if need_weights:
            weights = weights_link(self.readme(base), f"{url}#readme")
            for release in published:
                if weights:
                    break
                tag_name = quote(release["tag_name"], safe="")
                weights = release_weights(release, f"{url}/releases/tag/{tag_name}")
        return url, pushed, latest, tag, weights


def repo_endpoint(url):
    return f"repos/{urlsplit(url).path.strip('/')}"


def heading(text):
    return " ".join(re.findall(r"[^\W_]+", text.casefold()))


def mentions_paper(text, paper):
    identifier = re.escape(paper["arxiv_id"])
    title = heading(paper["title"])
    return bool(re.search(rf"(?<![\w.]){identifier}(?!\d)", text)) or (
        bool(title) and f" {title} " in f" {heading(text)} "
    )


def method_name(title):
    prefix, colon, _ = title.partition(":")
    prefix = prefix.strip()
    # A compact name such as OpenVLA or Robo-2 is stronger evidence than a prose subtitle.
    if colon and re.fullmatch(r"[^\W\d_][\w.-]{2,29}", prefix) and (
        any(char.isdigit() or char.isupper() for char in prefix[1:])
    ):
        return prefix
    return ""


def search_matches_paper(readme, description, name, paper):
    other_ids = {identifier.lower() for identifier in CITED_ARXIV_ID.findall(readme)}
    other_ids.discard(paper["arxiv_id"].lower())
    if len(other_ids) > 3:
        return False
    opening = "\n".join([line for line in readme.splitlines() if line.strip()][:10])
    title = re.search(r"^ {0,3}#[ \t]+(.+)$", readme, re.M)
    signatures = [heading(label) for label in (paper["title"], method_name(paper["title"])) if label]
    for source in (title[1] if title else "", opening, description, name):
        text = f" {heading(source)} "
        if any(signature and f" {signature} " in text for signature in signatures):
            return True
    return False


def discover(client, paper, errors, known=""):
    curated = repo_url(paper.get("github_url"))
    if curated and curated.lower() != known.lower():
        return curated, True
    identifier = paper["arxiv_id"]
    tested = {known.lower()}
    placeholder = known

    def candidates(links, *, from_arxiv=False, from_search=False):
        nonlocal placeholder
        for link in links:
            url = repo_url(link["html_url"] if from_search else link)
            if not url or url.lower() in tested:
                continue
            tested.add(url.lower())
            base = repo_endpoint(url)
            try:
                if from_search:
                    name = url.rsplit("/", 1)[1]
                    if link.get("fork") or COLLECTION_NAME.search(re.sub(r"[._-]", "", name.casefold())):
                        continue
                    description = link.get("description") or ""
                    if not search_matches_paper(client.readme(base), description, name, paper):
                        continue
                if client.has_code(base):
                    return url
                if not placeholder and (from_arxiv or from_search or mentions_paper(client.readme(base), paper)):
                    placeholder = url
            except InputError as exc:
                errors.append(str(exc))
        return ""

    try:
        links = client.page(arxiv_url(identifier), abstract_only=True)
    except InputError as exc:
        errors.append(str(exc))
        links = []
    found = candidates(links, from_arxiv=True)
    if found:
        return found, True
    project = paper.get("project_url")
    projects = [project] if project else []
    for link in links:
        parsed = urlsplit(link)
        if not repo_url(link) and parsed.hostname not in {"arxiv.org", "export.arxiv.org", "doi.org"}:
            projects.append(link)
    for link in dict.fromkeys(projects):
        try:
            found = candidates([link] if repo_url(link) else client.page(link))
        except InputError as exc:
            errors.append(str(exc))
            continue
        if found:
            return found, True
    for term in (identifier, " ".join(paper["title"].replace('"', "").split())):
        try:
            found = candidates(client.search(f'"{term}" in:name,description,readme'), from_search=True)
        except InputError as exc:
            errors.append(str(exc))
            continue
        if found:
            return found, True
    return placeholder, False


def weights_link(text, source):
    for line in unescape(text or "").splitlines():
        if NOT_RELEASED.search(line) or BASE_MODEL.search(line):
            continue
        for link in URL.findall(line):
            link = link.rstrip(".,;:")
            parsed = web_url(link)
            if not parsed:
                continue
            parts = parsed.path.strip("/").split("/")
            if parsed.hostname in {"huggingface.co", "hf.co"}:
                if len(parts) >= 2 and parts[0].lower() not in HF_RESERVED:
                    return link
                continue
            if WEIGHT_FILE.search(parsed.path) or WEIGHT_ARCHIVE.search(parsed.path):
                return link
            if (WEIGHT_WORD.search(line) and parsed.hostname in {
                "drive.google.com", "www.dropbox.com", "dropbox.com", "zenodo.org", "www.modelscope.cn", "modelscope.cn",
            }):
                return link
        download = re.search(r"\b(?:hf|huggingface-cli) download ([\w.-]+/[\w.-]+)(?![\w./-])", line)
        if download and "--repo-type" not in line:
            return f"https://huggingface.co/{download[1]}"
        if CHECKPOINT_COMMAND.search(line):
            return source
    return ""


def release_weights(release, source):
    for asset in release.get("assets", []):
        link = asset.get("browser_download_url", "")
        name = asset.get("name", "")
        if (WEIGHT_FILE.search(name) or WEIGHT_ARCHIVE.search(name)) and web_url(link):
            return link
    return weights_link(release.get("body"), source)


def read_watchlist(path):
    with path.open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.DictReader(stream, delimiter="\t", strict=True)
        if reader.fieldnames is None:
            return {}
        if tuple(reader.fieldnames) != COLUMNS:
            raise InputError("观察名单表头不符合格式")
        rows = {}
        for row in reader:
            try:
                if None in row or None in row.values():
                    raise InputError("列数不符合表头")
                identifier = arxiv_id(row["arxiv_id"])
                nonempty_text(row["title"], "title")
                iso_date(row["added"], "added")
                if row["repo_url"] and not repo_url(row["repo_url"]):
                    raise InputError("repo_url 必须是 GitHub 仓库链接")
                if row["waiting_for"] not in WAITING or row["status"] not in {"watching", "stopped"}:
                    raise InputError("waiting_for 或 status 无效")
                if row["last_pushed_at"]:
                    stamp(row["last_pushed_at"])
                if identifier in rows:
                    raise InputError(f"重复的 arXiv 编号 {identifier}")
            except InputError as exc:
                raise InputError(f"{path} 第 {reader.line_num} 行：{exc}") from exc
            rows[identifier] = row
        return rows


def watchlist_text(rows):
    stream = StringIO(newline="")
    writer = csv.DictWriter(stream, COLUMNS, delimiter="\t", lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows.values())
    return stream.getvalue()


def new_row(paper, checked):
    row = dict.fromkeys(COLUMNS, "")
    row.update(arxiv_id=paper["arxiv_id"], title=" ".join(paper["title"].split()), added=checked[:10],
               waiting_for="code+weights", status="watching")
    return row


def check_paper(client, row, paper, checked, new, errors):
    row["last_checked"] = checked
    existing = repo_url(row["repo_url"])
    had_code = bool(existing) and "code" not in row["waiting_for"]
    url, has_code = existing, had_code
    try:
        if existing and not had_code:
            has_code = client.has_code(repo_endpoint(existing))
        if not has_code:
            url, has_code = discover(client, paper, errors, known=existing)
        if not url:
            return []
        same_repo = url.lower() == existing.lower()
        url, pushed, latest, tag, weights = client.snapshot(url, not row["weights_seen"])
    except InputError as exc:
        errors.append(str(exc))
        return []
    release = f'{latest["published_at"]}/{latest["id"]}' if latest else ""
    old_release, separator, old_tag = row["last_release"].partition("|")
    baseline = same_repo and bool(separator or old_release or row["last_pushed_at"])
    changes = []
    if not new:
        if has_code and not had_code:
            changes.append(("代码发布", url))
        if baseline and pushed > row["last_pushed_at"]:
            changes.append(("仓库有更新", f"{url}/commits"))
        new_release = False
        if baseline and latest:
            if separator:
                new_release = release != old_release and latest["published_at"] >= old_release.split("/")[0]
            else:
                new_release = old_release not in {release, latest["tag_name"]}
        if new_release:
            changes.append(("新 release", f'{url}/releases/tag/{quote(latest["tag_name"], safe="")}'))
        if same_repo and separator and tag and tag != old_tag:
            if not new_release or tag != latest["tag_name"]:
                changes.append(("最新 tag 变化", f"{url}/tree/{quote(tag, safe='')}"))
        if weights:
            changes.append(("权重发布", weights))
    row.update(repo_url=url, last_pushed_at=pushed, last_release=f"{release}|{tag}",
               weights_seen=row["weights_seen"] or weights)
    missing = []
    if not has_code:
        missing.append("code")
    if not row["weights_seen"]:
        missing.append("weights")
    row["waiting_for"] = "+".join(missing)
    return changes


def check_watchlist(client, rows, papers, reviews, checked):
    added = set()
    failures = {}
    for review in reviews:
        identifier = review["arxiv_id"]
        if review["decision"] not in WATCH_DECISIONS or identifier in rows:
            continue
        if identifier not in papers:
            failures[identifier] = ["论文目录缺少这篇审核中的论文"]
            continue
        rows[identifier] = new_row(papers[identifier], checked)
        added.add(identifier)
    changes = {}
    count = len(failures)
    for identifier, row in list(rows.items()):
        if row["status"] != "watching":
            continue
        count += 1
        errors = []
        events = check_paper(client, row, papers.get(identifier, row), checked, identifier in added, errors)
        if events:
            changes[identifier] = events
        if errors:
            failures[identifier] = errors
        if identifier in added and not row["waiting_for"]:
            del rows[identifier]
    return changes, [identifier for identifier in rows if identifier in added], failures, count


def markdown(text):
    return re.sub(r"([\\\[\]`*_<>])", r"\\\1", " ".join(text.split()))


def report_text(rows, changes, added, failures, checked, review_error=None):
    lines = []
    if added:
        lines += ["## 新增观察", ""]
        for identifier in added:
            row = rows[identifier]
            title = markdown(row["title"])
            waiting = WAITING_LABELS[row["waiting_for"]]
            lines.append(f"- [{title}]({arxiv_url(identifier)})，等待{waiting}。")
        if changes:
            lines += ["", "## 发布和更新", ""]
    for identifier, events in changes.items():
        lines.append(f'- [{markdown(rows[identifier]["title"])}]({arxiv_url(identifier)})')
        for label, link in events:
            lines.append(f"  - [{label}](<{link}>)")
    if not lines and not (failures or review_error):
        lines.append("观察名单没有变化")
    if failures or review_error:
        if lines:
            lines.append("")
        lines += ["## 检查失败", ""]
        if review_error:
            lines.append(f"- 读取审核失败，未补充新论文：{markdown(review_error)}")
        for identifier, errors in failures.items():
            title = rows.get(identifier, {}).get("title", identifier)
            lines.append(f"- [{markdown(title)}]({arxiv_url(identifier)})")
            lines.extend(f"  - {markdown(error)}" for error in dict.fromkeys(errors))
    lines += ["", f"检查了 {checked} 篇，{len(failures)} 篇失败。"]
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--watchlist", type=Path, metavar="TSV")
    parser.add_argument("--reviews-from-github", action="store_true", help="只读 GitHub 审核 issue")
    parser.add_argument("--papers-dir", type=Path, default=Path("data/papers"))
    parser.add_argument("--out", type=Path, metavar="TSV", help="默认原子更新输入的 TSV")
    parser.add_argument("--report", type=Path, metavar="MD", help="默认将报告写到标准输出")
    parser.add_argument("--self-test", action="store_true", help="运行离线自测")
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    if args.watchlist is None or not args.reviews_from_github:
        parser.error("需要 --watchlist 和 --reviews-from-github")
    output = args.out or args.watchlist
    if args.report and args.report.resolve() in {args.watchlist.resolve(), output.resolve()}:
        parser.error("--report 必须与输入和输出 TSV 使用不同路径")
    proxy = os.environ.get("https_proxy") or os.environ.get("HTTPS_PROXY") or DEFAULT_PROXY
    os.environ.update(https_proxy=proxy, HTTPS_PROXY=proxy)
    try:
        rows = read_watchlist(args.watchlist)
        if not args.papers_dir.is_dir():
            raise InputError(f"论文目录不存在：{args.papers_dir}")
        papers = load_papers(args.papers_dir)
        review_error = None
        try:
            reviews = merge_issues(load_issues(None))["reviews"]
        except (InputError, OSError, UnicodeError) as exc:
            review_error = str(exc)
            reviews = []
        checked = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        changes, added, failures, count = check_watchlist(Client(proxy), rows, papers, reviews, checked)
        report = report_text(rows, changes, added, failures, count, review_error)
        if args.report:
            atomic_text(args.report, report)
        else:
            sys.stdout.write(report)
        atomic_text(output, watchlist_text(rows))
    except (InputError, OSError, UnicodeError, csv.Error) as exc:
        print(f"观察名单检查失败：{exc}", file=sys.stderr)
        return 1
    return int(bool(failures or review_error))


def self_test():
    import json
    import unittest
    from unittest.mock import call, patch

    class WatchTests(unittest.TestCase):
        def setUp(self):
            self.identifier = "2401.01234"
            self.title = "A Paper About Robots"
            self.paper = {"arxiv_id": self.identifier, "title": self.title, "github_url": None}
            self.rows = {}
            self.checked = "2026-01-02T00:00:00Z"
            self.url = "https://github.com/example/robot-paper"
            self.base = repo_endpoint(self.url)
            self.client = Client()
            self.readme = "# A Paper About Robots"
            self.pushed = "2026-01-01T00:00:00Z"
            self.releases = []
            self.tags = []
            self.search_results = {}
            self.github_error = None
            self.routes = {}
            gh = patch.object(subprocess, "run", side_effect=self.fake_gh)
            page = patch.object(self.client, "page", return_value=[])
            gh.start()
            self.page = page.start()
            self.addCleanup(gh.stop)
            self.addCleanup(page.stop)

        def fake_gh(self, command, **kwargs):
            endpoint = command[4]
            if self.github_error and endpoint == self.base:
                return subprocess.CompletedProcess(command, 1, "", self.github_error)
            data = {
                self.base: {"html_url": self.url, "pushed_at": self.pushed},
                f"{self.base}/tags?per_page=1": self.tags,
                f"{self.base}/releases?per_page=100": [self.releases],
                f"{self.base}/readme": self.readme,
                f"{self.base}/git/trees/HEAD?recursive=1": {
                    "truncated": False, "tree": [{"path": "policy.py", "type": "blob"}],
                },
            }
            data.update(self.routes)
            if endpoint == "search/repositories":
                query = next(arg[2:] for arg in command if arg.startswith("q="))
                payload = {"items": self.search_results.get(query, [])}
            else:
                self.assertIn(endpoint, data)
                payload = data[endpoint]
            output = payload if isinstance(payload, str) else json.dumps(payload)
            return subprocess.CompletedProcess(command, 0, output, "")

        def check(self):
            changes, self.added, failures, checked = check_watchlist(
                self.client, self.rows, {self.identifier: self.paper},
                [{"arxiv_id": self.identifier, "decision": "save"}], self.checked,
            )
            self.assertEqual(checked, 1)
            self.report = report_text(self.rows, changes, self.added, failures, checked)
            return changes, failures

        def labels(self, changes):
            return [label for label, _ in changes.get(self.identifier, [])]

        def test_seed_watchlist(self):
            self.assertEqual(self.check(), ({}, {}))
            row = self.rows[self.identifier]
            self.assertEqual(row["waiting_for"], "code+weights")
            self.assertEqual(row["status"], "watching")
            self.assertEqual(row["last_checked"], self.checked)
            self.assertIn(f"[{self.title}]({arxiv_url(self.identifier)})，等待代码和权重。", self.report)
            self.check()
            self.assertIn("观察名单没有变化", self.report)
            self.assertNotIn("## 新增观察", self.report)

        def test_skip_already_released_paper(self):
            self.paper["github_url"] = self.url
            self.readme = "[Model](https://huggingface.co/example/robot-model)"
            self.assertEqual(self.check(), ({}, {}))
            self.assertEqual(self.rows, {})

        def test_find_code_in_arxiv_comments(self):
            self.check()
            abstract = arxiv_url(self.identifier)
            links = PageLinks(f'<div id="abs"><div>Comments: code at {self.url}.</div></div>', abstract, True)
            self.page.return_value = links.links
            changes, failures = self.check()
            self.assertEqual(failures, {})
            self.assertEqual(self.labels(changes), ["代码发布"])
            self.assertEqual(self.rows[self.identifier]["repo_url"], self.url)
            self.assertEqual(self.rows[self.identifier]["waiting_for"], "weights")

        def test_search_rejects_paper_collections(self):
            daily = "https://github.com/example/my_arXiv_daily"
            collection = "https://github.com/example/robotics-resources"
            listing = [f"# {self.title}", f"arXiv:{self.identifier}"]
            listing.extend(f"- [{index}](https://arxiv.org/abs/2401.{index:05d}v1)" for index in range(1, 31))
            self.routes[f"{repo_endpoint(collection)}/readme"] = "\n".join(listing)
            self.search_results[f'"{self.identifier}" in:name,description,readme'] = [
                {"html_url": daily, "description": self.title},
                {"html_url": collection, "description": self.title},
            ]
            self.assertEqual(self.check(), ({}, {}))
            self.assertEqual(self.rows[self.identifier]["repo_url"], "")
            self.assertEqual(self.rows[self.identifier]["waiting_for"], "code+weights")

        def test_verify_search_against_readme(self):
            self.check()
            unrelated = "https://github.com/example/unrelated"
            self.routes[f"{repo_endpoint(unrelated)}/readme"] = f"Unrelated code citing arXiv:{self.identifier}"
            self.readme += "\nReferences: 2401.10000v1, 2401.10000v2, 2401.10001, 2401.10002"
            self.search_results[f'"{self.identifier}" in:name,description,readme'] = [{"html_url": unrelated}]
            self.search_results[f'"{self.title}" in:name,description,readme'] = [{"html_url": self.url}]
            changes, failures = self.check()
            self.assertEqual(failures, {})
            self.assertEqual(self.labels(changes), ["代码发布"])
            self.assertEqual(self.rows[self.identifier]["repo_url"], self.url)

        def test_search_matches_method_in_description(self):
            self.paper["title"] = "RoboPolicy: A Paper About Robots"
            self.readme = f"Implementation and usage instructions. [arXiv](https://arxiv.org/abs/{self.identifier})"
            self.search_results[f'"{self.identifier}" in:name,description,readme'] = [
                {"html_url": self.url, "description": "Official RoboPolicy implementation"},
            ]
            self.assertEqual(self.check(), ({}, {}))
            self.assertEqual(self.rows[self.identifier]["repo_url"], self.url)
            self.assertIn("等待权重。", self.report)

        def test_project_placeholder_is_not_code(self):
            self.paper["project_url"] = "https://example.org/project"
            self.page.side_effect = [[], [self.url]]
            self.routes[f"{self.base}/git/trees/HEAD?recursive=1"] = {
                "tree": [{"path": "docs/index.html", "type": "blob"}],
            }
            self.assertEqual(self.check(), ({}, {}))
            self.assertEqual(self.rows[self.identifier]["waiting_for"], "code+weights")

        def test_weights_available_before_code(self):
            self.page.return_value = [self.url]
            tree = f"{self.base}/git/trees/HEAD?recursive=1"
            self.routes[tree] = {"tree": [{"path": "README.md", "type": "blob"}]}
            self.readme += "\n[Model](https://huggingface.co/example/robot-model)"
            self.assertEqual(self.check(), ({}, {}))
            self.assertEqual(self.rows[self.identifier]["waiting_for"], "code")
            del self.routes[tree]
            self.assertEqual(self.labels(self.check()[0]), ["代码发布"])
            self.assertEqual(self.rows[self.identifier]["waiting_for"], "")

        def test_stopped_paper_is_not_readded(self):
            self.check()
            row = self.rows[self.identifier]
            row["status"] = "stopped"
            result = check_watchlist(
                self.client, self.rows, {self.identifier: self.paper},
                [{"arxiv_id": self.identifier, "decision": "save"}], "2026-01-03T00:00:00Z",
            )
            self.assertEqual(result, ({}, [], {}, 0))
            self.assertEqual(row["last_checked"], self.checked)

        def test_pushed_release_tag_and_weights(self):
            self.paper["github_url"] = self.url
            self.assertEqual(self.check(), ({}, {}))
            self.pushed = "2026-01-03T00:00:00Z"
            self.tags = [{"name": "v1"}]
            weights = f"{self.url}/releases/download/v1/robot.ckpt"
            self.releases = [{"id": 1, "tag_name": "v1", "published_at": self.pushed,
                              "assets": [{"name": "robot.ckpt", "browser_download_url": weights}]}]
            changes, failures = self.check()
            self.assertEqual(failures, {})
            self.assertEqual(self.labels(changes), ["仓库有更新", "新 release", "权重发布"])
            row = self.rows[self.identifier]
            self.assertEqual(row["last_pushed_at"], self.pushed)
            self.assertEqual(row["weights_seen"], weights)
            self.assertEqual(row["waiting_for"], "")
            self.assertEqual(row["status"], "watching")
            self.assertEqual(self.check(), ({}, {}))
            self.tags = [{"name": "v2"}]
            self.assertEqual(self.labels(self.check()[0]), ["最新 tag 变化"])

        def test_readme_weights_first_appearance(self):
            self.paper["github_url"] = self.url
            self.readme = "Weights coming soon.\n[Data](https://huggingface.co/datasets/example/robot-data)"
            self.assertEqual(self.check(), ({}, {}))
            self.readme += "\n[Model](https://huggingface.co/example/robot-model)"
            self.assertEqual(self.labels(self.check()[0]), ["权重发布"])
            self.assertEqual(self.check(), ({}, {}))

        def test_deleted_repository_and_rate_limit(self):
            self.paper["github_url"] = self.url
            self.check()
            baseline = self.rows[self.identifier].copy()
            for message in ("gh: Not Found (HTTP 404)", "gh: API rate limit exceeded (HTTP 403)"):
                self.github_error = message
                changes, failures = self.check()
                self.assertIn(self.identifier, failures)
                self.assertIn("## 检查失败", self.report)
                self.assertIn(message, self.report)
                self.assertEqual(changes, {})
                self.assertEqual(self.rows[self.identifier], baseline)

        def test_arxiv_request_spacing(self):
            with patch.object(time, "monotonic", side_effect=[10, 10, 11, 13]), patch.object(time, "sleep") as sleep:
                self.client.pace(arxiv_url(self.identifier))
                self.client.pace(arxiv_url(self.identifier))
            self.assertEqual(sleep.call_args_list, [call(0), call(2)])

        def test_network_error(self):
            self.page.side_effect = Client.page.__get__(self.client)
            with patch.object(self.client.opener, "open", side_effect=URLError("connection timed out")), \
                    patch.object(self.client, "pace"):
                changes, failures = self.check()
            self.assertIn("网络请求失败", failures[self.identifier][0])
            self.assertEqual(changes, {})
            self.assertEqual(self.rows[self.identifier]["waiting_for"], "code+weights")

    suite = unittest.defaultTestLoader.loadTestsFromTestCase(WatchTests)
    return 0 if unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
