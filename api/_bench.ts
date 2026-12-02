// Public benchmarks for the "beat the bank" comparison, read live from official sources.
export type Benchmarks = { tbill?: { rate: number; date: string }; savings?: { rate: number } };

export function parseFdicSavings(html: string): number | undefined {
  const m = html.match(/Savings<\/td>\s*<td[^>]*>\s*([0-9]+\.[0-9]+)/i);
  return m ? Number(m[1]) : undefined;
}

export async function loadBenchmarks(): Promise<Benchmarks> {
  const out: Benchmarks = {};
  await Promise.all([
    fetch("https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/avg_interest_rates?filter=security_desc:eq:Treasury%20Bills&sort=-record_date&page%5Bsize%5D=1", { signal: AbortSignal.timeout(10_000) })
      .then((r) => r.json())
      .then((j) => {
        const d = j?.data?.[0];
        if (d) out.tbill = { rate: Number(d.avg_interest_rate_amt), date: d.record_date };
      })
      .catch(() => {}),
    fetch("https://www.fdic.gov/national-rates-and-rate-caps", { headers: { "user-agent": "Mozilla/5.0 (compatible; Equinox)" }, signal: AbortSignal.timeout(10_000) })
      .then((r) => r.text())
      .then((t) => {
        const rate = parseFdicSavings(t);
        if (rate !== undefined) out.savings = { rate };
      })
      .catch(() => {}),
  ]);
  return out;
}
