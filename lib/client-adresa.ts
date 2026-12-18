// Helper-e comune pentru afișarea datelor client pe facturi (PDF).

// Valorile tip_client pentru persoane fizice (în BD: 'Fizic'; în cod vechi: 'persoana_fizica' etc.)
export function isTipClientPersoanaFizica(tipClient?: string | null): boolean {
  if (!tipClient) return false;
  const t = String(tipClient).trim();
  return t === 'Fizic' || t === 'fizic' || t === 'persoana_fizica' || t === 'PF' || t === 'F';
}

function normalizeaza(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Adresa completă pentru PDF: strada + oraș + județ.
 * Orașul / județul se adaugă doar dacă nu apar deja în câmpul adresa
 * (ex. adresele preluate de la ANAF le conțin deja).
 */
export function formatAdresaClient(
  adresa?: string | null,
  localitate?: string | null,
  judet?: string | null
): string {
  const parti: string[] = [];
  const baza = (adresa || '').trim();
  if (baza) parti.push(baza);

  // Verifică doar față de adresa originală (orașul poate avea același nume ca județul)
  const bazaNorm = ` ${normalizeaza(baza)} `;
  const contine = (valoare: string) => {
    const n = normalizeaza(valoare);
    return n.length > 0 && bazaNorm.includes(` ${n} `);
  };

  const loc = (localitate || '').trim();
  if (loc && !contine(loc)) parti.push(loc);

  const jud = (judet || '').trim();
  if (jud && !contine(jud)) {
    const nj = normalizeaza(jud);
    const faraPrefix = nj.startsWith('jud') || nj.includes('bucuresti') || nj.startsWith('sector');
    parti.push(faraPrefix ? jud : `jud. ${jud}`);
  }

  return parti.join(', ');
}
