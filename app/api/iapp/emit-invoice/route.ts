// ==================================================================
// CALEA: app/api/iapp/emit-invoice/route.ts
// DESCRIERE: Emite factură prin iapp.ro API + transmite automat la ANAF
//            Logica efectivă e în lib/iapp-emit.ts (comună cu cron-ul de retry).
//            Dacă iapp.ro respinge factura, cron-ul Vercel /api/iapp/retry-failed
//            o reîncearcă automat (vezi vercel.json).
// ==================================================================

import { NextRequest, NextResponse } from 'next/server';
import { BigQuery } from '@google-cloud/bigquery';
import { emitFacturaIapp } from '@/lib/iapp-emit';

export const dynamic = 'force-dynamic';
export const maxDuration = 60; // Vercel timeout 60s

const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT_ID || 'hale-mode-464009-i6';
const DATASET = 'PanouControlUnitar';

const bigquery = new BigQuery({
  projectId: PROJECT_ID,
  credentials: {
    client_email: process.env.GOOGLE_CLOUD_CLIENT_EMAIL,
    private_key: process.env.GOOGLE_CLOUD_PRIVATE_KEY?.replace(/\\n/g, '\n'),
  },
});

// ==================================================================
// POST: Emite factură prin iapp.ro
// ==================================================================
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { factura_id, tip_factura = 'fiscala', use_v2_api = true } = body;

    console.log('📤 [iapp.ro] Emitere factură:', { factura_id, tip_factura, use_v2_api });

    if (!factura_id) {
      return NextResponse.json({
        success: false,
        error: 'Missing factura_id'
      }, { status: 400 });
    }

    const result = await emitFacturaIapp({ factura_id, tip_factura, use_v2_api, creat_de: 'system' });

    if (!result.success) {
      console.error('❌ [iapp.ro] EMISSION FAILED:', result.error);
      return NextResponse.json({
        success: false,
        // Mesajul real de la iapp.ro, ca să fie afișat utilizatorului în toast
        error: !result.parsed
          ? (result.error || 'iapp.ro API error')
          : result.parsed.tip_eroare === 'definitiva'
            ? `iapp.ro a respins factura: ${result.error}. Corectează datele și retrimite factura.`
            : `iapp.ro nu a acceptat factura acum: ${result.error}. Se reîncearcă automat în câteva minute; dacă nu reușește, adminii primesc notificare.`,
        tip_eroare: result.parsed?.tip_eroare || null,
        status: result.httpStatus,
        details: result.responseData
      }, { status: result.httpStatus });
    }

    const parsed = result.parsed!;
    console.log('✅ [iapp.ro] EMISSION SUCCESS:', parsed);

    return NextResponse.json({
      success: true,
      iapp_id_factura: parsed.id_factura,
      serie: parsed.serie,
      numar: parsed.numar,
      efactura_uploaded: !!parsed.efactura_upload_index,
      efactura_upload_index: parsed.efactura_upload_index,
      message: `${tip_factura === 'proforma' ? 'Proforma' : 'Factura'} emitted successfully via iapp.ro`,
      data: result.responseData
    });

  } catch (error) {
    console.error('❌ [iapp.ro] Error emitting invoice:', error);
    return NextResponse.json({
      success: false,
      error: 'Failed to emit invoice via iapp.ro',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}

// ==================================================================
// GET: Verifică status factură emisă
// ==================================================================
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const factura_id = searchParams.get('factura_id');

    if (!factura_id) {
      return NextResponse.json({
        success: false,
        error: 'Missing factura_id parameter'
      }, { status: 400 });
    }

    const query = `
      SELECT * FROM \`${PROJECT_ID}.${DATASET}.IappFacturiEmise_v2\`
      WHERE factura_id = @factura_id
      ORDER BY data_transmitere DESC
      LIMIT 1
    `;

    const [rows] = await bigquery.query({
      query,
      params: { factura_id },
      location: 'EU'
    });

    if (rows.length === 0) {
      return NextResponse.json({
        success: false,
        error: 'Invoice not found in iapp.ro logs'
      }, { status: 404 });
    }

    return NextResponse.json({
      success: true,
      data: rows[0]
    });

  } catch (error) {
    console.error('❌ [iapp.ro] Error getting invoice status:', error);
    return NextResponse.json({
      success: false,
      error: 'Failed to get invoice status',
      details: error instanceof Error ? error.message : 'Unknown error'
    }, { status: 500 });
  }
}
