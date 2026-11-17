// ==================================================================
// CALEA: app/components/financiar/CashflowChart.tsx
// DATA: 13.11.2026
// DESCRIERE: Grafic Cashflow (încasări / plăți / facturi emise + linie net)
//            cu filtre rapide de perioadă. Folosit pe /admin (desktop) și
//            /admin/mobil/financiar (mobil).
// FUNCȚIONALITATE: GET /api/rapoarte/cashflow-monthly?start&end
//   - perioadă ≤ 62 zile → bare zilnice, altfel lunare (decide API-ul)
//   - presetul ales e reținut în localStorage (per variantă)
// ==================================================================

'use client';

import React, { useEffect, useMemo, useState } from 'react';
import {
  ResponsiveContainer,
  ComposedChart,
  Bar,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  Legend,
  CartesianGrid,
} from 'recharts';

export type CashflowPreset =
  | 'luna_curenta'
  | 'ultima_luna'
  | 'ultimele_3_luni'
  | 'anul_curent'
  | 'un_an'
  | 'custom';

const PRESETS: { value: CashflowPreset; label: string }[] = [
  { value: 'luna_curenta', label: 'Luna curentă' },
  { value: 'ultima_luna', label: 'Ultima lună' },
  { value: 'ultimele_3_luni', label: 'Ultimele 3 luni' },
  { value: 'anul_curent', label: 'Anul curent' },
  { value: 'un_an', label: '1 an' },
  { value: 'custom', label: 'Personalizat' },
];

interface ApiRow {
  period: string;
  facturi_emise: number;
  facturi_emise_extern: number;
  incasari: number;
  plati: number;
}

interface ApiTotals {
  facturi_emise: number;
  facturi_emise_extern: number;
  incasari: number;
  plati: number;
  net: number;
}

interface StornoPereche {
  serie_storno: string | null;
  data_storno: string | null;
  valoare_storno: number;
  serie_originala: string | null;
  data_originala: string | null;
}

interface ChartPoint {
  label: string;
  incasari: number;
  plati: number;
  facturi_emise: number;
  net: number;
}

const RO_MONTHS = ['ian', 'feb', 'mar', 'apr', 'mai', 'iun', 'iul', 'aug', 'sep', 'oct', 'noi', 'dec'];

function toISODate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function presetRange(preset: Exclude<CashflowPreset, 'custom'>): { start: string; end: string } {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  const today = toISODate(now);
  switch (preset) {
    case 'luna_curenta':
      return { start: toISODate(new Date(y, m, 1)), end: today };
    case 'ultima_luna':
      return { start: toISODate(new Date(y, m - 1, 1)), end: toISODate(new Date(y, m, 0)) };
    case 'ultimele_3_luni':
      return { start: toISODate(new Date(y, m - 2, 1)), end: today };
    case 'anul_curent':
      return { start: toISODate(new Date(y, 0, 1)), end: today };
    case 'un_an':
    default:
      return { start: toISODate(new Date(y, m - 11, 1)), end: today };
  }
}

function formatLabel(period: string): string {
  const parts = period.split('-');
  if (parts.length === 3) return `${parts[2]}.${parts[1]}`;
  const idx = Math.max(0, Math.min(11, parseInt(parts[1], 10) - 1));
  return `${RO_MONTHS[idx]} ${parts[0].slice(2)}`;
}

