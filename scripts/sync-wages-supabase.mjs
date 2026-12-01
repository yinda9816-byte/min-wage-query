/**
 * 全国最低工资数据同步脚本（GitHub Actions 专用）
 *
 * 流程：抓取人社通页面 -> 解析 Markdown 表格 -> 与云端数据库比对 -> 只写回有变化的记录
 *
 * 依赖环境变量：
 *   SUPABASE_URL       云端数据库地址（如 https://dbxxx.database.nocode.cn）
 *   SUPABASE_ANON_KEY  云端数据库 anon key
 *
 * 用法：node scripts/sync-wages-supabase.mjs [--dry-run]
 */

const SOURCE_URL = "https://m12333.cn/policy/wrib.html";
const TABLE = "min_wages";
const META_TABLE = "sync_meta";

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || "";
const DRY_RUN = process.argv.includes("--dry-run");

function fail(message, code = 1) {
  console.error(`✗ ${message}`);
  process.exit(code);
}

const headers = {
  apikey: SUPABASE_KEY,
  Authorization: `Bearer ${SUPABASE_KEY}`,
  "Content-Type": "application/json",
};

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  Referer: "https://m12333.cn/",
};

// 数据源可能对机房 IP 返回 412（反爬），按顺序降级到文本代理
const FETCH_ROUTES = [
  { name: "直连", url: () => SOURCE_URL, headers: BROWSER_HEADERS },
  { name: "Jina Reader", url: () => `https://r.jina.ai/${SOURCE_URL}` },
  {
    name: "allorigins",
    url: () => `https://api.allorigins.win/raw?url=${encodeURIComponent(SOURCE_URL)}`,
  },
  {
    name: "codetabs",
    url: () => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(SOURCE_URL)}`,
  },
];

async function tryFetch(route) {
  const res = await fetch(route.url(), {
    headers: route.headers || { Accept: "text/plain,*/*" },
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (!text.includes("执行时间")) throw new Error(`返回内容异常（${text.length} 字节，未找到工资表）`);
  return text;
}

async function fetchSource() {
  const errors = [];
  for (const route of FETCH_ROUTES) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const text = await tryFetch(route);
        console.log(`✓ 抓取成功：${route.name}（${text.length} 字节）`);
        return text;
      } catch (err) {
        errors.push(`${route.name} 第 ${attempt} 次：${err.message}`);
        console.warn(`抓取失败 - ${route.name} 第 ${attempt} 次：${err.message}`);
        if (attempt < 2) await new Promise((r) => setTimeout(r, 4000));
      }
    }
  }
  fail(`所有抓取通道均失败，请检查数据源是否改版或加强反爬：\n  ${errors.join("\n  ")}`);
}

export function parseSource(text) {
  if (typeof text !== "string" || !text.trim()) {
    throw new Error(`解析失败：抓取内容为空（收到 ${typeof text}），请检查 fetchSource 是否正常返回`);
  }
  const plain = text
    .replace(/<script[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const rows = [];
  const seen = new Set();

  for (const rawLine of plain.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.includes("|")) continue;
    const cells = line.split("|");
    if (cells.length < 7) continue;
    const body = cells.slice(1, cells.length - 1).map((c) => c.trim());
    if (body.length < 7) continue;

    const province = body[0].replace(/\s+/g, "");
    const dateMatch = body[1].match(/\d{4}-\d{2}-\d{2}/);
    if (!dateMatch) continue;
    if (!/^[\u4e00-\u9fa5]{2,8}$/.test(province)) continue;
    if (["省市区", "省份"].includes(province)) continue;
    if (seen.has(province)) continue;

    const tiers = body.slice(2, 6).map((cell) => {
      const m = cell.match(/\d[\d,]*/);
      return m ? Number(m[0].replace(/,/g, "")) : null;
    });
    if (!tiers[0]) continue;

    seen.add(province);
    rows.push({
      province,
      effective_date: dateMatch[0],
      tier1: tiers[0],
      tier2: tiers[1] ?? null,
      tier3: tiers[2] ?? null,
      tier4: tiers[3] ?? null,
    });
  }

  const publishMatch = plain.match(/发布[：:]\s*(\d{4}-\d{2}-\d{2})/);
  return { rows, publishDate: publishMatch ? publishMatch[1] : null };
}

async function apiGet(path) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers });
  if (!res.ok) throw new Error(`查询失败 HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

async function apiUpsert(table, rows) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: "POST",
    headers: { ...headers, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`写入 ${table} 失败 HTTP ${res.status}: ${await res.text()}`);
}

const REGION_BY_PROVINCE = {
  北京: "华北", 天津: "华北", 河北: "华北", 山西: "华北", 内蒙古: "华北",
  辽宁: "东北", 吉林: "东北", 黑龙江: "东北",
  上海: "华东", 江苏: "华东", 浙江: "华东", 安徽: "华东", 福建: "华东", 江西: "华东", 山东: "华东",
  河南: "华中", 湖北: "华中", 湖南: "华中",
  广东: "华南", 广西: "华南", 海南: "华南",
  重庆: "西南", 四川: "西南", 贵州: "西南", 云南: "西南", 西藏: "西南",
  陕西: "西北", 甘肃: "西北", 青海: "西北", 宁夏: "西北", 新疆: "西北",
};

