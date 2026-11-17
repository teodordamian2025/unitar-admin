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
//   storno_la_original=1|0  (default 1: stornarea e numărată la data facturii
//                            pe care o anulează, nu la data ei — vezi perechi_storno)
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

    // Stornări: implicit le atribuim datei facturii pe care o anulează, ca o factură
    // emisă greșit într-o lună și stornată în luna următoare să nu distorsioneze graficul.
    const stornoLaOriginal = sp.get('storno_la_original') !== '0';

    // CTE-uri comune (query principal + lista stornărilor ajustate)
    const baseCtes = `
      anaf AS (
        SELECT
          id, cif_client, serie_numar, data_factura, trimisa_de, storno_pentru_factura_id,
          COALESCE(valoare_ron, valoare_totala, 0) AS val,
          REGEXP_REPLACE(UPPER(COALESCE(serie_numar, '')), r'[^A-Z0-9]', '') AS ns
        FROM ${TABLE_FACTURI_ANAF}
        WHERE activ = TRUE
          AND COALESCE(status_anaf, '') != 'EROARE'
      ),
      candidati_storno AS (
        -- Pentru fiecare stornare (valoare negativă) căutăm factura originală:
        --   3 = legătură explicită storno_pentru_factura_id
        --   2 = aceeași serie fără sufixul S (ex. "F 645S" -> "F645"), același client
        --   1 = același client, valoare exact opusă (acceptat doar dacă e candidat unic)
        SELECT
          s.id AS storno_id,
          s.serie_numar AS serie_storno,
          s.data_factura AS data_storno,
          s.val AS valoare_storno,
          o.serie_numar AS serie_originala,
          o.data_factura AS data_originala,
          CASE
            WHEN s.storno_pentru_factura_id = o.id THEN 3
            WHEN s.ns != '' AND REGEXP_REPLACE(s.ns, r'S$', '') = o.ns THEN 2
            ELSE 1
          END AS prioritate
        FROM anaf s
        JOIN anaf o
          ON s.val < 0 AND o.val > 0 AND o.id != s.id
          AND o.data_factura <= s.data_factura
          AND (
            s.storno_pentru_factura_id = o.id
            OR (
              s.cif_client = o.cif_client
              AND (
                (s.ns != '' AND REGEXP_REPLACE(s.ns, r'S$', '') = o.ns)
                OR ABS(s.val + o.val) < 0.01
              )
            )
          )
      ),
      perechi_storno AS (
        SELECT * EXCEPT (rn, n_p)
        FROM (
          SELECT
            c.*,
            ROW_NUMBER() OVER (PARTITION BY storno_id ORDER BY prioritate DESC, data_originala DESC) AS rn,
            COUNT(*) OVER (PARTITION BY storno_id, prioritate) AS n_p
          FROM candidati_storno c
        )
        WHERE rn = 1 AND (prioritate >= 2 OR n_p = 1)
      ),
      anaf_efectiv AS (
        SELECT
          a.*,
          IF(@storno_la_original AND p.data_originala IS NOT NULL, p.data_originala, a.data_factura) AS data_efectiva
        FROM anaf a
        LEFT JOIN perechi_storno p ON p.storno_id = a.id
      )
    `;

    const query = `
      WITH ${baseCtes},
      calendar AS (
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
          ${bucket('data_efectiva')} AS period,
          SUM(val) AS total,
          SUM(IF(trimisa_de = 'Extern', val, 0)) AS extern
        FROM anaf_efectiv
        WHERE data_efectiva BETWEEN DATE(@start) AND DATE(@end)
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

    // Stornările care cad în alt interval (lună/zi) decât factura originală și ating perioada
    const stornariQuery = `
      WITH ${baseCtes}
      SELECT serie_storno, data_storno, valoare_storno, serie_originala, data_originala
      FROM perechi_storno
      WHERE ${bucket('data_storno')} != ${bucket('data_originala')}
        AND (
          data_storno BETWEEN DATE(@start) AND DATE(@end)
          OR data_originala BETWEEN DATE(@start) AND DATE(@end)
        )
      ORDER BY data_storno DESC
    `;

    const params = { start, end, storno_la_original: stornoLaOriginal };
    const [[rows], [stornariRows]] = await Promise.all([
      bigquery.query({ query, params, location: 'EU' }),
      bigquery.query({ query: stornariQuery, params, location: 'EU' }),
    ]);

    const bqDate = (v: any): string | null => (v == null ? null : typeof v === 'string' ? v : v.value ?? String(v));
    const stornari_perechi = (stornariRows as any[]).map((r) => ({
      serie_storno: r.serie_storno,
      data_storno: bqDate(r.data_storno),
      valoare_storno: Number(r.valoare_storno) || 0,
      serie_originala: r.serie_originala,
      data_originala: bqDate(r.data_originala),
    }));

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
        storno_la_original: stornoLaOriginal,
        stornari_perechi,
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
