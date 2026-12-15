// ==================================================================
// CALEA: app/api/rapoarte/sarcini/route.ts
// DATA: 24.08.2025 22:45 (ora României)
// MODIFICAT: FIXAT data_finalizare pentru POST + păstrate toate funcționalitățile
// PĂSTRATE: Toate funcționalitățile existente + validări timp estimat + progres
// ==================================================================

import { NextRequest, NextResponse } from 'next/server';
import { BigQuery } from '@google-cloud/bigquery';

const PROJECT_ID = process.env.GOOGLE_CLOUD_PROJECT_ID || 'hale-mode-464009-i6';
const DATASET = 'PanouControlUnitar';

// ✅ Toggle pentru tabele optimizate
const useV2Tables = process.env.BIGQUERY_USE_V2_TABLES === 'true';
const tableSuffix = useV2Tables ? '_v2' : '';

const TABLE_SARCINI = `\`${PROJECT_ID}.${DATASET}.Sarcini${tableSuffix}\``;
const TABLE_SARCINI_RESPONSABILI = `\`${PROJECT_ID}.${DATASET}.SarciniResponsabili${tableSuffix}\``;
const TABLE_TIME_TRACKING = `\`${PROJECT_ID}.${DATASET}.TimeTracking${tableSuffix}\``;

console.log(`🔧 Sarcini API - Mode: ${useV2Tables ? 'V2' : 'V1'}`);

const bigquery = new BigQuery({
  projectId: PROJECT_ID,
  credentials: {
    client_email: process.env.GOOGLE_CLOUD_CLIENT_EMAIL,
    private_key: process.env.GOOGLE_CLOUD_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    client_id: process.env.GOOGLE_CLOUD_CLIENT_ID,
  },
});

// Helper function pentru escape SQL
// IMPORTANT: escape backslash FIRST, apoi quote, apoi newlines/CR
// (altfel \n devine \\n care e tratat ca backslash + n in BigQuery)
const escapeString = (value: string): string => {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
};

