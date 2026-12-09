// ==================================================================
// CALEA: app/api/iapp/retry-failed/route.ts
// DESCRIERE: Reîncercare automată pentru facturile respinse de iapp.ro.
//
//   GET  - rulat de Vercel Cron (vezi vercel.json, la fiecare 10 minute).
//          Găsește facturile al căror ultim răspuns iapp.ro a fost eroare și
//          le retrimite cu backoff (5m, 15m, 30m, 1h, 3h) când respingerea e
//          temporară (iapp "WAITING" - CIF în verificare, erori de rețea). După 6
//          eșecuri, sau imediat la o eroare de date (iapp "ERROR"), renunță,
//          marchează factura și notifică adminii (clopoțel + email).
//          GET ?dry=1 doar listează candidații, fără să trimită nimic.
//   POST - { factura_id } retrimite imediat o factură (manual / debug).
//
//   Ambele cer header Authorization: Bearer CRON_SECRET (Vercel Cron îl
//   trimite automat când variabila CRON_SECRET e setată în proiect).
//
// Înlocuiește varianta veche (09.12.2026) bazată pe GitHub Actions
// repository_dispatch, care nu rula (GITHUB_TOKEN / minute Actions) și care
// oricum nu vedea respingerile (iapp.ro răspunde HTTP 200 + status ERROR).
// ==================================================================

import { NextRequest, NextResponse } from 'next/server';
import { BigQuery } from '@google-cloud/bigquery';
import crypto from 'crypto';
import { emitFacturaIapp, iappStareSql, IAPP_SYNC_NUMERE_SQL, nrNormSql } from '@/lib/iapp-emit';
import { sendEmail } from '@/lib/notifications/send-email';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT_ID || 'hale-mode-464009-i6';
const DATASET = 'PanouControlUnitar';

// Așteptare după al N-lea eșec înainte de următoarea încercare (minute)
const RETRY_DELAYS_MIN = [5, 15, 30, 60, 180];
// După atâtea eșecuri renunțăm și notificăm adminii
const MAX_ESECURI = RETRY_DELAYS_MIN.length + 1;
// Reîncercăm doar facturi a căror primă eroare e mai nouă de atât
const WINDOW_DAYS = 30;
// Câte facturi procesăm maxim într-o rulare
const MAX_PER_RUN = 10;

const bigquery = new BigQuery({
  projectId: PROJECT_ID,
  credentials: {
    client_email: process.env.GOOGLE_CLOUD_CLIENT_EMAIL,
    private_key: process.env.GOOGLE_CLOUD_PRIVATE_KEY?.replace(/\\n/g, '\n'),
  },
});

function isAuthorized(request: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET;
  return !!cronSecret && request.headers.get('Authorization') === `Bearer ${cronSecret}`;
}

function tsValue(v: any): string | null {
  if (!v) return null;
  return typeof v === 'string' ? v : (v.value ?? String(v));
}

function numarComplet(row: any): string {
  return row.serie ? `${row.serie}-${row.numar}` : String(row.numar || row.factura_id);
}

