// ==================================================================
// CALEA: lib/iapp-emit.ts
// DESCRIERE: Logica comună de emitere factură prin iapp.ro (folosită de
//            /api/iapp/emit-invoice și de cron-ul de retry Vercel).
//
// ⚠️ IMPORTANT (fix 09.12.2026): iapp.ro răspunde de regulă cu HTTP 200 chiar
// și când respinge factura, cu { status: "ERROR", message: "..." } în corp.
// Înainte verificam doar response.ok, așa că respingerile erau salvate ca
// "trimisa", utilizatorul vedea toast de succes și retry-ul nu pornea niciodată.
// ==================================================================

import { BigQuery } from '@google-cloud/bigquery';
import crypto from 'crypto';

const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT_ID || 'hale-mode-464009-i6';
const DATASET = 'PanouControlUnitar';

export const IAPP_LOG_TABLE = `\`${PROJECT_ID}.${DATASET}.IappFacturiEmise_v2\``;

const bigquery = new BigQuery({
  projectId: PROJECT_ID,
  credentials: {
    client_email: process.env.GOOGLE_CLOUD_CLIENT_EMAIL,
    private_key: process.env.GOOGLE_CLOUD_PRIVATE_KEY?.replace(/\\n/g, '\n'),
  },
});

// Răspunsuri iapp.ro observate în producție (IappFacturiEmise_v2, 12.2026):
//   status "SUCCESS"                → factură emisă (numărul e în data.numar / data.document.numar)
//   status "WAITING", error_code 101 → "CIF-ul a fost adăugat pentru verificare. Te rugăm să încerci
//                                      peste câteva minute." → TEMPORAR, se reîncearcă automat
//   status "ERROR"                   → validare (CUI/CNP greșit, firmă inactivă, număr existent...)
//                                      → DEFINITIV, reîncercarea nu ajută, trebuie corectat manual
//   fără status (ex. "Access denied by Imunify360 bot-protection"), HTTP 5xx, timeout → TEMPORAR
const IAPP_ERROR_STATUSES = ['ERROR', 'EROARE', 'FAIL', 'FAILED'];

export type IappTipEroare = 'temporara' | 'definitiva';

/**
 * SQL (corp de CTE) cu starea trimiterii la iapp.ro pentru fiecare factură,
 * agregată din log-ul IappFacturiEmise_v2. O linie per factura_id:
 *   are_succes        - a existat cel puțin o trimitere acceptată (status SUCCESS)
 *   renuntat          - ultimul rând e marcajul 'renuntat' (cron-ul a notificat adminii)
 *   esecuri           - încercări eșuate de la ultimul marcaj încoace
 *   ultimul_rezultat  - 'temporara' | 'definitiva' (ultima încercare eșuată)
 *   prima_eroare / ultima_incercare / ultima_eroare / tip_factura
 *
 * Rândurile vechi (dinainte de 09.12.2026) aveau mereu status='trimisa'; pentru ele
 * rezultatul se deduce din status-ul din response_json.
 */
export function iappStareSql(dataEmitereMinDays?: number): string {
  const partitionFilter = dataEmitereMinDays
    ? `WHERE data_emitere >= DATE_SUB(CURRENT_DATE(), INTERVAL ${Math.floor(dataEmitereMinDays)} DAY)`
    : '';
  const errorList = IAPP_ERROR_STATUSES.map(s => `'${s}'`).join(', ');
  return `
    SELECT
      factura_id,
      LOGICAL_OR(rezultat = 'ok') AS are_succes,
      IFNULL(MAX(ultim_marcaj) >= MAX(data_transmitere), FALSE) AS renuntat,
      COUNTIF(rezultat IN ('temporara', 'definitiva') AND data_transmitere > IFNULL(ultim_marcaj, TIMESTAMP '1970-01-01')) AS esecuri,
      MIN(IF(rezultat IN ('temporara', 'definitiva') AND data_transmitere > IFNULL(ultim_marcaj, TIMESTAMP '1970-01-01'), data_transmitere, NULL)) AS prima_eroare,
      MAX(data_transmitere) AS ultima_incercare,
      ARRAY_AGG(IF(rezultat IN ('temporara', 'definitiva'), rezultat, NULL) IGNORE NULLS ORDER BY data_transmitere DESC LIMIT 1)[SAFE_OFFSET(0)] AS ultimul_rezultat,
      ARRAY_AGG(IF(rezultat IN ('temporara', 'definitiva'), efactura_mesaj_eroare, NULL) IGNORE NULLS ORDER BY data_transmitere DESC LIMIT 1)[SAFE_OFFSET(0)] AS ultima_eroare,
      ARRAY_AGG(IF(rezultat = 'renuntat', NULL, IFNULL(tip_factura, 'fiscala')) IGNORE NULLS ORDER BY data_transmitere DESC LIMIT 1)[SAFE_OFFSET(0)] AS tip_factura
    FROM (
      SELECT
        *,
        MAX(IF(rezultat = 'renuntat', data_transmitere, NULL)) OVER (PARTITION BY factura_id) AS ultim_marcaj
      FROM (
        SELECT
          factura_id, data_transmitere, tip_factura,
          COALESCE(efactura_mesaj_eroare, JSON_VALUE(response_json, '$.message')) AS efactura_mesaj_eroare,
          CASE
            WHEN status = 'renuntat' THEN 'renuntat'
            WHEN status = 'respinsa' THEN 'definitiva'
            WHEN status = 'error' THEN 'temporara'
            WHEN UPPER(IFNULL(JSON_VALUE(response_json, '$.status'), '')) = 'SUCCESS' THEN 'ok'
            WHEN UPPER(IFNULL(JSON_VALUE(response_json, '$.status'), '')) IN (${errorList}) THEN 'definitiva'
            ELSE 'temporara'
          END AS rezultat
        FROM ${IAPP_LOG_TABLE}
        ${partitionFilter}
      )
    )
    GROUP BY factura_id
  `;
}

