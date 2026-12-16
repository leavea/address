# 中国铁路可达性地图（高铁与火车等时圈查询）

选择任意出发城市，按自定义行程时间（如 1 小时 / 2 小时 / 3 小时 / 5 小时内）筛选全国可直达的城市，区分**高铁/动车**与**普速火车**，并在离线中国地图上直观展示可达范围、直达车次及完整经停时刻表。

## 数据来源

本项目使用公开、可本地更新的铁路时刻表与地理数据（完全本地 SQLite 查询，无需每次请求现爬）：

1. **全国铁路时刻表与车站经纬度**：[`wensimehrp/chinese-railway-gtfs`](https://github.com/wensimehrp/chinese-railway-gtfs)（CC BY 4.0 协议，GTFS 标准格式，含全国车站 WGS84 坐标与完整经停时刻）。
2. **车站与城市归属字典**：12306 公开前端车站表 `station_name.js`（用于将同城多站聚合至所属城市，并提供拼音/简拼检索）。
3. **中国省级行政区底图**：阿里云 DataV GeoAtlas `100000_full.json` + 本地化 `ECharts 5.5.1`（打开网页时无需外网 CDN）。

> 注：依据 2026 版《列车车次编排规定》，数据中高速/动车组包含 `G / D / C / S`（及新号段 `X / T / K`），普速列车包含 `Z`（直达）、`N`（原特快 T）、`V`（原快速 K/普客）及 `Y`（旅游列车）。数据为静态时刻表，不含实时余票与动态票价。

## 项目结构

```text
address/
├── .github/workflows/
│   └── deploy-pages.yml      # GitHub Actions 自动构建并发布到 GitHub Pages
├── server.py                 # 零依赖 Python 3 本地 Web 服务（静态资源 + REST API）
├── scripts/
│   ├── fetch_sources.py      # 下载公开 GTFS 数据、12306 车站表及离线地图资源
│   ├── build_db.py           # 解析并构建本地 SQLite 时刻表数据库
│   ├── export_static.py      # 导出分片 JSON 静态站点产物（dist/）
│   └── update_data.py        # 一键拉取最新铁路数据并重建数据库
├── data_fallback/            # CI 环境容错用的 12306 车站字典快照
├── data/                     # 本地构建产物（gitignored）
│   ├── raw/                  # 下载的原始 GTFS 压缩包与车站字典
│   └── rail.db               # 构建后的本地 SQLite 数据库
└── public/
    ├── index.html            # 前端主页面（兼容本地 API 与纯静态双模式）
    ├── styles.css            # 界面样式
    ├── app.js                # 交互筛选、地图渲染与车次详情抽屉
    └── vendor/               # 本地离线 ECharts 与中国 GeoJSON 底图
```

## 快速启动

环境要求：**Python 3.10+**（仅使用标准库，无需 `pip install`）。

由于原始铁路时刻表压缩包与构建后的 SQLite 数据库体积较大（约 180 MB），仓库中未直接提交 `data/` 目录。首次克隆后请先初始化本地数据库：

```bash
git clone https://github.com/leavea/address.git
cd address

# 1. 拉取公开铁路时刻表与车站字典（若需同步最新数据）
python3 scripts/fetch_sources.py

# 2. 解析并构建本地 SQLite 数据库（约 2～3 秒）
python3 scripts/build_db.py

# 3. 启动本地 Web 服务
python3 server.py --port 8080
```

启动后在浏览器打开：http://127.0.0.1:8080

## GitHub Pages 纯静态托管（零服务器）

本项目支持通过 GitHub Actions 自动导出分片静态 JSON 并托管到 GitHub Pages（总产物约 36 MB，单文件均小于 1.1 MB）：

1. 在 GitHub 仓库打开 **Settings → Pages**，将 **Build and deployment → Source** 设为 **GitHub Actions**。
2. 工作流 `.github/workflows/deploy-pages.yml` 会在每次推送 `main` 分支及每周一定时自动执行：拉取最新时刻表 → 构建 `rail.db` → 导出 `dist/` → 发布上线。
3. 如需绑定自定义域名，在域名 DNS 添加 `CNAME` 指向 `leavea.github.io`，并在仓库 **Settings → Pages → Custom domain** 中填写域名并开启 **Enforce HTTPS** 即可。

本地也可以手动导出并预览纯静态版本：

```bash
python3 scripts/export_static.py --out-dir dist
python3 -m http.server 8090 --directory dist
```

## 更新最新铁路时刻表数据

铁路调图后，执行一条命令即可拉取最新开源 GTFS 数据并重建本地库：

```bash
python3 scripts/update_data.py --force
```

若为首次全新环境初始化（含下载离线地图资源）：

```bash
python3 scripts/fetch_sources.py
python3 scripts/build_db.py
```

## 主要功能

- **出发城市与同城聚合**：支持中文、拼音、简拼或站名搜索（例如输入 `虹桥` 可定位到 `上海`），自动聚合同城所有车站。
- **自定义时间可达圈**：滑块（30 分钟～24 小时）+ 常用快捷档位（1h / 2h / 3h / 5h / 8h / 12h / 不限），按最短耗时分级着色展示。
- **高铁动车 vs 普速区分**：支持一键切换全部 / 高铁动车 / 普速火车，以及展开按具体车次字头（G/D/C/S/Z/N/V/其他）和出发时段精细筛选。
- **直达车次与经停时刻**：点击地图城市点或左侧列表，查看两城间所有直达车次、起止车站与历时；支持一键**查看返程**（在去程与返程之间原地切换，无需改变地图出发城市）；点击任意车次展开完整经停站时刻表并在地图高亮运行路线，也可一键将目的地设为新的出发城市。

## 接口列表

| 接口 | 说明 |
| :--- | :--- |
| `GET /api/meta` | 返回本地数据集版本、城市/车站/车次数量统计 |
| `GET /api/cities?q=` | 返回全国城市列表及直达规模（支持关键词过滤） |
| `GET /api/reachable?city=&max_minutes=&category=&types=&dep_from=&dep_to=` | 查询指定城市在给定时间与车型条件下的所有直达目的地 |
| `GET /api/trains?from_city=&to_city=&...` | 查询两城之间的全部直达车次明细 |
| `GET /api/train_stops?trip_id=` | 查询单趟车次的完整经停站时刻表与坐标序列 |
