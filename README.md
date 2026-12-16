# paper-scout

机器人论文每日候选列表与审核页。计划发布地址为 <https://lhy6900.github.io/paper-scout/>，网页只使用公开论文信息，使用 Python 3.9+ 标准库即可抓取、校验和生成页面。

## 每日更新

1. 抓取 arXiv 首次提交日期范围内的候选论文（日期为 UTC，含起止日期）。

   ```sh
   python3 scripts/fetch.py --from 2026-12-09 --to 2026-12-09
   ```

   `fetch.py` 抓取所有 `cs.RO` 条目，并在 `cs.AI`、`cs.LG`、`cs.CV`、`cs.CL`、`cs.MA` 中通过标题和摘要中的机器人相关词补充候选，排除已属于 `cs.RO` 的条目。两组查询独立分页并校验 `totalResults`、提交日期和类别，请求起始时间相隔至少 3 秒，临时网络错误自动重试。需要代理时使用环境变量 `https_proxy`。抓取失败时退出码非零；完整抓取且结果为空时退出码为零。

   输出 `work/arxiv-<起始日期>-to-<结束日期>.json`。其中 `queries` 记录每组 `query`、`fetched` 和 `totalResults`，`papers` 是去重后的候选数组，含 `arxiv_id`、`version`、`title`、`published`、`updated`、`abstract`、`categories` 和 `abs_url`。默认按无版本 arXiv 编号排除 `data/papers/` 已收录的论文。也可传入 `--seen FILE`，文件为每行一个 arXiv 编号的文本或仅含 arXiv 编号的 JSON 数组（两种格式都接受带版本号的编号）。`work/` 及原始 PDF 不提交。

2. 阅读全部候选的标题与摘要并筛选，每篇核对 arXiv 标题、版本、首次提交日期及论文首页机构。忠实翻译摘要，打开论文或作者项目页给出的代码仓库确认实际有代码。新路线单独判断。每日列表没有篇数上限。
3. 将通过筛选的公开数据写入 `data/papers/YYYY-MM-DD.json`（文件名为上网页日期），再运行 `python3 scripts/build.py`。生成后的 `docs/` 可直接由 GitHub Pages 托管。

## 论文数据格式

`data/papers/YYYY-MM-DD.json` 为 JSON 数组，每个对象如下。`project_url` 和 `score` 可以省略，其余字段必填。

```json
[
  {
    "arxiv_id": "2611.18562",
    "version": 2,
    "published": "2026-11-13",
    "listed": "2026-12-11",
    "title": "Training Reasoning Models in Simulation to Natively Use Real Robots",
    "institutions": ["MIT", "UC Berkeley", "UCSD", "NVIDIA", "Inco AI"],
    "abstract_zh": "完整中文摘要填写在此处",
    "github_url": "https://github.com/mit-han-lab/pear",
    "project_url": null,
    "track": "expert-rua",
    "score": {"rubric": "v1", "total": 79, "new_route": 4, "evidence": 3, "solid": 3, "fit": 5}
  }
]
```

- `arxiv_id` 不带版本，所有日期文件中的编号全局唯一。`version` 为正整数，`published` 为首次提交日期，`listed` 为上网页日期并须与文件名一致。`published` 不得晚于 `listed`。
- `institutions` 为论文首页机构数组，查不到填 `[]`。`title` 保留英文原题，`abstract_zh` 忠实翻译原摘要。
- `github_url` 和 `project_url` 均接受 HTTPS 链接或 `null`。没有实际论文代码时 `github_url` 填 `null`；只有介绍网页的仓库可写在 `project_url` 中。
- `track` 为 `new-route`（新路线）、`expert-rua`（仿真专家与 RUA）、`student`（学生策略）、`humanoid-vla`（人形与 VLA）、`real2sim`（Real2Sim）或 `other`（其他）。默认按日期显示时，日期内新路线优先，其余保持文件中的顺序。
- `score` 包含新路线 `new_route`、实验 `evidence`、扎实 `solid` 和契合 `fit` 四项，每项为 0–5 的整数。总分 `total` 为 `new_route × 7 + fit × 6 + evidence × 4 + solid × 3`。

## 文献 bot 平行审核