/**
 * SQL (corp de CTE): numerele de factură (normalizate, ex. "UPA1223") care apar în
 * sincronizarea e-Factura din iapp.ro (FacturiEmiseANAF_v2) => factura a ajuns la ANAF.
 */
export const IAPP_SYNC_NUMERE_SQL = `
  SELECT DISTINCT REGEXP_REPLACE(UPPER(serie_numar), r'[^A-Z0-9]', '') AS nr_norm
  FROM \`${PROJECT_ID}.${DATASET}.FacturiEmiseANAF_v2\`
  WHERE serie_numar IS NOT NULL
`;

/** Expresie SQL care normalizează serie+număr dintr-un alias de FacturiGenerate */
export function nrNormSql(alias: string): string {
  return `REGEXP_REPLACE(UPPER(CONCAT(IFNULL(${alias}.serie, ''), IFNULL(CAST(${alias}.numar AS STRING), ''))), r'[^A-Z0-9]', '')`;
}

export function decryptIappValue(encryptedValue: string): string {
  const key = process.env.IAPP_ENCRYPTION_KEY || process.env.ANAF_TOKEN_ENCRYPTION_KEY;
  if (!key || key.length !== 64) {
    throw new Error('Invalid encryption key');
  }

  const parts = encryptedValue.split(':');
  const iv = Buffer.from(parts[0], 'hex');
  const encryptedData = Buffer.from(parts[1], 'hex');
  const keyBuffer = Buffer.from(key, 'hex');
  const decipher = crypto.createDecipheriv('aes-256-cbc', keyBuffer, iv);
  const decrypted = Buffer.concat([decipher.update(encryptedData), decipher.final()]);
  return decrypted.toString('utf8');
}

// ==================================================================
// Interpretare răspuns iapp.ro
// ==================================================================
export interface IappEmitParsed {
  success: boolean;
  id_factura: string | null;
  serie: string | null;
  numar: string | null;
  efactura_upload_index: string | null;
  efactura_status: string | null;
  error: string | null;
  tip_eroare: IappTipEroare | null;
  error_code: string | null;
}

function pick(data: any, key: string): any {
  if (!data || typeof data !== 'object') return undefined;
  if (data[key] !== undefined && data[key] !== null && data[key] !== '') return data[key];
  const inner = data.data;
  if (inner && typeof inner === 'object' && inner[key] !== undefined && inner[key] !== null && inner[key] !== '') {
    return inner[key];
  }
  return undefined;
}

function toStr(value: any): string | null {
  if (value === undefined || value === null || value === '') return null;
  return String(value);
}