const GOV_URL_BY_PROVINCE = {
  北京: "https://rsj.beijing.gov.cn/", 天津: "https://hrss.tj.gov.cn/", 河北: "https://rst.hebei.gov.cn/",
  山西: "https://rst.shanxi.gov.cn/", 内蒙古: "https://rst.nmg.gov.cn/", 辽宁: "https://rst.ln.gov.cn/",
  吉林: "http://hrss.jl.gov.cn/", 黑龙江: "https://hrss.hlj.gov.cn/", 上海: "https://rsj.sh.gov.cn/",
  江苏: "https://jshrss.jiangsu.gov.cn/", 浙江: "https://rlsbt.zj.gov.cn/", 安徽: "https://hrss.ah.gov.cn/",
  福建: "https://rst.fujian.gov.cn/", 江西: "http://rst.jiangxi.gov.cn/", 山东: "http://hrss.shandong.gov.cn/",
  河南: "https://hrss.henan.gov.cn/", 湖北: "https://rst.hubei.gov.cn/", 湖南: "https://rst.hunan.gov.cn/",
  广东: "https://hrss.gd.gov.cn/", 广西: "https://rst.gxzf.gov.cn/", 海南: "https://hrss.hainan.gov.cn/",
  重庆: "https://rlsbj.cq.gov.cn/", 四川: "https://rst.sc.gov.cn/", 贵州: "https://rst.guizhou.gov.cn/",
  云南: "https://hrss.yn.gov.cn/", 西藏: "http://hrss.xizang.gov.cn/", 陕西: "http://rst.shaanxi.gov.cn/",
  甘肃: "https://rst.gansu.gov.cn/", 青海: "https://rst.qinghai.gov.cn/", 宁夏: "https://hrss.nx.gov.cn/",
  新疆: "https://rst.xinjiang.gov.cn/",
};

const fmt = (row) =>
  `${row.effective_date}｜${[row.tier1, row.tier2, row.tier3, row.tier4].filter((v) => v != null).join("/")}`;

const same = (a, b) =>
  a &&
  String(a.effective_date).slice(0, 10) === b.effective_date &&
  a.tier1 === b.tier1 &&
  (a.tier2 ?? null) === (b.tier2 ?? null) &&
  (a.tier3 ?? null) === (b.tier3 ?? null) &&
  (a.tier4 ?? null) === (b.tier4 ?? null);

async function main() {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    fail("缺少环境变量 SUPABASE_URL 或 SUPABASE_ANON_KEY");
  }
  console.log(`数据源：${SOURCE_URL}`);
  const html = await fetchSource();
  if (!html) {
    fail("抓取函数没有返回内容：请确认脚本里只保留一份 fetchSource 定义（建议整份文件替换）");
  }
  const { rows: parsed, publishDate } = parseSource(html);

  if (parsed.length < 25) {
    fail(`解析结果只有 ${parsed.length} 条，疑似页面结构变化，已中止写入（未修改任何数据）`);
  }
  console.log(`解析成功：${parsed.length} 条记录，数据源版本 ${publishDate || "未知"}`);

  const existing = await apiGet(
    `${TABLE}?select=province,effective_date,tier1,tier2,tier3,tier4,region,gov_url`,
  );
  const byProvince = new Map(existing.map((r) => [r.province, r]));

  const changed = [];
  const upserts = [];

  for (const item of parsed) {
    const prev = byProvince.get(item.province);
    const next = {
      ...item,
      region: prev?.region || REGION_BY_PROVINCE[item.province] || "其他",
      gov_url: prev?.gov_url || GOV_URL_BY_PROVINCE[item.province] || null,
      updated_at: new Date().toISOString(),
    };
    if (!same(prev, next)) {
      changed.push({ province: item.province, from: prev ? fmt(prev) : "新增", to: fmt(next) });
      upserts.push(next);
    }
  }

  const summary = changed.length
    ? `更新 ${changed.length} 地：${changed.map((c) => c.province).join("、")}`
    : "数据与数据源一致，无变化";

  console.log(summary);
  for (const c of changed) console.log(`  · ${c.province}：${c.from} → ${c.to}`);

  if (DRY_RUN) {
    console.log("（--dry-run 模式，未写入数据库）");
    return;
  }

  if (upserts.length) {
    await apiUpsert(TABLE, upserts);
    console.log(`已写入 ${upserts.length} 条变更`);
  }

  const metaRows = await apiGet(`${META_TABLE}?select=publish_date&id=eq.1`);
  const metaPublish = publishDate || metaRows[0]?.publish_date || null;

  await apiUpsert(META_TABLE, [
    {
      id: 1,
      publish_date: metaPublish,
      last_synced_at: new Date().toISOString(),
      source_name: "人社通（m12333.cn）",
      source_url: SOURCE_URL,
      record_count: parsed.length,
      diff_summary: summary,
    },
  ]);

  console.log("✓ 同步完成，同步元信息已更新");
}

const isDirectRun =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isDirectRun) {
  main().catch((err) => fail(err.stack || err.message));
}
