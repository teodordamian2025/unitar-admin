// ==================================================================
// CALEA: app/api/rapoarte/cashflow-monthly/route.ts
// DATA: 01.05.2026 (Faza 1 mobil) — ACTUALIZAT 13.11.2026
// DESCRIERE: Date cashflow pe perioadă (lunar sau zilnic): facturi emise,
//            încasări (intrări), plăți (ieșiri). Folosit de graficul
//            "Cashflow" pe /admin (desktop) și /admin/mobil.
//
// QUERY PARAMS (toate opționale):
//   start=YYYY-MM-DD   (default: prima zi a lunii de acum 11 luni)
//   end=YYYY-MM-DD     (default: azi)
//   granularity=auto|month|day  (auto: zilnic dacă perioada ≤ 62 zile)
//
// SURSĂ FACTURI EMISE (13.11.2026):
//   - FacturiEmiseANAF_v2 = TOATE facturile emise de societate în SPV
//     (din aplicație + externe, ex. FGO). Excludem cele respinse (EROARE);
//     stornările au valoare negativă și se scad.
//   - Pentru zilele dinaintea primei facturi sincronizate din ANAF folosim
//     FacturiGenerate (doar facturile emise din aplicație), ca să nu avem
//     luni goale în istoricul vechi.
//
// IMPORTANT: force-dynamic — altfel Next cache-uiește răspunsul la build
// și graficul rămâne înghețat la data ultimului deploy.
// ==================================================================

import { NextRequest, NextResponse } from 'next/server';
import { BigQuery } from '@google-cloud/bigquery';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT_ID || 'hale-mode-464009-i6';
const DATASET = 'PanouControlUnitar';

const useV2Tables = process.env.BIGQUERY_USE_V2_TABLES === 'true';
const tableSuffix = useV2Tables ? '_v2' : '';

const TABLE_FACTURI_GENERATE = `\`${PROJECT_ID}.${DATASET}.FacturiGenerate${tableSuffix}\``;
const TABLE_FACTURI_ANAF = `\`${PROJECT_ID}.${DATASET}.FacturiEmiseANAF_v2\``;
const TABLE_TRANZACTII = `\`${PROJECT_ID}.${DATASET}.TranzactiiBancare${tableSuffix}\``;

const bigquery = new BigQuery({
  projectId: PROJECT_ID,
  credentials: {
    client_email: process.env.GOOGLE_CLOUD_CLIENT_EMAIL,
    private_key: process.env.GOOGLE_CLOUD_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    client_id: process.env.GOOGLE_CLOUD_CLIENT_ID,
  },
});

interface CashflowRow {
  /** YYYY-MM (lunar) sau YYYY-MM-DD (zilnic) */
  period: string;
  /** Păstrat pentru compatibilitate cu consumatorii vechi (= period) */
  year_month: string;
  facturi_emise: number;
  facturi_emise_extern: number;
  incasari: number;
  plati: number;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function toISODate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function defaultRange(): { start: string; end: string } {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth() - 11, 1);
  return { start: toISODate(start), end: toISODate(now) };
}