function formatAxis(v: number): string {
  const a = Math.abs(v);
  if (a >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (a >= 1000) return `${(v / 1000).toFixed(0)}k`;
  return v.toFixed(0);
}

function formatMoney(v: number): string {
  return `${Math.round(v).toLocaleString('ro-RO')} RON`;
}

function formatDateRO(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y}`;
}

interface StoredState {
  preset: CashflowPreset;
  start?: string;
  end?: string;
  stornoLaOriginal?: boolean;
}

function readStored(key: string): StoredState | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeStored(key: string, value: Partial<StoredState>) {
  try {
    const prev = readStored(key) || { preset: 'un_an' };
    window.localStorage.setItem(key, JSON.stringify({ ...prev, ...value }));
  } catch {
    /* storage indisponibil — ignorăm */
  }
}

interface Props {
  variant?: 'desktop' | 'mobile';
  defaultPreset?: Exclude<CashflowPreset, 'custom'>;
  title?: string;
}

export default function CashflowChart({ variant = 'desktop', defaultPreset = 'un_an', title = 'Cashflow' }: Props) {
  const isMobile = variant === 'mobile';
  const storageKey = `cashflow-chart-period-${variant}`;

  const [preset, setPreset] = useState<CashflowPreset>(defaultPreset);
  const [range, setRange] = useState<{ start: string; end: string }>(() => presetRange(defaultPreset));
  const [customStart, setCustomStart] = useState(range.start);
  const [customEnd, setCustomEnd] = useState(range.end);

  const [rows, setRows] = useState<ApiRow[] | null>(null);
  const [totals, setTotals] = useState<ApiTotals | null>(null);
  const [granularity, setGranularity] = useState<'day' | 'month'>('month');
  // Stornarea e numărată la data facturii pe care o anulează (implicit DA), ca o
  // factură greșită + stornarea ei din luna următoare să nu distorsioneze graficul.
  const [stornoLaOriginal, setStornoLaOriginal] = useState(true);
  const [stornari, setStornari] = useState<StornoPereche[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Restaurăm ultimul preset folosit (după mount, ca să nu stricăm hidratarea)
  useEffect(() => {
    const stored = readStored(storageKey);
    if (!stored) return;
    if (stored.stornoLaOriginal === false) setStornoLaOriginal(false);
    if (stored.preset === 'custom' && stored.start && stored.end) {
      setPreset('custom');
      setCustomStart(stored.start);
      setCustomEnd(stored.end);
      setRange({ start: stored.start, end: stored.end });
    } else if (stored.preset && stored.preset !== 'custom' && PRESETS.some((p) => p.value === stored.preset)) {
      setPreset(stored.preset);
      setRange(presetRange(stored.preset));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setLoading(true);
        setError(null);
        const params = new URLSearchParams({
          start: range.start,
          end: range.end,
          storno_la_original: stornoLaOriginal ? '1' : '0',
        });
        const res = await fetch(`/api/rapoarte/cashflow-monthly?${params.toString()}`, { cache: 'no-store' });
        const json = await res.json();
        if (!json.success) throw new Error(json.error || 'Eroare');
        if (cancelled) return;
        setRows(json.data as ApiRow[]);
        setTotals(json.totals as ApiTotals);
        setGranularity(json.range?.granularity === 'day' ? 'day' : 'month');
        setStornari(Array.isArray(json.stornari_perechi) ? json.stornari_perechi : []);
      } catch (e: any) {
        if (!cancelled) setError(e?.message || 'Eroare la încărcare');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [range.start, range.end, stornoLaOriginal]);

  const points: ChartPoint[] = useMemo(
    () =>
      (rows || []).map((r) => ({
        label: formatLabel(r.period),
        incasari: Math.round(r.incasari),
        plati: Math.round(r.plati),
        facturi_emise: Math.round(r.facturi_emise),
        net: Math.round(r.incasari - r.plati),
      })),
    [rows]
  );

  const selectPreset = (p: CashflowPreset) => {
    setPreset(p);
    if (p === 'custom') {
      setCustomStart(range.start);
      setCustomEnd(range.end);
      return;
    }
    const r = presetRange(p);
    setRange(r);
    writeStored(storageKey, { preset: p, start: undefined, end: undefined });
  };

  const toggleStorno = (v: boolean) => {
    setStornoLaOriginal(v);
    writeStored(storageKey, { stornoLaOriginal: v });
  };

  const applyCustom = () => {
    if (!customStart || !customEnd) return;
    const r = customStart <= customEnd ? { start: customStart, end: customEnd } : { start: customEnd, end: customStart };
    setRange(r);
    writeStored(storageKey, { preset: 'custom', ...r });
  };

  const chartHeight = isMobile ? 260 : 340;

  const cardStyle: React.CSSProperties = isMobile
    ? {
        background: '#fff',
        borderRadius: 14,
        padding: 14,
        border: '1px solid #e2e8f0',
        boxShadow: '0 1px 2px rgba(15, 23, 42, 0.04)',
        marginBottom: 12,
      }
    : {
        background: 'rgba(255, 255, 255, 0.9)',
        backdropFilter: 'blur(20px)',
        borderRadius: 16,
        padding: '1.5rem',
        marginBottom: '2rem',
        border: '1px solid rgba(255, 255, 255, 0.2)',
        boxShadow: '0 8px 32px rgba(0, 0, 0, 0.1)',
      };

  const dateInputStyle: React.CSSProperties = {
    padding: '6px 8px',
    borderRadius: 8,
    border: '1px solid #cbd5e1',
    fontSize: 13,
    color: '#0f172a',
    background: '#fff',
    minWidth: 0,
  };

  return (
    <section style={cardStyle}>
      <header
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 8,
          marginBottom: 10,
        }}
      >
        <div>
          <h2
            style={{
              fontSize: isMobile ? 14 : '1.25rem',
              fontWeight: isMobile ? 600 : 700,
              margin: 0,
              color: isMobile ? '#0f172a' : '#1f2937',
            }}
          >
            {isMobile ? title : `📈 ${title}`}
          </h2>
          <p style={{ fontSize: 12, color: '#64748b', margin: '4px 0 0 0' }}>
            {formatDateRO(range.start)} – {formatDateRO(range.end)} · {granularity === 'day' ? 'pe zile' : 'pe luni'}
          </p>
        </div>
      </header>

      {/* Filtre perioadă */}
      <div
        style={{
          display: 'flex',
          gap: 6,
          marginBottom: preset === 'custom' ? 8 : 12,
          overflowX: isMobile ? 'auto' : undefined,
          flexWrap: isMobile ? 'nowrap' : 'wrap',
          WebkitOverflowScrolling: 'touch',
          paddingBottom: isMobile ? 2 : 0,
        }}
      >
        {PRESETS.map((p) => {
          const active = preset === p.value;
          return (
            <button
              key={p.value}
              type="button"
              onClick={() => selectPreset(p.value)}
              style={{
                flexShrink: 0,
                padding: isMobile ? '6px 12px' : '6px 14px',
                borderRadius: 999,
                border: `1px solid ${active ? '#2563eb' : '#cbd5e1'}`,
                background: active ? '#2563eb' : '#fff',
                color: active ? '#fff' : '#475569',
                fontSize: isMobile ? 12 : 13,
                fontWeight: 500,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              {p.label}
            </button>
          );
        })}
      </div>

      {preset === 'custom' && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            marginBottom: 12,
          }}
        >
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#475569' }}>
            De la
            <input type="date" value={customStart} onChange={(e) => setCustomStart(e.target.value)} style={dateInputStyle} />
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#475569' }}>
            Până la
            <input type="date" value={customEnd} onChange={(e) => setCustomEnd(e.target.value)} style={dateInputStyle} />
          </label>
          <button
            type="button"
            onClick={applyCustom}
            disabled={!customStart || !customEnd}
            style={{
              padding: '6px 14px',
              borderRadius: 8,
              border: 'none',
              background: '#2563eb',
              color: '#fff',
              fontSize: 13,
              fontWeight: 600,
              cursor: 'pointer',
              opacity: !customStart || !customEnd ? 0.5 : 1,
            }}
          >
            Aplică
          </button>
        </div>
      )}

      {/* Totaluri perioadă */}
      {totals && !error && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: isMobile ? '1fr 1fr' : 'repeat(4, minmax(0, 1fr))',
            gap: isMobile ? 8 : 12,
            marginBottom: 12,
            opacity: loading ? 0.5 : 1,
          }}
        >
          <TotalTile
            label="Facturi emise"
            value={totals.facturi_emise}
            color="#2563eb"
            hint={totals.facturi_emise_extern ? `din care externe: ${formatMoney(totals.facturi_emise_extern)}` : undefined}
          />
          <TotalTile label="Încasări" value={totals.incasari} color="#059669" />
          <TotalTile label="Plăți" value={totals.plati} color="#dc2626" />
          <TotalTile label="Net (încasări − plăți)" value={totals.net} color={totals.net >= 0 ? '#059669' : '#dc2626'} />
        </div>
      )}

      <div style={{ width: '100%', height: chartHeight, position: 'relative' }}>
        {error ? (
          <CenterMsg color="#b91c1c">Nu s-au putut încărca datele: {error}</CenterMsg>
        ) : !rows ? (
          <CenterMsg color="#64748b">Se încarcă graficul…</CenterMsg>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={points} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
              <XAxis
                dataKey="label"
                fontSize={isMobile ? 10 : 11}
                stroke="#64748b"
                tickMargin={4}
                interval="preserveStartEnd"
                minTickGap={isMobile ? 8 : 4}
              />
              <YAxis fontSize={isMobile ? 10 : 11} stroke="#64748b" tickFormatter={formatAxis} width={isMobile ? 40 : 50} />
              <Tooltip
                formatter={(v: any) => formatMoney(Number(v))}
                contentStyle={{ fontSize: 12, borderRadius: 10, border: '1px solid #e2e8f0' }}
              />
              <Legend wrapperStyle={{ fontSize: 11 }} />
              <Bar dataKey="incasari" name="Încasări" fill="#10b981" radius={[4, 4, 0, 0]} />
              <Bar dataKey="plati" name="Plăți" fill="#ef4444" radius={[4, 4, 0, 0]} />
              <Bar dataKey="facturi_emise" name="Facturi emise" fill="#3b82f6" radius={[4, 4, 0, 0]} />
              <Line type="monotone" dataKey="net" name="Net" stroke="#0f172a" strokeWidth={2} dot={false} />
            </ComposedChart>
          </ResponsiveContainer>
        )}
      </div>

      <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <label
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 8,
            fontSize: 12,
            color: '#334155',
            cursor: 'pointer',
            userSelect: 'none',
          }}
        >
          <input
            type="checkbox"
            checked={stornoLaOriginal}
            onChange={(e) => toggleStorno(e.target.checked)}
            style={{ width: 16, height: 16, cursor: 'pointer' }}
          />
          Stornări la data facturii anulate
        </label>
        {stornari.length > 0 && (
          <div style={{ fontSize: 11, color: '#64748b', lineHeight: 1.5 }}>
            {stornoLaOriginal ? 'Mutate la factura originală: ' : 'Stornări în altă lună decât factura originală: '}
            {stornari.slice(0, isMobile ? 3 : 6).map((st, i) => (
              <span key={`${st.serie_storno}-${st.data_storno}-${i}`}>
                {i > 0 ? ' · ' : ''}
                <strong style={{ fontWeight: 600, color: '#475569' }}>{st.serie_storno || 'fără serie'}</strong>
                {st.data_storno ? ` (${formatDateRO(st.data_storno)}, ${formatMoney(st.valoare_storno)})` : ''}
                {' → '}
                {st.serie_originala || '?'}
                {st.data_originala ? ` (${formatDateRO(st.data_originala)})` : ''}
              </span>
            ))}
            {stornari.length > (isMobile ? 3 : 6) ? ` · +${stornari.length - (isMobile ? 3 : 6)}` : ''}
          </div>
        )}
      </div>

      <p style={{ fontSize: 11, color: '#94a3b8', margin: '8px 0 0 0', lineHeight: 1.4 }}>
        Facturi emise = toate facturile din SPV ANAF (aplicație + externe, ex. FGO), cu TVA, stornări scăzute,
        fără cele respinse de ANAF. Stornarea e asociată facturii anulate după serie (ex. F645S → F645) sau, dacă e
        unică, după client + valoare opusă. Încasări/plăți = extrasele bancare importate.
      </p>
    </section>
  );
}

function TotalTile({ label, value, color, hint }: { label: string; value: number; color: string; hint?: string }) {
  return (
    <div
      style={{
        background: '#f8fafc',
        border: '1px solid #e2e8f0',
        borderRadius: 10,
        padding: '8px 10px',
        minWidth: 0,
      }}
    >
      <div style={{ fontSize: 11, color: '#64748b', fontWeight: 500 }}>{label}</div>
      <div
        style={{
          fontSize: 15,
          fontWeight: 700,
          color,
          marginTop: 2,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {formatMoney(value)}
      </div>
      {hint && (
        <div style={{ fontSize: 10, color: '#94a3b8', marginTop: 2, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {hint}
        </div>
      )}
    </div>
  );
}

function CenterMsg({ children, color }: { children: React.ReactNode; color: string }) {
  return (
    <div
      style={{
        height: '100%',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color,
        fontSize: 13,
        padding: 16,
        textAlign: 'center',
      }}
    >
      {children}
    </div>
  );
}
