function kpiClean(s: any): string {
  return String(s ?? "")
    .normalize("NFD").replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^\w]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

function kpiPickKey(obj: Record<string, any>, fragments: string[]): string {
  const keys = Object.keys(obj);
  const f = fragments.map(kpiClean);
  return keys.find(k => f.every(seg => k.includes(seg))) || "";
}

function kpiNorm(s: any): string {
  return kpiClean(String(s ?? "").trim());
}

function kpiEsSinDato(s: any): boolean {
  const v = kpiNorm(s);
  return v === "" || v === "sin_dato" || v === "sin_datos" || v === "si_datos" || v === "1800_01_01";
}

function buildFirstClean(rowsRaw: Record<string, any>[]): Record<string, true> {
  const allKeys = new Set<string>();
  for (const row of rowsRaw) { Object.keys(row).forEach(k => allKeys.add(kpiClean(k))); }
  const firstClean: Record<string, true> = {};
  allKeys.forEach(k => { firstClean[k] = true; });
  return firstClean;
}

function normalizeRows(rowsRaw: Record<string, any>[]): Record<string, any>[] {
  return rowsRaw.map(r => {
    const o: Record<string, any> = {};
    Object.keys(r).forEach(k => { o[kpiClean(k)] = r[k]; });
    return o;
  });
}

export function calcularNumeradorGinecologia(rowsRaw: Record<string, any>[]): number {
  if (!rowsRaw?.length) return 0;

  const firstClean = buildFirstClean(rowsRaw);
  const keyRiesgo = kpiPickKey(firstClean, ["clasificaci", "riesgo"]);
  const keyGine1 = kpiPickKey(firstClean, ["ginecolog", "primera"])
    || kpiPickKey(firstClean, ["atenci", "especializada", "ginecolog"]);

  if (!keyRiesgo || !keyGine1) {
    console.error("Columnas clave no encontradas. Riesgo:", keyRiesgo, "Ginecología:", keyGine1);
    return 0;
  }

  const rows = normalizeRows(rowsRaw);
  let numerador = 0;
  for (const row of rows) {
    if (kpiNorm(row[keyRiesgo]) === "alto_riesgo_obstetrico" && !kpiEsSinDato(row[keyGine1])) {
      numerador++;
    }
  }
  return numerador;
}

export function calcularDenominadorGinecologia(rowsRaw: Record<string, any>[]): number {
  if (!rowsRaw?.length) return 0;

  const firstClean = buildFirstClean(rowsRaw);
  const keyRiesgo = kpiPickKey(firstClean, ["clasificaci", "riesgo"]);

  if (!keyRiesgo) {
    console.error("Columna de riesgo no encontrada.");
    return 0;
  }

  const rows = normalizeRows(rowsRaw);
  let denominador = 0;
  for (const row of rows) {
    if (kpiNorm(row[keyRiesgo]) === "alto_riesgo_obstetrico") {
      denominador++;
    }
  }
  return denominador;
}