// Helper pentru formatare DATE BigQuery
const formatDateLiteral = (dateString: string | null): string => {
  if (!dateString || dateString === 'null' || dateString === '' || dateString.trim() === '') {
    return 'NULL';
  }
  
  const isoDateRegex = /^\d{4}-\d{2}-\d{2}$/;
  if (isoDateRegex.test(dateString.trim())) {
    return `DATE('${dateString.trim()}')`;
  }
  
  return 'NULL';
};

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const proiect_id = searchParams.get('proiect_id');
    const tip_proiect = searchParams.get('tip_proiect');
    const status = searchParams.get('status');
    const responsabil_uid = searchParams.get('responsabil_uid');

    // Query principal pentru sarcini cu progres inclus
    let query = `
      SELECT 
        s.id,
        s.proiect_id,
        s.tip_proiect,
        s.titlu,
        s.descriere,
        s.prioritate,
        s.status,
        s.data_creare,
        s.data_scadenta,
        s.data_finalizare,
        s.observatii,
        s.created_by,
        s.updated_at,
        s.timp_estimat_zile,
        s.timp_estimat_ore,
        s.timp_estimat_total_ore,
        s.progres_procent,
        s.progres_descriere,
        COALESCE(SUM(t.ore_lucrate), 0) as total_ore_lucrate
      FROM ${TABLE_SARCINI} s
      LEFT JOIN ${TABLE_TIME_TRACKING} t 
        ON s.id = t.sarcina_id
      WHERE 1=1
    `;

    const params: any = {};

    // Filtrare după proiect
    if (proiect_id) {
      query += ` AND s.proiect_id = @proiect_id`;
      params.proiect_id = proiect_id;
    }

    // Filtrare după tip proiect
    if (tip_proiect) {
      query += ` AND s.tip_proiect = @tip_proiect`;
      params.tip_proiect = tip_proiect;
    }

    // Filtrare după status
    if (status) {
      query += ` AND s.status = @status`;
      params.status = status;
    }

    query += `
      GROUP BY s.id, s.proiect_id, s.tip_proiect, s.titlu, s.descriere, s.prioritate, 
               s.status, s.data_creare, s.data_scadenta, s.data_finalizare, s.observatii, 
               s.created_by, s.updated_at, s.timp_estimat_zile, s.timp_estimat_ore, s.timp_estimat_total_ore,
               s.progres_procent, s.progres_descriere
      ORDER BY s.data_creare DESC
    `;

    const [rows] = await bigquery.query({
      query: query,
      params: params,
      location: 'EU',
    });

    // Query separat pentru responsabili
    const responsabiliQuery = `
      SELECT 
        sr.sarcina_id,
        sr.responsabil_uid,
        sr.responsabil_nume,
        sr.rol_in_sarcina,
        sr.data_atribuire,
        sr.atribuit_de
      FROM ${TABLE_SARCINI_RESPONSABILI} sr
      ${rows.length > 0 ? `WHERE sr.sarcina_id IN (${rows.map(r => `'${r.id}'`).join(',')})` : 'WHERE 1=0'}
      ORDER BY sr.data_atribuire ASC
    `;

    const [responsabiliRows] = await bigquery.query({
      query: responsabiliQuery,
      location: 'EU',
    });

    // Grupare responsabili pe sarcini
    const responsabiliMap = new Map();
    responsabiliRows.forEach(resp => {
      if (!responsabiliMap.has(resp.sarcina_id)) {
        responsabiliMap.set(resp.sarcina_id, []);
      }
      responsabiliMap.get(resp.sarcina_id).push({
        responsabil_uid: resp.responsabil_uid,
        responsabil_nume: resp.responsabil_nume,
        rol_in_sarcina: resp.rol_in_sarcina,
        data_atribuire: resp.data_atribuire,
        atribuit_de: resp.atribuit_de
      });
    });

    // Combină datele
    const sarciniComplete = rows.map(sarcina => ({
      ...sarcina,
      responsabili: responsabiliMap.get(sarcina.id) || []
    }));

    // Filtrare după responsabil dacă este specificat
    let sarciniFinale = sarciniComplete;
    if (responsabil_uid) {
      sarciniFinale = sarciniComplete.filter(sarcina => 
        sarcina.responsabili.some(r => r.responsabil_uid === responsabil_uid)
      );
    }

    return NextResponse.json({
      success: true,
      data: sarciniFinale
    });

  } catch (error) {
    console.error('Eroare la extragerea sarcinilor:', error);
    return NextResponse.json({ 
      error: 'Eroare la extragerea sarcinilor',
      details: error instanceof Error ? error.message : 'Eroare necunoscută'
    }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const data = await request.json();
    
    console.log('POST sarcini - data primită:', JSON.stringify(data, null, 2));
    
    // Validări de bază
    if (!data.proiect_id || !data.titlu || !data.prioritate || !data.status) {
      return NextResponse.json({ 
        error: 'Câmpurile proiect_id, titlu, prioritate și status sunt obligatorii' 
      }, { status: 400 });
    }

    if (!data.responsabili || data.responsabili.length === 0) {
      return NextResponse.json({ 
        error: 'Cel puțin un responsabil este obligatoriu' 
      }, { status: 400 });
    }

    // Validări pentru timp estimat
    const zileEstimate = parseInt(data.timp_estimat_zile) || 0;
    const oreEstimate = parseFloat(data.timp_estimat_ore) || 0;

    if (!Number.isInteger(zileEstimate) || zileEstimate < 0) {
      return NextResponse.json({ 
        error: 'Zilele estimate trebuie să fie numere întregi pozitive (0, 1, 2, 3...)' 
      }, { status: 400 });
    }

    if (oreEstimate < 0 || oreEstimate >= 8) {
      return NextResponse.json({ 
        error: 'Orele estimate trebuie să fie între 0 și 7.9' 
      }, { status: 400 });
    }

    // Validări pentru progres
    const progresProcent = parseInt(data.progres_procent) || 0;
    
    if (progresProcent < 0 || progresProcent > 100) {
      return NextResponse.json({ 
        error: 'Progresul trebuie să fie între 0 și 100 procente' 
      }, { status: 400 });
    }

    // Calculează timpul total în ore
    const timpTotalOre = (zileEstimate * 8) + oreEstimate;

    // Procesare data_scadenta
    const dataScadentaLiteral = formatDateLiteral(data.data_scadenta);
    
    // FIXAT: Logică pentru data_finalizare în funcția POST
    let dataFinalizareLiteral = 'NULL';
    if (data.status === 'Finalizată' || progresProcent === 100) {
      dataFinalizareLiteral = 'CURRENT_TIMESTAMP()';
    }
    
    console.log('FIXAT - Data finalizare pentru POST:', {
      status: data.status,
      progres: progresProcent,
      data_finalizare: dataFinalizareLiteral
    });

    // Inserare sarcină cu progres și data_finalizare FIXAT
    const sarcinaId = data.id || `TASK_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;

    const insertSarcinaQuery = `
      INSERT INTO ${TABLE_SARCINI}
      (id, proiect_id, tip_proiect, titlu, descriere, prioritate, status, data_scadenta, data_finalizare, observatii,
       created_by, data_creare, updated_at, timp_estimat_zile, timp_estimat_ore, timp_estimat_total_ore,
       progres_procent, progres_descriere)
      VALUES (
        '${escapeString(sarcinaId)}',
        '${escapeString(data.proiect_id)}',
        '${escapeString(data.tip_proiect || 'proiect')}',
        '${escapeString(data.titlu)}',
        ${data.descriere ? `'${escapeString(data.descriere)}'` : 'NULL'},
        '${escapeString(data.prioritate)}',
        '${escapeString(data.status)}',
        ${dataScadentaLiteral},
        ${dataFinalizareLiteral},
        ${data.observatii ? `'${escapeString(data.observatii)}'` : 'NULL'},
        '${escapeString(data.created_by)}',
        CURRENT_TIMESTAMP(),
        CURRENT_TIMESTAMP(),
        ${zileEstimate},
        CAST(${oreEstimate} AS NUMERIC),
        CAST(${timpTotalOre} AS NUMERIC),
        ${progresProcent},
        ${data.progres_descriere ? `'${escapeString(data.progres_descriere)}'` : 'NULL'}
      )
    `;

    console.log('FIXAT - Insert sarcină query cu data_finalizare:', insertSarcinaQuery);

    await bigquery.query({
      query: insertSarcinaQuery,
      location: 'EU',
    });

    // Inserare responsabili
    for (const responsabil of data.responsabili) {
      const insertResponsabilQuery = `
        INSERT INTO ${TABLE_SARCINI_RESPONSABILI}
        (id, sarcina_id, responsabil_uid, responsabil_nume, rol_in_sarcina, data_atribuire, atribuit_de)
        VALUES (
          '${escapeString(`RESP_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`)}',
          '${escapeString(sarcinaId)}',
          '${escapeString(responsabil.uid)}',
          '${escapeString(responsabil.nume_complet)}',
          '${escapeString(responsabil.rol)}',
          CURRENT_TIMESTAMP(),
          '${escapeString(data.created_by)}'
        )
      `;

      await bigquery.query({
        query: insertResponsabilQuery,
        location: 'EU',
      });
    }

    console.log(`FIXAT - Sarcină ${sarcinaId} creată cu progres ${progresProcent}% și data_finalizare: ${dataFinalizareLiteral}`);

    // ✅ HOOK NOTIFICĂRI: Trimite notificare fiecărui responsabil la atribuire sarcină
    if (data.responsabili && data.responsabili.length > 0) {
      for (const responsabil of data.responsabili) {
        // Nu trimite notificare dacă responsabilul este creatorul sarcinii
        if (responsabil.uid === data.created_by) {
          console.log(`⏭️ Skip notificare pentru creator (${responsabil.uid})`);
          continue;
        }

        try {
          const notifyResponse = await fetch(`${request.url.split('/api/')[0]}/api/notifications/send`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              tip_notificare: 'sarcina_atribuita',
              user_id: responsabil.uid,
              context: {
                sarcina_id: sarcinaId,
                sarcina_titlu: data.titlu,
                sarcina_descriere: data.descriere || '',
                sarcina_prioritate: data.prioritate,
                sarcina_deadline: data.data_scadenta || '',
                proiect_id: data.proiect_id,
                user_name: responsabil.nume_complet,
              }
            })
          });

          const notifyResult = await notifyResponse.json();
          console.log(`✅ Notificare sarcină trimisă pentru ${responsabil.nume_complet}:`, notifyResult);
        } catch (notifyError) {
          console.error(`⚠️ Eroare la trimitere notificare pentru ${responsabil.nume_complet} (non-blocking):`, notifyError);
          // Nu blocăm crearea sarcinii dacă notificarea eșuează
        }
      }
    }

    return NextResponse.json({
      success: true,
      message: 'Sarcină creată cu succes',
      sarcina_id: sarcinaId,
      timp_total_ore: timpTotalOre,
      progres_procent: progresProcent,
      data_scadenta_salvata: dataScadentaLiteral,
      data_finalizare_salvata: dataFinalizareLiteral
    });

  } catch (error) {
    console.error('Eroare la crearea sarcinii:', error);
    return NextResponse.json({ 
      error: 'Eroare la crearea sarcinii',
      details: error instanceof Error ? error.message : 'Eroare necunoscută'
    }, { status: 500 });
  }
}

export async function PUT(request: NextRequest) {
  try {
    const data = await request.json();
    
    console.log('PUT sarcini - data primită:', JSON.stringify(data, null, 2));
    
    if (!data.id) {
      return NextResponse.json({ 
        error: 'ID-ul sarcinii este obligatoriu pentru actualizare' 
      }, { status: 400 });
    }

    // FIXAT: Construiește Map pentru deduplicare câmpuri
    const updateFieldsMap = new Map<string, string>();

    // Câmpuri de bază - adăugate în Map pentru deduplicare
    if (data.titlu !== undefined) {
      updateFieldsMap.set('titlu', `'${escapeString(data.titlu)}'`);
    }

    if (data.descriere !== undefined) {
      updateFieldsMap.set('descriere', data.descriere ? `'${escapeString(data.descriere)}'` : 'NULL');
    }

    if (data.prioritate !== undefined) {
      updateFieldsMap.set('prioritate', `'${escapeString(data.prioritate)}'`);
    }

    if (data.data_scadenta !== undefined) {
      const dataScadentaLiteral = formatDateLiteral(data.data_scadenta);
      updateFieldsMap.set('data_scadenta', dataScadentaLiteral);
    }

    if (data.observatii !== undefined) {
      updateFieldsMap.set('observatii', data.observatii ? `'${escapeString(data.observatii)}'` : 'NULL');
    }

    // Actualizare timp estimat
    if (data.timp_estimat_zile !== undefined || data.timp_estimat_ore !== undefined) {
      const zileEstimate = parseInt(data.timp_estimat_zile) || 0;
      const oreEstimate = parseFloat(data.timp_estimat_ore) || 0;

      if (!Number.isInteger(zileEstimate) || zileEstimate < 0) {
        return NextResponse.json({ 
          error: 'Zilele estimate trebuie să fie numere întregi pozitive (0, 1, 2, 3...)' 
        }, { status: 400 });
      }

      if (oreEstimate < 0 || oreEstimate >= 8) {
        return NextResponse.json({ 
          error: 'Orele estimate trebuie să fie între 0 și 7.9' 
        }, { status: 400 });
      }

      const timpTotalOre = (zileEstimate * 8) + oreEstimate;

      updateFieldsMap.set('timp_estimat_zile', zileEstimate.toString());
      updateFieldsMap.set('timp_estimat_ore', `CAST(${oreEstimate} AS NUMERIC)`);
      updateFieldsMap.set('timp_estimat_total_ore', `CAST(${timpTotalOre} AS NUMERIC)`);
    }

    // FIXAT: Logică inteligentă pentru status și progres - FĂRĂ DUPLICATE
    // Verificăm ce vine în payload și aplicăm logica de prioritate
    
    const inputProgres = data.progres_procent !== undefined ? parseInt(data.progres_procent) : null;
    const inputStatus = data.status !== undefined ? data.status : null;

    console.log('FIXAT - Logică progres/status:', { inputProgres, inputStatus });

    // Validare progres
    if (inputProgres !== null && (inputProgres < 0 || inputProgres > 100)) {
      return NextResponse.json({ 
        error: 'Progresul trebuie să fie între 0 și 100 procente' 
      }, { status: 400 });
    }

    // FIXAT: Logică de prioritate - evităm duplicate fields
    if (inputProgres === 100) {
      // Progres 100% -> forțăm status finalizat + progres
      updateFieldsMap.set('progres_procent', '100');
      updateFieldsMap.set('status', `'Finalizată'`);
      updateFieldsMap.set('data_finalizare', 'CURRENT_TIMESTAMP()');
      
      // Progres descriere
      const progresDescriere = data.progres_descriere?.trim() || 'Sarcină finalizată automat la 100% progres';
      updateFieldsMap.set('progres_descriere', `'${escapeString(progresDescriere)}'`);
      
      console.log('FIXAT - Aplicată logica: progres 100% -> status finalizat');
      
    } else if (inputStatus === 'Finalizată') {
      // Status finalizat -> forțăm progres 100% + status
      updateFieldsMap.set('status', `'Finalizată'`);
      updateFieldsMap.set('progres_procent', '100');
      updateFieldsMap.set('data_finalizare', 'CURRENT_TIMESTAMP()');
      
      // Progres descriere
      const progresDescriere = data.progres_descriere?.trim() || 'Sarcină finalizată manual - progres setat la 100%';
      updateFieldsMap.set('progres_descriere', `'${escapeString(progresDescriere)}'`);
      
      console.log('FIXAT - Aplicată logica: status finalizat -> progres 100%');
      
    } else {
      // Cazul normal - respectăm valorile individuale
      if (inputStatus !== null) {
        updateFieldsMap.set('status', `'${escapeString(inputStatus)}'`);
      }
      
      if (inputProgres !== null) {
        updateFieldsMap.set('progres_procent', inputProgres.toString());
      }
      
      if (data.progres_descriere !== undefined) {
        updateFieldsMap.set('progres_descriere', 
          data.progres_descriere ? `'${escapeString(data.progres_descriere)}'` : 'NULL'
        );
      }
      
      console.log('FIXAT - Aplicată logica: valori individuale normale');
    }

    // FIXAT: Convertim Map în array pentru query final
    const updateFields = Array.from(updateFieldsMap.entries()).map(([field, value]) => `${field} = ${value}`);

    if (updateFields.length === 0) {
      return NextResponse.json({ 
        error: 'Nu există câmpuri pentru actualizare' 
      }, { status: 400 });
    }

    // Adăugăm updated_at
    updateFields.push('updated_at = CURRENT_TIMESTAMP()');

    const query = `
      UPDATE ${TABLE_SARCINI}
      SET ${updateFields.join(', ')}
      WHERE id = '${escapeString(data.id)}'
    `;

    console.log('FIXAT - Update sarcină query FĂRĂ duplicate:', query);

    await bigquery.query({
      query: query,
      location: 'EU',
    });

    // Actualizează responsabilii dacă sunt specificați
    if (data.responsabili && Array.isArray(data.responsabili)) {
      const deleteResponsabiliQuery = `
        DELETE FROM ${TABLE_SARCINI_RESPONSABILI}
        WHERE sarcina_id = '${escapeString(data.id)}'
      `;

      await bigquery.query({
        query: deleteResponsabiliQuery,
        location: 'EU',
      });

      for (const responsabil of data.responsabili) {
        const insertResponsabilQuery = `
          INSERT INTO ${TABLE_SARCINI_RESPONSABILI}
          (id, sarcina_id, responsabil_uid, responsabil_nume, rol_in_sarcina, data_atribuire, atribuit_de)
          VALUES (
            '${escapeString(`RESP_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`)}',
            '${escapeString(data.id)}',
            '${escapeString(responsabil.uid)}',
            '${escapeString(responsabil.nume_complet)}',
            '${escapeString(responsabil.rol)}',
            CURRENT_TIMESTAMP(),
            '${escapeString(data.updated_by || 'system')}'
          )
        `;

        await bigquery.query({
          query: insertResponsabilQuery,
          location: 'EU',
        });
      }
    }

    return NextResponse.json({
      success: true,
      message: 'Sarcină actualizată cu succes'
    });

  } catch (error) {
    console.error('Eroare la actualizarea sarcinii:', error);
    return NextResponse.json({ 
      error: 'Eroare la actualizarea sarcinii',
      details: error instanceof Error ? error.message : 'Eroare necunoscută'
    }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get('id');

    if (!id) {
      return NextResponse.json({ 
        error: 'ID-ul sarcinii este obligatoriu pentru ștergere' 
      }, { status: 400 });
    }

    // Șterge responsabilii sarcinii
    const deleteResponsabiliQuery = `
      DELETE FROM ${TABLE_SARCINI_RESPONSABILI}
      WHERE sarcina_id = '${escapeString(id)}'
    `;

    await bigquery.query({
      query: deleteResponsabiliQuery,
      location: 'EU',
    });

    // Șterge înregistrările de timp
    const deleteTimeTrackingQuery = `
      DELETE FROM ${TABLE_TIME_TRACKING}
      WHERE sarcina_id = '${escapeString(id)}'
    `;

    await bigquery.query({
      query: deleteTimeTrackingQuery,
      location: 'EU',
    });

    // Șterge sarcina
    const deleteSarcinaQuery = `
      DELETE FROM ${TABLE_SARCINI}
      WHERE id = '${escapeString(id)}'
    `;

    await bigquery.query({
      query: deleteSarcinaQuery,
      location: 'EU',
    });

    return NextResponse.json({
      success: true,
      message: 'Sarcină ștearsă cu succes (împreună cu responsabilii și time tracking-ul asociat)'
    });

  } catch (error) {
    console.error('Eroare la ștergerea sarcinii:', error);
    return NextResponse.json({ 
      error: 'Eroare la ștergerea sarcinii',
      details: error instanceof Error ? error.message : 'Eroare necunoscută'
    }, { status: 500 });
  }
}