// ==================================================================
// GET: rulare cron
// ==================================================================
export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) {
    console.error('❌ [iapp-retry] Unauthorized request');
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  const started = Date.now();
  const url = new URL(request.url);
  const baseUrl = url.origin;
  // ?dry=1 → doar listează ce ar face, fără să trimită nimic
  const dryRun = url.searchParams.get('dry') === '1';

  try {
    const query = `
      WITH stare AS (${iappStareSql(WINDOW_DAYS + 15)}),
      sync_anaf AS (${IAPP_SYNC_NUMERE_SQL})
      SELECT
        s.factura_id, s.esecuri, s.prima_eroare, s.ultima_incercare, s.ultima_eroare, s.tip_factura, s.ultimul_rezultat,
        fg.serie, fg.numar, fg.client_nume, fg.client_cui, fg.total, fg.data_factura
      FROM stare s
      JOIN \`${PROJECT_ID}.${DATASET}.FacturiGenerate_v2\` fg ON fg.id = s.factura_id
      WHERE NOT s.are_succes
        AND NOT s.renuntat
        AND s.esecuri > 0
        AND s.tip_factura = 'fiscala'
        AND fg.stornata_de_factura_id IS NULL
        AND s.prima_eroare >= TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL ${WINDOW_DAYS} DAY)
        -- Siguranță anti-duplicat: dacă factura apare deja în lista e-Factura
        -- sincronizată din iapp.ro, înseamnă că a fost emisă (ex. manual din iapp)
        AND NOT EXISTS (SELECT 1 FROM sync_anaf sa WHERE fg.numar IS NOT NULL AND sa.nr_norm = ${nrNormSql('fg')})
      ORDER BY s.prima_eroare
    `;

    const [rows] = await bigquery.query({ query, location: 'EU' });
    const now = Date.now();

    const stats = { candidate: rows.length, reincercate: 0, reusite: 0, esuate: 0, abandonate: 0, in_asteptare: 0 };
    const detalii: any[] = [];
    let procesate = 0;

    if (dryRun) {
      return NextResponse.json({
        success: true,
        dry_run: true,
        candidate: rows.map((r: any) => ({
          factura: numarComplet(r),
          factura_id: r.factura_id,
          client: r.client_nume,
          esecuri: Number(r.esecuri) || 0,
          ultima_incercare: tsValue(r.ultima_incercare),
          ultima_eroare: r.ultima_eroare,
          tip: r.ultimul_rezultat,
          actiune: r.ultimul_rezultat === 'definitiva'
            ? 'notificare admini (eroare de date, nu se reîncearcă)'
            : (Number(r.esecuri) || 0) >= MAX_ESECURI ? 'abandonare + notificare' : 'retrimitere (când expiră backoff-ul)'
        }))
      });
    }

    for (const row of rows) {
      const esecuri = Number(row.esecuri) || 0;
      const nr = numarComplet(row);

      // Eroare de date (status ERROR) sau prea multe eșecuri → nu mai reîncercăm,
      // anunțăm adminii (o singură dată - marcajul 'renuntat' oprește repetarea)
      if (row.ultimul_rezultat === 'definitiva' || esecuri >= MAX_ESECURI) {
        const motiv = row.ultimul_rezultat === 'definitiva' ? 'definitiva' : 'epuizat';
        await markAbandoned(row);
        await notifyAdmins(baseUrl, row, esecuri, motiv);
        stats.abandonate++;
        detalii.push({ factura: nr, actiune: 'abandonata', motiv, esecuri, eroare: row.ultima_eroare });
        continue;
      }

      const lastAttempt = new Date(tsValue(row.ultima_incercare) || 0).getTime();
      const delayMin = RETRY_DELAYS_MIN[Math.min(esecuri, RETRY_DELAYS_MIN.length) - 1];
      if (now - lastAttempt < delayMin * 60 * 1000) {
        stats.in_asteptare++;
        continue;
      }

      if (procesate >= MAX_PER_RUN || Date.now() - started > 240_000) {
        stats.in_asteptare++;
        continue;
      }
      procesate++;
      stats.reincercate++;

      try {
        const result = await emitFacturaIapp({
          factura_id: row.factura_id,
          tip_factura: 'fiscala',
          creat_de: 'retry-cron',
          attempt: esecuri + 1
        });

        if (result.success) {
          stats.reusite++;
          detalii.push({ factura: nr, actiune: 'retrimisa_ok', incercarea: esecuri + 1 });
        } else {
          stats.esuate++;
          detalii.push({ factura: nr, actiune: 'retrimisa_esec', incercarea: esecuri + 1, eroare: result.error });
          // Eroare de date sau ultima încercare permisă → renunțăm acum, nu la rularea următoare
          const definitiva = result.parsed?.tip_eroare === 'definitiva';
          if (result.parsed && (definitiva || esecuri + 1 >= MAX_ESECURI)) {
            await markAbandoned({ ...row, ultima_eroare: result.error });
            await notifyAdmins(baseUrl, { ...row, ultima_eroare: result.error }, esecuri + 1, definitiva ? 'definitiva' : 'epuizat');
            stats.abandonate++;
          }
        }
      } catch (err) {
        stats.esuate++;
        console.error(`❌ [iapp-retry] Eroare la retrimitere ${nr}:`, err);
        detalii.push({ factura: nr, actiune: 'exceptie', eroare: err instanceof Error ? err.message : String(err) });
      }
    }

    console.log('✅ [iapp-retry] Cron terminat:', JSON.stringify(stats));
    return NextResponse.json({ success: true, stats, detalii, durata_ms: Date.now() - started });

  } catch (error) {
    console.error('❌ [iapp-retry] Cron error:', error);
    return NextResponse.json({
      success: false,
      error: 'Retry cron failed',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}

// ==================================================================
// POST: retrimite imediat o factură (manual)
// ==================================================================
export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const { factura_id } = await request.json();
    if (!factura_id) {
      return NextResponse.json({ success: false, error: 'Missing factura_id' }, { status: 400 });
    }

    const result = await emitFacturaIapp({ factura_id, tip_factura: 'fiscala', creat_de: 'retry-manual' });
    return NextResponse.json({
      success: result.success,
      factura_id,
      error: result.error,
      iapp_id_factura: result.parsed?.id_factura || null
    }, { status: result.success ? 200 : result.httpStatus });

  } catch (error) {
    console.error('❌ [iapp-retry] Error:', error);
    return NextResponse.json({
      success: false,
      error: 'Failed to process retry',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}

// ==================================================================
// HELPER: marchează în log că retry-ul automat a renunțat
// (INSERT, nu UPDATE, ca să evităm problemele cu streaming buffer)
// ==================================================================
async function markAbandoned(row: any): Promise<void> {
  const now = new Date().toISOString();
  try {
    await bigquery.dataset(DATASET).table('IappFacturiEmise_v2').insert([{
      id: crypto.randomUUID(),
      factura_id: row.factura_id,
      tip_factura: 'fiscala',
      client_cif: row.client_cui || 'N/A',
      client_nume: row.client_nume || 'N/A',
      valoare_totala: Number(row.total || 0),
      status: 'renuntat',
      efactura_mesaj_eroare: row.ultima_eroare || null,
      data_emitere: tsValue(row.data_factura) || now.split('T')[0],
      data_transmitere: now,
      data_actualizare: now,
      creat_de: 'retry-cron'
    }]);
  } catch (error: any) {
    console.error('❌ [iapp-retry] Nu s-a putut marca factura ca abandonată:', JSON.stringify(error?.errors || error?.message || error));
  }
}

// ==================================================================
// HELPER: notifică adminii (clopoțel + email)
// ==================================================================
async function notifyAdmins(
  baseUrl: string,
  row: any,
  esecuri: number,
  motiv: 'definitiva' | 'epuizat'
): Promise<void> {
  const nr = numarComplet(row);
  const explicatie = motiv === 'definitiva'
    ? 'iapp.ro a refuzat factura din cauza datelor (reîncercarea automată nu ajută). Corectați datele și retrimiteți.'
    : `iapp.ro a refuzat factura de ${esecuri} ori la rând, inclusiv la reîncercările automate.`;
  try {
    const [admins] = await bigquery.query({
      query: `
        SELECT uid, COALESCE(email_comunicare, email) AS email
        FROM \`${PROJECT_ID}.${DATASET}.Utilizatori_v2\`
        WHERE rol = 'admin' AND activ = TRUE
      `,
      location: 'EU'
    });
    if (admins.length === 0) return;

    const linkRelativ = `/admin/rapoarte/facturi?search=${encodeURIComponent(nr)}`;
    const context = {
      factura_id: row.factura_id,
      numar_factura: nr,
      client_nume: row.client_nume,
      client_cui: row.client_cui,
      retry_count: esecuri,
      ultima_eroare: `${row.ultima_eroare || 'Necunoscută'} — ${explicatie}`,
      link_detalii: linkRelativ,
      link_actiune: `${baseUrl}${linkRelativ}`
    };

    // 1. Sistemul de notificări (respectă setările din /admin/setari/notificari)
    let trimis = false;
    try {
      const res = await fetch(`${baseUrl}/api/notifications/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tip_notificare: 'factura_iapp_esuat',
          user_id: admins.map((a: any) => a.uid),
          context,
          prioritate: 'critical',
          force_email: true
        })
      });
      trimis = res.ok;
      if (!res.ok) {
        console.warn(`⚠️ [iapp-retry] /api/notifications/send a răspuns ${res.status}: ${await res.text()}`);
      }
    } catch (err) {
      console.warn('⚠️ [iapp-retry] /api/notifications/send indisponibil:', err);
    }

    // 2. Fallback: email direct (ex. dacă tipul factura_iapp_esuat nu e configurat în BigQuery)
    if (!trimis) {
      const emails = admins.map((a: any) => a.email).filter(Boolean);
      if (emails.length > 0) {
        await sendEmail({
          to: emails,
          subject: `⚠️ Factura ${nr} NU a fost trimisă la e-Factura (iapp.ro)`,
          text:
            `Factura ${nr} pentru ${row.client_nume || '-'} (${row.client_cui || '-'}) NU a fost transmisă la e-Factura.\n\n` +
            `Eroare iapp.ro: ${context.ultima_eroare}\n\n` +
            `Retrimite manual din aplicație: ${context.link_actiune}`,
          html:
            `<p>Factura <strong>${nr}</strong> pentru <strong>${row.client_nume || '-'}</strong> (${row.client_cui || '-'}) ` +
            `<strong>nu a fost transmisă la e-Factura</strong>.</p>` +
            `<p><strong>Eroare iapp.ro:</strong> ${String(context.ultima_eroare).replace(/</g, '&lt;')}</p>` +
            `<p><a href="${context.link_actiune}">Deschide factura și retrimite manual</a></p>`
        });
      }
    }
  } catch (error) {
    console.error('❌ [iapp-retry] Eroare la notificarea adminilor:', error);
  }
}