读取当天完整候选列表 `data/papers/YYYY-MM-DD.json`；直接使用上述字段即可。文献 bot 把当天最多 5 篇的挑选交给找论文 bot，由找论文 bot 检查后写入 `data/picks/YYYY-MM-DD.json` 并发布，避免两边同时改仓库。文件以 `arxiv_id` 对应当天列表，每篇附一句可公开的 `reason`。

```json
[
  {"arxiv_id": "2611.18562", "reason": "研究完全在仿真中训练推理模型并迁移到真机。"}
]
```

运行 `python3 scripts/build.py` 后，网页就会更新挑选。网页默认隐藏，用户可自行开启。生成脚本校验所有论文与挑选文件，缺字段、未知字段、无效链接或日期、重复编号、挑选超过 5 篇、挑选编号或日期与当天论文不匹配等均报错退出。修正数据后重新生成。

## 本地预览

```sh
python3 scripts/build.py
python3 -m http.server 8000 --bind 127.0.0.1 --directory docs
```

浏览器打开 <http://127.0.0.1:8000/>。网页无需框架和 CDN，数据生成至 `docs/catalog.json`，同样的输入会得到同样的文件。页面支持浅色和深色系统主题、方向和代码筛选、全文搜索。摘要可展开。「待审」从最早日期列出还没做选择的论文，并提示还有多少已选未提交。「我的选择」按归档并考虑复现、归档和先存着分组。「不要的」列出已标为「不要」的论文，可直接修改选择和原因。改选或清除后，卡片会暂时留在原处，视图按钮的篇数立即更新。「待审」、「我的选择」和「不要的」的篇数相加等于「全部」。审核选择和当前视图保存在浏览器的本地存储中。「全部」默认隐藏已标为「不要」的论文，刚标记的论文会保留到刷新或切换筛选，勾选「显示不要的」可再次查看，浏览器会记住此设置，隐藏的论文仍可提交审核。启用文献 bot 挑选后，推荐的论文会显示徽章和理由。筛选栏同时显示当前视图和筛选下的推荐篇数，勾选「只看文献 bot 挑的」可查看这些论文。选择「按评分」可在任一视图中按总分从高到低浏览，同分时较新日期在前，未评分的排最后。浏览器会记住排序设置。

## 提交和读取审核结果

每篇可选「不要」、「先存着」、「归档」或「归档并考虑复现」。每种选择都可填写一行理由或备注，最多 240 个 UTF-16 字符单位，切换选择时保留已写内容。归档类必须再选整理方式。

### 连接 GitHub 和跨设备同步

