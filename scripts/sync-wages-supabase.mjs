/**
 * 全国最低工资 → 云端数据库 同步脚本（GitHub Actions 专用）
 * 用法：node scripts/sync-wages-supabase.mjs [--dry-run]
 * 环境变量：SUPABASE_URL、SUPABASE_ANON_KEY
 */

const SOURCE_URL = "https://m12333.cn/policy/wrib.html";
const MIN_ROWS = 25;
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || "";
const DRY_RUN = process.argv.includes("--dry-run");
const FILL_LINKS = process.argv.includes("--fill-links");

const fail = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HEADERS = {
  apikey: SUPABASE_KEY,
  Authorization: `Bearer ${SUPABASE_KEY}`,
  "Content-Type": "application/json",
};

const BROWSER_UA = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "zh-CN,zh;q=0.9",
  Referer: "https://m12333.cn/",
};

// 数据源对机房 IP 会返回 412，逐通道降级
const ROUTES = [
  { name: "直连", url: SOURCE_URL, headers: BROWSER_UA },
  { name: "Jina", url: `https://r.jina.ai/${SOURCE_URL}`, headers: { "X-Timeout": "30" } },
  { name: "allorigins", url: `https://api.allorigins.win/raw?url=${encodeURIComponent(SOURCE_URL)}` },
  { name: "codetabs", url: `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(SOURCE_URL)}` },
];

const REGION = {
  北京: "华北", 天津: "华北", 河北: "华北", 山西: "华北", 内蒙古: "华北",
  辽宁: "东北", 吉林: "东北", 黑龙江: "东北",
  上海: "华东", 江苏: "华东", 浙江: "华东", 安徽: "华东", 福建: "华东", 江西: "华东", 山东: "华东",
  河南: "华中", 湖北: "华中", 湖南: "华中",
  广东: "华南", 广西: "华南", 海南: "华南",
  重庆: "西南", 四川: "西南", 贵州: "西南", 云南: "西南", 西藏: "西南",
  陕西: "西北", 甘肃: "西北", 青海: "西北", 宁夏: "西北", 新疆: "西北",
};

const clean = (s) => s.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").trim();
const name = (s) => s.replace(/[\s\u00a0[\]（）()]/g, "");

function toRow(cells) {
  if (cells.length < 3) return null;
  const province = name(cells[0]);
  const dm = cells[1].match(/\d{4}-\d{2}-\d{2}/);
  if (!dm) return null;
  if (!/^[\u4e00-\u9fa5]{2,8}$/.test(province)) return null;
  if (["省市区", "省份"].includes(province)) return null;
  const t = cells.slice(2, 6).map((c) => {
    const m = c.match(/\d[\d,]*/);
    return m ? Number(m[0].replace(/,/g, "")) : null;
  });
  if (!t[0]) return null;
  return { province, effective_date: dm[0], tier1: t[0], tier2: t[1] ?? null, tier3: t[2] ?? null, tier4: t[3] ?? null };
}

export function parseSource(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("抓取内容为空");
  const rows = new Map();
  const push = (cells) => {
    const r = toRow(cells.map(clean));
    if (r && !rows.has(r.province)) rows.set(r.province, r);
  };

  // HTML <table>
  for (const tr of text.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => m[1]);
    if (cells.length >= 3) push(cells);
  }
  // markdown 竖线表
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes("|")) continue;
    const cells = line.split("|");
    if (cells.length >= 7) push(cells.slice(1, -1));
  }

  // 纯文本表（Jina 等把表格压成空格分隔的一行行文字）
  const flat = text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, " ") // 去掉 [详情](url)
    .replace(/<[^>]+>/g, " ")
    .replace(/[\s\u00a0]+/g, " ");

  const tokenRe = /([\u4e00-\u9fa5]{2,7})\s+(\d{4}-\d{2}-\d{2})((?:\s+[\d,]+){1,4})/g;
  for (const m of flat.matchAll(tokenRe)) {
    const province = name(m[1]);
    if (!/^[\u4e00-\u9fa5]{2,8}$/.test(province) || ["省市区", "省份"].includes(province)) continue;
    if (rows.has(province)) continue;
    let nums = m[3].trim().split(/\s+/).map((v) => Number(v.replace(/,/g, "")));
    // 二档不可能高于一档：形如“广东 2680 2700 ...”时，第二个数字是并列的一档（深圳），需剔除
    if (nums.length >= 3 && nums[1] >= nums[0]) nums = [nums[0], ...nums.slice(2)];
    if (!nums[0]) continue;
    rows.set(province, {
      province,
      effective_date: m[2],
      tier1: nums[0],
      tier2: nums[1] ?? null,
      tier3: nums[2] ?? null,
      tier4: nums[3] ?? null,
    });
  }

  const pm = text.match(/发布[：:]\s*(\d{4}-\d{2}-\d{2})/);
  return { rows: [...rows.values()], publishDate: pm ? pm[1] : null };
}