function errorText(value: any): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function parseIappEmitResponse(httpOk: boolean, httpStatus: number, data: any): IappEmitParsed {
  const bodyStatus = typeof data?.status === 'string' ? data.status.trim().toUpperCase() : '';
  // Succes DOAR cu status SUCCESS (toate cele ~270 de emiteri reușite din log îl au)
  const success = httpOk && bodyStatus === 'SUCCESS';
  const tip_eroare: IappTipEroare | null = success
    ? null
    : (IAPP_ERROR_STATUSES.includes(bodyStatus) ? 'definitiva' : 'temporara');

  const error = success
    ? null
    : errorText(data?.message) ||
      errorText(data?.error) ||
      errorText(data?.data?.message) ||
      errorText(data?.data?.error) ||
      (data?.error_code ? `Cod eroare iapp.ro: ${data.error_code}` : null) ||
      (data?.raw ? `Răspuns invalid iapp.ro: ${String(data.raw).slice(0, 300)}` : null) ||
      `HTTP ${httpStatus}${bodyStatus ? ` / ${bodyStatus}` : ''}`;

  return {
    success,
    id_factura: toStr(pick(data, 'id_factura')),
    serie: toStr(pick(data, 'seria') ?? pick(data, 'serie') ?? data?.data?.document?.seria),
    numar: toStr(pick(data, 'numar') ?? data?.data?.document?.numar),
    efactura_upload_index: toStr(pick(data, 'efactura_upload_index')),
    efactura_status: toStr(pick(data, 'efactura_status') ?? data?.data?.document?.status),
    error,
    tip_eroare,
    error_code: toStr(data?.error_code),
  };
}

// ==================================================================
// Emitere factură
// ==================================================================
export interface EmitFacturaIappOptions {
  factura_id: string;
  tip_factura?: 'fiscala' | 'proforma' | string;
  use_v2_api?: boolean;
  creat_de?: string; // 'system' (manual din UI) sau 'retry-cron'
  attempt?: number;  // numărul încercării (doar informativ în log)
}

export interface EmitFacturaIappResult {
  success: boolean;
  httpStatus: number;          // status HTTP de returnat de route
  error?: string;
  parsed?: IappEmitParsed;
  responseData?: any;
  logId?: string;
}