1. 在每台设备的审核页点「连接 GitHub」，并打开 [GitHub fine-grained personal access token 创建页](https://github.com/settings/personal-access-tokens/new)。Resource owner 选 `Lhy6900`，Expiration 建议设为 90 天。
2. Repository access 选 **Only select repositories**，只选 `Lhy6900/paper-scout-reviews`。Repository permissions 只配置 **Issues → Read and write**，Metadata 的只读权限会自动启用。
3. 将 `<你的 GitHub 令牌>` 粘贴到网页密码框，点「验证并连接」。令牌只保存在这台设备的浏览器存储中。同一个 `lhy6900.github.io` 地址下的其他网页也可以访问这份存储，所以请将令牌的访问范围限定为这一个仓库。点「断开」会清除令牌和同步缓存。本机选择会保留。

连接后，页面打开时会读取审核仓库中 `Lhy6900` 创建的 issue，并显示格式有误的 issue 编号。GitHub 上的记录计为已提交。本机与 GitHub 不同的选择、整理方式或备注计为待提交。本机曾打开提交页但 GitHub 上还没有记录的选择也会重新计入待提交，并在顶部提示。

使用 `Lhy6900` 连接后，点「提交审核」会直接创建 issue，正文过长时会自动分批。页面会重新读取记录并提供 issue 链接。提交前也会重新读取，以便重试时跳过已提交的选择。写权限不足时可以点「打开 GitHub 提交页」，在 GitHub 内确认提交。

没有连接 GitHub 时，页面根据本机记录打开预填 issue 的 GitHub 页面。编码后 URL 最长 6000 字符，超过则分批打开。请在 GitHub 点 Create 完成提交。底栏按本机是否打开过提交页计数。更改选择、整理方式或备注会重新计入待提交。此时可点「重新提交」打开全部已选择的审核结果，或复制审核结果备用。

**审核仓库的 issue 只由用户从网页提交。bot 不在那里创建 issue。** bot 的 `gh` 可能也以同一账号登录，单看作者无法区分。

网页 issue 正文包含一个 `json` 代码块，固定格式如下。

```json
{
  "schema_version": 1,
  "reviews": [
    {"arxiv_id": "2611.18562", "decision": "archive", "organization": "open-research", "reason": "可作为仿真到真机迁移的调研材料"},
    {"arxiv_id": "2612.07934", "decision": "reject", "reason": "暂时不关注此方向"}
  ]
}
```

`decision` 可为 `reject`（不要）、`save`（先存着）、`archive`（归档）、`reproduce`（归档并考虑复现）。每种选择都可带 `reason`，留空时省略该字段。`archive` 和 `reproduce` 必须有 `organization`，可为 `open-research`（开放式调研）或 `goal-directed`（目标导向）。

登录具有审核仓库读取权限的 `gh` 后运行：

```sh
python3 scripts/read_reviews.py > work/reviews.json
```

脚本读取所有状态的 issue，只处理作者为 `Lhy6900` 的普通 issue，严格校验 JSON。按 `created_at` 最新的 issue 为准，同秒时以 issue 编号较大者为准，每篇保留一条，输出同样结构的 JSON。若暂未创建私有仓库，可用 `python3 scripts/read_reviews.py --fixture FILE` 离线读取 GitHub REST issue 数组（对象需有 `number`、`user.login`、`created_at` 和 `body`）。审核结果含个人选择，应留在本地 `work/` 或私有审核仓库。

## 检查论文观察名单

将 `watchlist.tsv` 保存在私有审核仓库。首次可用空文件。从本仓库根目录运行，`--papers-dir` 可指定论文数据目录。

```sh
https_proxy=http://127.0.0.1:7897 python3 scripts/watch.py \
  --watchlist "$WATCHLIST_TSV" --reviews-from-github \
  --out "$NEXT_WATCHLIST_TSV" --report "$WATCH_REPORT_MD"
```

脚本只读审核 issue，将最新选择为「先存着」「归档」「归档并考虑复现」且仍缺代码或权重的论文补入名单。GitHub 搜到的仓库须在 README 开头或主标题、仓库名称或描述中与论文标题或方法名匹配。过滤论文汇总仓库及 README 引用超过 3 篇其他 arXiv 论文的仓库。

报告列出新增论文及尚待发布的内容。首次检查建立基线，之后报告代码和权重发布、仓库推送、新 release 和最新 tag 变化。代码和权重齐备后仍检查仓库更新。将 TSV 中该论文的 `status` 改为 `stopped` 即可停止。`last_release` 保存发布记录的时间和 ID、以及最新 tag，二者以 `|` 分隔。`weights_seen` 保存首次确认权重的链接。

省略 `--out` 会原子更新输入 TSV，省略 `--report` 则将 Markdown 写到标准输出。报告单列失败项，出现失败时退出码为 1。代理由 `https_proxy` 指定，默认使用上例地址。arXiv 请求至少间隔 3 秒。离线验证可运行 `python3 scripts/watch.py --self-test`。

## 生成私有交接和入库进度

登录有权读取审核仓库的 `gh` 后运行：

```sh
python3 scripts/status.py --private-repo /path/to/private-review-checkout \
  --kb-sources /path/to/wiki/sources --out /path/to/private-review-checkout/status.md
```

私有仓库检出目录中的 `handoffs.tsv` 可以先留空或稍后创建。每行用制表符分隔无版本号的 arXiv 编号、整理方式（`open-research` 或 `goal-directed`）和交接日期（`YYYY-MM-DD`），无表头。报告按当前审核的整理方式匹配交接记录，并扫描知识库来源目录中的 Markdown 文件。顶部会列出已交接但知识库里还未找到的论文。审核日期和生成时间使用北京时间。

省略 `--out` 时输出到 stdout。可用 `--fixture FILE` 离线读取 GitHub REST issue 数组。生成的 `status.md` 含个人审核和交接进度，应只存放在私有审核仓库或本地。