async function getText(route) {
  const res = await fetch(route.url, { headers: route.headers || { Accept: "text/plain,*/*" }, signal: AbortSignal.timeout(45000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (!text || text.length < 500) throw new Error(`内容过短（${text?.length || 0} 字节）`);
  return text;
}

async function fetchAndParse() {
  const problems = [];
  for (const route of ROUTES) {
    let text = null;
    for (let i = 1; i <= 2 && !text; i += 1) {
      try {
        text = await getText(route);
      } catch (e) {
        console.warn(`  失败 ${route.name}#${i}：${e.message}`);
        if (i < 2) await sleep(4000);
      }
    }
    if (!text) {
      problems.push(`${route.name}：抓取失败`);
      continue;
    }
    const parsed = parseSource(text);
    console.log(`  ${route.name}：${text.length} 字节 → 解析 ${parsed.rows.length} 条`);
    if (parsed.rows.length >= MIN_ROWS) {
      console.log(`✓ 采用通道：${route.name}`);
      return { ...parsed, route: route.name };
    }
    console.warn(`  片段：${text.replace(/\s+/g, " ").slice(0, 300)}`);
    problems.push(`${route.name}：仅 ${parsed.rows.length} 条`);
  }
  fail(`所有通道都没拿到完整表格，已中止（未改数据）：\n  ${problems.join("\n  ")}`);
}

const decodeXml = (s) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .trim();

// 用必应网页搜索政策原文：只认 gov.cn 且正文含"最低工资"和最新金额的页面
async function searchPolicy(province, tier1) {
  const queries = [
    `${province}人民政府关于调整最低工资标准的通知 ${tier1}元`,
    `${province} 最低工资标准 ${tier1}元 通知`,
    `${province} 最低工资标准 调整 通知`,
  ];

  const links = [];
  for (const query of queries) {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=20`;
    try {
      const res = await fetch(url, { headers: BROWSER_UA, signal: AbortSignal.timeout(30000) });
      if (!res.ok) continue;
      const html = await res.text();
      for (const m of html.matchAll(/<h2[^>]*>\s*<a[^>]+href="(https?:\/\/[^"]+)"/g)) {
        const link = m[1].replace(/&amp;/g, "&");
        if (!links.includes(link)) links.push(link);
      }
    } catch {
      /* 换下一个查询 */
    }
    if (links.filter((l) => /\.gov\.cn/.test(l)).length >= 3) break;
  }

  const candidates = links.filter((link) => {
    try {
      return /(^|\.)gov\.cn$/.test(new URL(link).hostname);
    } catch {
      return false;
    }
  });

  for (const link of candidates.slice(0, 4)) {
    try {
      const page = await getText({ name: "政策原文", url: link, headers: BROWSER_UA }).catch(() =>
        fetch(`https://r.jina.ai/${link}`, { signal: AbortSignal.timeout(45000) }).then((r) => r.text()),
      );
      if (!page.includes("最低工资")) continue;
      if (tier1 && !page.replace(/[,\s]/g, "").includes(String(tier1))) continue;
      const no = page.match(/([\u4e00-\u9fa5]{1,8}〔\d{4}〕\d+号)/)?.[1] || null;
      return { url: link, policyNo: no };
    } catch {
      /* 换下一个候选 */
    }
  }
  return null;
}

async function apiGet(path) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: HEADERS });
  if (!res.ok) throw new Error(`查询失败 HTTP ${res.status}：${await res.text()}`);
  return res.json();
}

async function apiUpsert(table, rows) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: "POST",
    headers: { ...HEADERS, Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`写入 ${table} 失败 HTTP ${res.status}：${await res.text()}`);
}

const fmt = (r) => `${r.effective_date}｜${[r.tier1, r.tier2, r.tier3, r.tier4].filter((v) => v != null).join("/")}`;
const same = (a, b) =>
  a &&
  String(a.effective_date).slice(0, 10) === b.effective_date &&
  a.tier1 === b.tier1 &&
  (a.tier2 ?? null) === (b.tier2 ?? null) &&
  (a.tier3 ?? null) === (b.tier3 ?? null) &&
  (a.tier4 ?? null) === (b.tier4 ?? null);