export async function emitFacturaIapp(opts: EmitFacturaIappOptions): Promise<EmitFacturaIappResult> {
  const { factura_id, tip_factura = 'fiscala', use_v2_api = true, creat_de = 'system', attempt = 1 } = opts;

  // 1. Configurare iapp.ro
  const configQuery = `
    SELECT cod_firma, parola_api, email_responsabil, serie_default,
           moneda_default, footer_intocmit_name, auto_transmite_efactura
    FROM \`${PROJECT_ID}.${DATASET}.IappConfig_v2\`
    WHERE activ = TRUE
    ORDER BY data_creare DESC
    LIMIT 1
  `;
  const [configRows] = await bigquery.query({ query: configQuery, location: 'EU' });

  if (configRows.length === 0) {
    console.error('❌ [iapp.ro] No configuration found in IappConfig_v2');
    return {
      success: false,
      httpStatus: 500,
      error: 'iapp.ro configuration not found. Please configure in settings.'
    };
  }

  const config = configRows[0];
  const codFirma = decryptIappValue(config.cod_firma);
  const parola = decryptIappValue(config.parola_api);

  // 2. Factura + client
  const facturaQuery = `
    SELECT
      f.*,
      c.tip_client,
      c.cnp,
      c.adresa as client_adresa,
      c.judet as client_judet,
      c.oras as client_oras,
      c.telefon as client_telefon,
      c.email as client_email,
      c.banca as client_banca,
      c.iban as client_iban,
      c.nr_reg_com as client_reg_com,
      c.tara as client_tara,
      c.ci_serie,
      c.ci_numar
    FROM \`${PROJECT_ID}.${DATASET}.FacturiGenerate_v2\` f
    LEFT JOIN \`${PROJECT_ID}.${DATASET}.Clienti_v2\` c ON f.client_id = c.id
    WHERE f.id = @factura_id
  `;
  const [facturaRows] = await bigquery.query({
    query: facturaQuery,
    params: { factura_id },
    location: 'EU'
  });

  if (facturaRows.length === 0) {
    console.error('❌ [iapp.ro] Invoice not found:', factura_id);
    return { success: false, httpStatus: 404, error: 'Invoice not found' };
  }

  const factura = facturaRows[0];

  // Număr factură: doar cifre, fără serie
  if (factura.numar) {
    const numarCurat = String(factura.numar).replace(/[^0-9]/g, '');
    if (numarCurat !== String(factura.numar)) {
      console.warn(`⚠️ [iapp.ro] Număr factură conține caractere non-numerice: "${factura.numar}" → curățat la "${numarCurat}"`);
    }
    factura.numar = numarCurat || null;
  }

  let dateComplete: any = {};
  try {
    dateComplete = JSON.parse(factura.date_complete_json || '{}');
  } catch {
    console.warn('⚠️ [iapp.ro] Nu s-a putut parsa date_complete_json');
  }
  const clientInfo: any = dateComplete.clientInfo || {};

  const client_nume = factura.client_nume || clientInfo.nume || clientInfo.denumire || 'N/A';
  const client_cui = factura.client_cui || clientInfo.cui || 'N/A';

  // 3. Linii factură
  let itemsRows: any[] = [];
  const linii = dateComplete.liniiFactura || dateComplete.linii_factura;
  if (Array.isArray(linii)) {
    // FIX BR-CO-10/BR-CO-15 ANAF: rotunjire per linie
    itemsRows = linii.map((linie: any) => {
      const pretRaw = linie.valoare_ron || linie.Valoare_RON || linie.pretUnitar || 0;
      const tvapercent = linie.cota_tva || linie.cotaTva || 19;
      const pretRounded = Math.round(pretRaw * 100) / 100;
      const tvavalueRounded = Math.round(pretRounded * (tvapercent / 100) * 100) / 100;
      return {
        title: linie.denumire || linie.Denumire_Etapa || 'Serviciu',
        descriere: linie.descriere || linie.Descriere || '',
        um: 'buc',
        cantitate: 1,
        pret: pretRounded,
        tvapercent,
        tvavalue: tvavalueRounded
      };
    });
  } else {
    const total = factura.total || factura.Valoare_Totala || 0;
    const subtotal = factura.subtotal || (total / 1.19) || 0;
    const pretRounded = Math.round(Number(subtotal) * 100) / 100;
    const tvavalueRounded = Math.round((Number(total) - Number(subtotal)) * 100) / 100;
    itemsRows = [{
      title: 'Servicii ' + client_nume,
      descriere: 'Factură generată automat',
      um: 'buc',
      cantitate: 1,
      pret: pretRounded,
      tvapercent: 19,
      tvavalue: tvavalueRounded
    }];
    console.log('⚠️ [iapp.ro] Folosit item fallback:', itemsRows[0]);
  }

  // Tip client (valori Clienti_v2.tip_client: "Fizic", "Juridic", "Juridic_TVA")
  const isPersoanaFizica = factura.tip_client === 'Fizic' ||
                           factura.tip_client === 'fizic' ||
                           factura.tip_client === 'persoana_fizica' ||
                           factura.tip_client === 'PF' ||
                           factura.tip_client === 'F' ||
                           !!factura.cnp;
  const useV2Api = !isPersoanaFizica && (use_v2_api !== false);

  const iappPayload: any = {
    email_responsabil: config.email_responsabil,
    data_start: factura.data_factura?.value || factura.data_factura || new Date().toISOString().split('T')[0],
    data_termen: '30',
    seria: config.serie_default || factura.serie || 'UPA',
    ...(factura.numar && { numar: factura.numar }),
    moneda: config.moneda_default || 'RON',
    footer: {
      intocmit_name: config.footer_intocmit_name || 'Administrator'
    },
    continut: itemsRows.map((item: any) => ({
      title: item.title,
      descriere: item.descriere || '',
      um: item.um,
      cantitate: String(item.cantitate),
      pret: String(item.pret),
      tvavalue: String(item.tvavalue),
      tvapercent: String(item.tvapercent)
    }))
  };

  if (isPersoanaFizica) {
    iappPayload.client = {
      type: 'F',
      name: client_nume,
      cif: factura.cnp || 'persoana_fizica',
      cnp: factura.cnp || '',
      telefon: factura.client_telefon || '',
      tara: factura.client_tara || 'Romania',
      judet: factura.client_judet || '',
      localitate: factura.client_oras || '',
      adresa: factura.client_adresa || '',
      email: factura.client_email || '',
      contact: client_nume,
      banca: factura.client_banca || '',
      iban: factura.client_iban || '',
      web: '',
      extra: factura.ci_serie && factura.ci_numar ? `CI: ${factura.ci_serie} ${factura.ci_numar}` : ''
    };
  } else if (useV2Api) {
    iappPayload.client = {
      type: 'J',
      cif: client_cui.replace('RO', '').trim()
    };
  } else {
    iappPayload.client = {
      type: 'J',
      cif: client_cui.replace('RO', '').trim(),
      name: client_nume,
      reg_com: factura.client_reg_com || clientInfo.reg_com || clientInfo.regCom || '',
      adresa: factura.client_adresa || clientInfo.adresa || '',
      tara: factura.client_tara || clientInfo.tara || 'RO',
      judet: factura.client_judet || clientInfo.judet || '',
      localitate: factura.client_oras || clientInfo.oras || '',
      telefon: factura.client_telefon || clientInfo.telefon || '',
      email: factura.client_email || clientInfo.email || '',
      banca: factura.client_banca || clientInfo.banca || '',
      iban: factura.client_iban || clientInfo.iban || ''
    };
  }

  // 4. Trimitere la iapp.ro
  const apiUrl = tip_factura === 'proforma'
    ? 'https://api.my.iapp.ro/emite/proforma' + (useV2Api ? '-v2' : '')
    : 'https://api.my.iapp.ro/emite/factura' + (useV2Api ? '-v2' : '');
  const authHeader = Buffer.from(`${codFirma}:${parola}`).toString('base64');

  console.log(`📡 [iapp.ro] ${creat_de} attempt=${attempt} → ${apiUrl} (factura ${factura_id})`);
  console.log(`📡 [iapp.ro] Payload:`, JSON.stringify(iappPayload, null, 2));

  let httpOk = false;
  let httpStatus = 0;
  let responseData: any;

  try {
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${authHeader}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify(iappPayload),
      signal: AbortSignal.timeout(45000)
    });

    httpOk = response.ok;
    httpStatus = response.status;
    const responseText = await response.text();
    try {
      responseData = JSON.parse(responseText);
    } catch {
      responseData = { raw: responseText };
    }
  } catch (fetchError) {
    // Eroare de rețea / timeout: o logăm ca eșec ca să fie preluată de retry
    const msg = fetchError instanceof Error ? fetchError.message : String(fetchError);
    console.error('❌ [iapp.ro] Network error calling iapp.ro:', msg);
    httpStatus = 502;
    responseData = { status: 'ERROR', message: `Eroare conexiune iapp.ro: ${msg}` };
  }

  const parsed = parseIappEmitResponse(httpOk, httpStatus, responseData);

  console.log(`📥 [iapp.ro] HTTP ${httpStatus} → ${parsed.success ? 'SUCCESS' : 'RESPINSĂ'}`, JSON.stringify(responseData, null, 2));

  // 5. Log în IappFacturiEmise_v2 (doar INSERT - fără UPDATE pe streaming buffer)
  const now = new Date().toISOString();
  const logId = crypto.randomUUID();
  const logRecord = [{
    id: logId,
    factura_id,
    iapp_id_factura: parsed.id_factura,
    iapp_serie: parsed.serie || config.serie_default || null,
    iapp_numar: parsed.numar,
    tip_factura,
    client_cif: client_cui,
    client_nume,
    valoare_totala: Number(factura.total || factura.Valoare_Totala || 0),
    moneda: config.moneda_default || 'RON',
    // 'trimisa' = emisă | 'error' = respingere temporară (cron-ul reîncearcă) | 'respinsa' = definitivă
    status: parsed.success ? 'trimisa' : (parsed.tip_eroare === 'definitiva' ? 'respinsa' : 'error'),
    efactura_upload_index: parsed.efactura_upload_index,
    efactura_status: parsed.efactura_status,
    efactura_mesaj_eroare: parsed.error,
    request_json: JSON.stringify(iappPayload),
    response_json: JSON.stringify(responseData),
    data_emitere: factura.data_factura?.value || factura.data_factura || now.split('T')[0],
    data_transmitere: now,
    data_actualizare: now,
    creat_de,
    retry_count: attempt
  }];

  try {
    await bigquery.dataset(DATASET).table('IappFacturiEmise_v2').insert(logRecord);
  } catch (logError: any) {
    console.error('❌ [iapp.ro] Nu s-a putut salva log-ul în IappFacturiEmise_v2:', JSON.stringify(logError?.errors || logError?.message || logError));
  }

  if (factura.numar && parsed.numar && factura.numar !== parsed.numar) {
    console.warn(`⚠️ [iapp.ro] DISCREPANȚĂ NUMEROTARE: BD=${factura.numar}, iapp=${parsed.numar}, factura=${factura_id}`);
  }

  // NOTĂ: NU modificăm FacturiGenerate_v2.efactura_status. Vechiul cod îl seta la
  // 'trimisa_iapp' doar dacă iapp întorcea id_factura - ceea ce iapp nu face niciodată,
  // așa că în practică facturile iapp au rămas 'draft' (editabile/ștergibile în UI).
  // Starea reală a trimiterii vine din IappFacturiEmise_v2 (vezi iappStareSql).

  return {
    success: parsed.success,
    httpStatus: parsed.success ? 200 : (httpOk ? 422 : (httpStatus || 502)),
    error: parsed.error || undefined,
    parsed,
    responseData,
    logId
  };
}