export async function GET(request: NextRequest) {
  try {
    const sp = request.nextUrl.searchParams;
    const def = defaultRange();
    let start = sp.get('start') || def.start;
    let end = sp.get('end') || def.end;

    if (!DATE_RE.test(start) || !DATE_RE.test(end)) {
      return NextResponse.json(
        { success: false, error: 'Parametrii start/end trebuie să fie YYYY-MM-DD' },
        { status: 400 }
      );
    }
    if (start > end) [start, end] = [end, start];

    const days = Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1;
    if (days > 366 * 5) {
      return NextResponse.json(
        { success: false, error: 'Perioada maximă este de 5 ani' },
        { status: 400 }
      );
    }

    const granParam = sp.get('granularity') || 'auto';
    const granularity: 'day' | 'month' =
      granParam === 'day' ? 'day' : granParam === 'month' ? 'month' : days <= 62 ? 'day' : 'month';

    const fmt = granularity === 'day' ? '%Y-%m-%d' : '%Y-%m';
    const bucket = (col: string) =>
      granularity === 'day' ? `FORMAT_DATE('${fmt}', ${col})` : `FORMAT_DATE('${fmt}', DATE_TRUNC(${col}, MONTH))`;
    const calendarArray =
      granularity === 'day'
        ? `GENERATE_DATE_ARRAY(DATE(@start), DATE(@end), INTERVAL 1 DAY)`
        : `GENERATE_DATE_ARRAY(DATE_TRUNC(DATE(@start), MONTH), DATE_TRUNC(DATE(@end), MONTH), INTERVAL 1 MONTH)`;

    const query = `
      WITH calendar AS (
        SELECT FORMAT_DATE('${fmt}', d) AS period
        FROM UNNEST(${calendarArray}) AS d
      ),
      anaf_start AS (
        -- Prima zi pentru care avem facturi sincronizate din SPV
        SELECT MIN(data_factura) AS min_data
        FROM ${TABLE_FACTURI_ANAF}
        WHERE activ = TRUE
      ),
      facturi_anaf AS (
        SELECT
          ${bucket('data_factura')} AS period,
          SUM(COALESCE(valoare_ron, valoare_totala, 0)) AS total,
          SUM(IF(trimisa_de = 'Extern', COALESCE(valoare_ron, valoare_totala, 0), 0)) AS extern
        FROM ${TABLE_FACTURI_ANAF}
        WHERE activ = TRUE
          AND COALESCE(status_anaf, '') != 'EROARE'
          AND data_factura BETWEEN DATE(@start) AND DATE(@end)
        GROUP BY period
      ),
      facturi_app_vechi AS (
        -- Fallback pentru perioada dinaintea sincronizării ANAF
        SELECT
          ${bucket('fg.data_factura')} AS period,
          SUM(COALESCE(fg.total, 0)) AS total
        FROM ${TABLE_FACTURI_GENERATE} fg
        CROSS JOIN anaf_start a
        WHERE fg.data_factura BETWEEN DATE(@start) AND DATE(@end)
          AND COALESCE(fg.status, '') != 'anulata'
          AND (a.min_data IS NULL OR fg.data_factura < a.min_data)
        GROUP BY period
      ),
      tranzactii AS (
        SELECT
          ${bucket('data_procesare')} AS period,
          SUM(CASE WHEN directie = 'intrare' THEN suma ELSE 0 END) AS incasari,
          SUM(CASE WHEN directie = 'iesire' THEN ABS(suma) ELSE 0 END) AS plati
        FROM ${TABLE_TRANZACTII}
        WHERE data_procesare BETWEEN DATE(@start) AND DATE(@end)
        GROUP BY period
      )
      SELECT
        c.period,
        COALESCE(fa.total, 0) + COALESCE(fv.total, 0) AS facturi_emise,
        COALESCE(fa.extern, 0) AS facturi_emise_extern,
        COALESCE(t.incasari, 0) AS incasari,
        COALESCE(t.plati, 0) AS plati
      FROM calendar c
      LEFT JOIN facturi_anaf fa ON fa.period = c.period
      LEFT JOIN facturi_app_vechi fv ON fv.period = c.period
      LEFT JOIN tranzactii t ON t.period = c.period
      ORDER BY c.period ASC
    `;

    const [rows] = await bigquery.query({
      query,
      params: { start, end },
      location: 'EU',
    });

    const data: CashflowRow[] = rows.map((row: any) => ({
      period: row.period,
      year_month: row.period,
      facturi_emise: Number(row.facturi_emise) || 0,
      facturi_emise_extern: Number(row.facturi_emise_extern) || 0,
      incasari: Number(row.incasari) || 0,
      plati: Number(row.plati) || 0,
    }));

    const totals = data.reduce(
      (acc, r) => {
        acc.facturi_emise += r.facturi_emise;
        acc.facturi_emise_extern += r.facturi_emise_extern;
        acc.incasari += r.incasari;
        acc.plati += r.plati;
        return acc;
      },
      { facturi_emise: 0, facturi_emise_extern: 0, incasari: 0, plati: 0 }
    );

    return NextResponse.json(
      {
        success: true,
        data,
        totals: { ...totals, net: totals.incasari - totals.plati },
        range: { start, end, granularity },
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('Eroare cashflow-monthly:', error);
    return NextResponse.json(
      {
        success: false,
        error: 'Eroare la încărcarea datelor cashflow',
        details: error instanceof Error ? error.message : 'Eroare necunoscută',
      },
      { status: 500 }
    );
  }
}