// 批量补齐缺失的政策原文链接（一次性任务，可在 Actions 里手动触发）
async function fillMissingLinks() {
  const rows = await apiGet(
    "min_wages?select=province,tier1,effective_date,policy_url&order=effective_date.desc",
  );
  const missing = rows.filter((r) => !r.policy_url);
  console.log(`待补齐政策链接：${missing.length} / ${rows.length} 个地区`);

  const found = [];
  const failed = [];

  for (const row of missing) {
    try {
      const hit = await searchPolicy(row.province, row.tier1);
      if (hit) {
        found.push({ province: row.province, url: hit.url, no: hit.policyNo });
        console.log(`✓ ${row.province}：${hit.url}${hit.policyNo ? `（${hit.policyNo}）` : ""}`);
        if (!DRY_RUN) {
          await apiUpsert("min_wages", [
            { province: row.province, policy_url: hit.url, policy_no: hit.policyNo, updated_at: new Date().toISOString() },
          ]);
        }
      } else {
        failed.push(row.province);
        console.warn(`✗ ${row.province}：未找到可验证的 gov.cn 原文`);
      }
    } catch (err) {
      failed.push(row.province);
      console.warn(`✗ ${row.province}：${err.message}`);
    }
    await sleep(2500); // 避免触发搜索频控
  }

  console.log(`\n补齐结果：成功 ${found.length}，失败 ${failed.length}`);
  if (failed.length) console.log(`仍需人工处理：${failed.join("、")}`);
}

async function main() {
  if (!SUPABASE_URL || !SUPABASE_KEY) fail("缺少 SUPABASE_URL 或 SUPABASE_ANON_KEY");
  if (FILL_LINKS) {
    await fillMissingLinks();
    return;
  }

  console.log(`数据源：${SOURCE_URL}`);
  const { rows: parsed, publishDate, route } = await fetchAndParse();
  console.log(`解析成功：${parsed.length} 条，数据源版本 ${publishDate || "未知"}（通道 ${route}）`);

  const existing = await apiGet("min_wages?select=province,effective_date,tier1,tier2,tier3,tier4,region,gov_url");
  const prevMap = new Map(existing.map((r) => [r.province, r]));

  const changed = [];
  const upserts = [];
  for (const item of parsed) {
    const prev = prevMap.get(item.province);
    // 执行时间或任一档金额变化，都视为一次新的政策调整
    const changedByValue =
      !prev ||
      String(prev.effective_date).slice(0, 10) !== item.effective_date ||
      prev.tier1 !== item.tier1 ||
      (prev.tier2 ?? null) !== (item.tier2 ?? null) ||
      (prev.tier3 ?? null) !== (item.tier3 ?? null) ||
      (prev.tier4 ?? null) !== (item.tier4 ?? null);

    // 标准变了 → 旧政策原文作废，重新找这一轮的权威文件
    let policy = null;
    if (changedByValue) {
      try {
        policy = await searchPolicy(item.province, item.tier1);
        console.log(
          policy
            ? `  ↳ ${item.province} 政策原文：${policy.url}${policy.policyNo ? `（${policy.policyNo}）` : ""}`
            : `  ↳ ${item.province} 未自动找到政策原文，需人工补充`,
        );
      } catch (e) {
        console.warn(`  ↳ ${item.province} 政策链接检索失败：${e.message}`);
      }
    }

    const next = {
      ...item,
      region: prev?.region || REGION[item.province] || "其他",
      gov_url: prev?.gov_url ?? null,
      updated_at: new Date().toISOString(),
    };
    if (changedByValue) {
      next.policy_url = policy?.url || null;
      next.policy_no = policy?.policyNo || null;
    }
    if (!same(prev, next)) {
      changed.push(`${item.province}：${prev ? fmt(prev) : "新增"} → ${fmt(next)}`);
      upserts.push(next);
    }
  }

  const summary = changed.length ? `更新 ${changed.length} 地：${changed.map((c) => c.split("：")[0]).join("、")}` : "数据与数据源一致，无变化";
  console.log(summary);
  changed.forEach((c) => console.log(`  · ${c}`));

  if (DRY_RUN) return console.log("（dry-run，未写库）");

  if (upserts.length) {
    await apiUpsert("min_wages", upserts);
    console.log(`已写入 ${upserts.length} 条`);
  }

  const meta = await apiGet("sync_meta?select=publish_date&id=eq.1");
  await apiUpsert("sync_meta", [
    {
      id: 1,
      publish_date: publishDate || meta[0]?.publish_date || null,
      last_synced_at: new Date().toISOString(),
      source_name: "人社通（m12333.cn）",
      source_url: SOURCE_URL,
      record_count: parsed.length,
      diff_summary: summary,
    },
  ]);
  console.log("✓ 同步完成");
}

const isDirectRun = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isDirectRun) main().catch((e) => fail(e.stack || e.message));
