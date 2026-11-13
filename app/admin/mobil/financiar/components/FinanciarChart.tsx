// ==================================================================
// CALEA: app/admin/mobil/financiar/components/FinanciarChart.tsx
// DATA: 01.05.2026 (Faza 4) — ACTUALIZAT 13.11.2026
// DESCRIERE: Wrapper mobil peste graficul comun CashflowChart (cu filtre de perioadă).
//            Aceeași componentă e folosită și pe /admin (desktop).
// ==================================================================

'use client';

import CashflowChart from '@/app/components/financiar/CashflowChart';

export default function FinanciarChart() {
  return <CashflowChart variant="mobile" title="Cashflow" />;
}
