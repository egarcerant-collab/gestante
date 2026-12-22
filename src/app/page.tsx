"use client";

import { useState, useEffect, useRef } from 'react';
import * as XLSX from "xlsx";
import { saveAs } from 'file-saver';
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { calcularNumeradorGinecologia, calcularDenominadorGinecologia } from '@/lib/kpi-helpers';
import { generarInformePDF } from '@/lib/informe-riesgo-pdf';
import type { InformeDatos, PdfImages } from '@/lib/informe-riesgo-pdf';
import JSZip from 'jszip';
import type { KpiResults } from '@/lib/types';
import { MonthlyKpiChart } from '@/components/charts/MonthlyKpiChart';
import { Carousel, CarouselContent, CarouselItem, CarouselNext, CarouselPrevious } from "@/components/ui/carousel";
import html2canvas from 'html2canvas';

/**
 * Lee un workbook XLSX y devuelve filas con encabezados correctos.
 * Soporta dos formatos:
 *  - Hoja1 (enero/febrero): una sola fila de encabezados, datos desde fila 1.
 *  - DATA (marzo+): dos filas de encabezados (fila 2=sección, fila 3=subcolumna),
 *    datos desde fila 4.  Genera nombres concatenados iguales a los de Hoja1.
 */
function readWorkbookRows(workbook: any): any[] {
  // 1. Intentar Hoja1 (formato enero/febrero)
  if (workbook.SheetNames.includes('Hoja1')) {
    const ws = workbook.Sheets['Hoja1'];
    const raw: any[][] = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' }) as any[][];
    if (raw.length > 100) {
      return XLSX.utils.sheet_to_json(ws, { raw: false, dateNF: 'dd/mm/yyyy' });
    }
  }

  // 2. Intentar DATA o GESTANTES ACTIVAS (mismo formato: 4 filas encabezado, datos desde fila 4)
  const dataSheetName = ['DATA', 'GESTANTES ACTIVAS'].find(n => workbook.SheetNames.includes(n));
  if (dataSheetName) {
    const ws = workbook.Sheets[dataSheetName];
    // Truncar rango si tiene columnas vacías hasta el máximo de Excel (XFD=16384)
    if (ws['!ref']) {
      const fullRange = XLSX.utils.decode_range(ws['!ref']);
      if (fullRange.e.c > 500) {
        let lastUsedCol = 0;
        for (let r = 2; r <= 3; r++) {
          for (let c = fullRange.e.c; c >= 0; c--) {
            const cell = ws[XLSX.utils.encode_cell({ r, c })];
            if (cell && cell.v !== undefined && String(cell.v).trim() !== '') {
              lastUsedCol = Math.max(lastUsedCol, c);
              break;
            }
          }
        }
        if (lastUsedCol > 0) {
          ws['!ref'] = XLSX.utils.encode_range({ s: fullRange.s, e: { r: fullRange.e.r, c: lastUsedCol } });
        }
      }
    }
    const raw: any[][] = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' }) as any[][];
    if (raw.length > 50) {
      const secRow: string[] = raw[2] as string[];
      const subRow: string[] = raw[3] as string[];
      const headers: string[] = [];
      let lastSec = '';
      for (let c = 0; c < secRow.length; c++) {
        const sec = String(secRow[c] ?? '').trim();
        const sub = String(subRow[c] ?? '').trim();
        if (sec) lastSec = sec;
        let h = '';
        if (sec && sub) h = `${sec}_${sub}`;
        else if (!sec && sub) h = lastSec ? `${lastSec}_${sub}` : sub;
        else if (sec) h = sec;
        else h = `col_${c}`;
        headers.push(h.replace(/\s+/g, '_'));
      }
      const rows: any[] = [];
      for (let r = 4; r < raw.length; r++) {
        const row = raw[r];
        if (!Array.isArray(row) || !row.some((v: any) => String(v).trim() !== '')) continue;
        const obj: any = {};
        headers.forEach((h, i) => { obj[h] = row[i] ?? ''; });
        rows.push(obj);
      }
      if (rows.length > 0) return rows;
    }
  }

  // 3. Fallback: primera hoja disponible
  const ws = workbook.Sheets[workbook.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { raw: false, dateNF: 'dd/mm/yyyy' });
}

// Desde septiembre 2026: solo "positivo" o "negativo" son resultados válidos (VIH, Sífilis, HB, Chagas)
const esPosNeg = (v: any): boolean => {
  const s = String(v ?? '').toLowerCase().trim();
  return s === 'positivo' || s === 'negativo';
};
// Toxoplasma desde septiembre: cualquier resultado EXCEPTO NA, vacío o fechas inválidas
const esToxoValido = (v: any): boolean => {
  const s = String(v ?? '').toLowerCase().trim();
  if (s === '' || s === 'na') return false;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return false;
  return true;
};
// Odontología/Nutrición desde septiembre: fecha válida != vacío ni 1800-01-01
const esFechaValida = (v: any): boolean => {
  const s = String(v ?? '').trim();
  return s !== '' && s !== '1800-01-01';
};
const metodoNuevoLab = (monthNum: number) => monthNum >= 8; // 8 = septiembre (índice 0)

const availableFiles = {
  "2026": {
    "ENERO": "/BASES/2026/ENERO/enero.xlsx",
    "FEBRERO": "/BASES/2026/FEBRERO/febrero.xlsx",
    "MARZO": "/BASES/2026/MARZO/marzo.xlsx",
    "ABRIL": "/BASES/2026/ABRIL/abril.xlsx",
    "MAYO": "/BASES/2026/MAYO/mayo.xlsx",
    "JUNIO": "/BASES/2026/JUNIO/junio.xlsx",
    "JULIO": "/BASES/2026/JULIO/julio.xlsx",
    "AGOSTO": "/BASES/2026/AGOSTO/agosto.xlsx",
    "SEPTIEMBRE": "/BASES/2026/SEPTIEMBRE/septiembre.xlsx",
    "OCTUBRE": "/BASES/2026/OCTUBRE/octubre.xlsx",
    "NOVIEMBRE": "/BASES/2026/NOVIEMBRE/noviembre.xlsx",
  },
};

const monthNameToNumber: { [key: string]: number } = {
    "ENERO": 0, "FEBRERO": 1, "MARZO": 2, "ABRIL": 3, "MAYO": 4, "JUNIO": 5,
    "JULIO": 6, "AGOSTO": 7, "SEPTIEMBRE": 8, "OCTUBRE": 9, "NOVIEMBRE": 10, "DICIEMBRE": 11
};

type ChartDataItem = {
  name: string;
  [key: string]: number | string;
};

// Function to convert Excel serial date to JS Date
const excelSerialDateToJSDate = (serial: number) => {
    const utc_days = Math.floor(serial - 25569);
    const utc_value = utc_days * 86400;
    const date_info = new Date(utc_value * 1000);

    const fractional_day = serial - Math.floor(serial) + 0.0000001;

    let total_seconds = Math.floor(86400 * fractional_day);
    const seconds = total_seconds % 60;
    total_seconds -= seconds;

    const hours = Math.floor(total_seconds / (60 * 60));
    const minutes = Math.floor(total_seconds / 60) % 60;
    
    // Create date in UTC to avoid timezone issues
    return new Date(Date.UTC(date_info.getUTCFullYear(), date_info.getUTCMonth(), date_info.getUTCDate(), hours, minutes, seconds));
};


export default function KpiPage() {
  const [selectedFile, setSelectedFile] = useState<string>("");
  const [selectedYear, setSelectedYear] = useState<string>("");
  const [selectedMonth, setSelectedMonth] = useState<string>("");
  const [months, setMonths] = useState<string[]>([]);

  const [kpiResult, setKpiResult] = useState<number | null>(null);
  const [gestantesControlResult, setGestantesControlResult] = useState<number | null>(null);
  const [controlPercentageResult, setControlPercentageResult] = useState<number | null>(null);
  const [examenesVihCompletosResult, setExamenesVihCompletosResult] = useState<number | null>(null);
  const [resultadoTamizajeVihResult, setResultadoTamizajeVihResult] = useState<number | null>(null);
  const [examenesSifilisCompletosResult, setExamenesSifilisCompletosResult] = useState<number | null>(null);
  const [resultadoTamizajeSifilisResult, setResultadoTamizajeSifilisResult] = useState<number | null>(null);
  const [toxoplasmaValidosResult, setToxoplasmaValidosResult] = useState<number | null>(null);
  const [resultadoToxoplasmaResult, setResultadoToxoplasmaResult] = useState<number | null>(null);
  const [examenesHbCompletosResult, setExamenesHbCompletosResult] = useState<number | null>(null);
  const [resultadoTamizajeHbResult, setResultadoTamizajeHbResult] = useState<number | null>(null);
  const [chagasResultadosValidosResult, setChagasResultadosValidosResult] = useState<number | null>(null);
  const [resultadoChagasResult, setResultadoChagasResult] = useState<number | null>(null);
  const [ecografiasValidasResult, setEcografiasValidasResult] = useState<number | null>(null);
  const [resultadoEcografiasResult, setResultadoEcografiasResult] = useState<number | null>(null);
  const [nutricionResult, setNutricionResult] = useState<number | null>(null);
  const [resultadoNutricionResult, setResultadoNutricionResult] = useState<number | null>(null);
  const [odontologiaResult, setOdontologiaResult] = useState<number | null>(null);
  const [resultadoOdontologiaResult, setResultadoOdontologiaResult] = useState<number | null>(null);
  const [ginecologiaResult, setGinecologiaResult] = useState<number | null>(null);
  const [denominadorGinecologiaResult, setDenominadorGinecologiaResult] = useState<number | null>(null);
  const [porcentajeGinecologiaResult, setPorcentajeGinecologiaResult] = useState<number | null>(null);
  const [controlesEnMes, setControlesEnMes] = useState<number | null>(null);
  const [controlesFueraMes, setControlesFueraMes] = useState<number | null>(null);
  const [proporcion32SemResult, setProporcion32SemResult] = useState<number | null>(null);
  const [numerador32SemResult, setNumerador32SemResult] = useState<number | null>(null);
  const [denominador32SemResult, setDenominador32SemResult] = useState<number | null>(null);
  const [anemiaResult, setAnemiaResult] = useState<number | null>(null);
  const [proporcionAnemiaResult, setProporcionAnemiaResult] = useState<number | null>(null);

  const [departments, setDepartments] = useState<string[]>([]);
  const [municipalities, setMunicipalities] = useState<string[]>([]);
  const [ipsList, setIpsList] = useState<string[]>([]);
  const [selectedDepartment, setSelectedDepartment] = useState<string>("");
  const [selectedMunicipality, setSelectedMunicipality] = useState<string>("");
  const [selectedIps, setSelectedIps] = useState<string>("");
  
  const [allData, setAllData] = useState<any[]>([]);
  const [filterData, setFilterData] = useState<any[]>([]);

  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [hasCalculated, setHasCalculated] = useState(false);

  const [chartData, setChartData] = useState<ChartDataItem[]>([]);
  const [isChartLoading, setIsChartLoading] = useState(false);

  // Modal de firmante para PDFs
  const [showFirmanteModal, setShowFirmanteModal] = useState(false);
  const [firmanteNombre, setFirmanteNombre] = useState('');
  const [firmanteCargo, setFirmanteCargo] = useState('');
  const [firmanteImageDataUrl, setFirmanteImageDataUrl] = useState<string>('');
  const [pendingPdfAction, setPendingPdfAction] = useState<'single' | 'bulk' | null>(null);
  const [selectedDeptsModal, setSelectedDeptsModal] = useState<string[]>(['CESAR', 'LA GUAJIRA', 'MAGDALENA']);
  const firmanteFileRef = useRef<HTMLInputElement>(null);

  const DEPARTAMENTOS = ['CESAR', 'LA GUAJIRA', 'MAGDALENA'];

  const chartContainerRef = useRef<HTMLDivElement>(null);
  
  useEffect(() => {
    if (hasCalculated) {
      calculateKpi();
    }
  }, [selectedDepartment, selectedMunicipality, selectedIps]);

  const cleanHeader = (h: string) =>
    String(h || "")
      .normalize("NFD").replace(/\p{Diacritic}/gu, "")
      .toLowerCase()
      .replace(/\s+/g, "_")
      .replace(/[^\w]/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_|_$/g, "");

  const calculateKpi = async (isInitialRun = false) => {
    if (!selectedFile) {
      setError("Por favor, selecciona un archivo para analizar.");
      return;
    }

    setIsLoading(true);
    setError(null);
    setKpiResult(null);
    setGestantesControlResult(null);
    setControlPercentageResult(null);
    setExamenesVihCompletosResult(null);
    setResultadoTamizajeVihResult(null);
    setExamenesSifilisCompletosResult(null);
    setResultadoTamizajeSifilisResult(null);
    setToxoplasmaValidosResult(null);
    setResultadoToxoplasmaResult(null);
    setExamenesHbCompletosResult(null);
    setResultadoTamizajeHbResult(null);
    setChagasResultadosValidosResult(null);
    setResultadoChagasResult(null);
    setEcografiasValidasResult(null);
    setResultadoEcografiasResult(null);
    setNutricionResult(null);
    setResultadoNutricionResult(null);
    setOdontologiaResult(null);
    setResultadoOdontologiaResult(null);
    setGinecologiaResult(null);
    setDenominadorGinecologiaResult(null);
    setPorcentajeGinecologiaResult(null);
    setControlesEnMes(null);
    setControlesFueraMes(null);
    setProporcion32SemResult(null);
    setNumerador32SemResult(null);
    setDenominador32SemResult(null);
    setAnemiaResult(null);
    setProporcionAnemiaResult(null);

    if (isInitialRun) {
      setHasCalculated(false);
    }

    try {
      let jsonData: any[] = allData;

      if (isInitialRun || allData.length === 0 || allData[0]?.__sourcePath !== selectedFile) {
        const response = await fetch(selectedFile);
        if (!response.ok) {
          throw new Error(`No se pudo encontrar el archivo en la ruta especificada. Status: ${response.status}`);
        }
        let workbook;
        if (selectedFile.endsWith('.csv')) {
          const text = await response.text();
          workbook = XLSX.read(text, { type: 'string' });
        } else {
          const data = await response.arrayBuffer();
          workbook = XLSX.read(data, { type: 'array' });
        }
        jsonData = readWorkbookRows(workbook);
        jsonData.forEach(row => row.__sourcePath = selectedFile);
        setAllData(jsonData);
      }
      
      if (jsonData.length === 0) {
        setError("El archivo está vacío o no tiene el formato correcto.");
        setIsLoading(false);
        return;
      }
      
      const pickHeader = (rowObj: Record<string, any>, includes: string[]) => {
        const keys = Object.keys(rowObj);
        return keys.find(k => includes.every(frag => k.includes(frag))) || "";
      };

      const firstClean: any = {};
      const originalHeaders: Record<string, string> = {};
      for (const k in jsonData[0]) {
        const cleanedK = cleanHeader(k);
        firstClean[cleanedK] = jsonData[0][k];
        originalHeaders[cleanedK] = k;
      }
      
      const departmentHeaderRaw = originalHeaders[pickHeader(firstClean, ["departamento_residencia"])];
      const municipalityHeaderRaw = originalHeaders[pickHeader(firstClean, ["municipio_de_residencia"])];
      const ipsHeaderRaw = originalHeaders[pickHeader(firstClean, ["nombre", "ips", "primaria"])];


      if (isInitialRun) {
        const filters: {depts: Set<string>, munis: Set<string>, ips: Set<string>} = {
            depts: new Set(),
            munis: new Set(),
            ips: new Set(),
        };

        const filterRelation: any[] = [];
        
        jsonData.forEach(row => {
          const dept = String(row[departmentHeaderRaw] || '').trim().replace(/\s+/g, ' ').toUpperCase();
          const muni = String(row[municipalityHeaderRaw] || '').trim().replace(/\s+/g, ' ').toUpperCase();
          const ips = String(row[ipsHeaderRaw] || '').trim().replace(/\s+/g, ' ').toUpperCase();
          if (dept) filters.depts.add(dept);
          if (muni) filters.munis.add(muni);
          if (ips) filters.ips.add(ips);
          
          if(dept && muni && ips) {
              filterRelation.push({ dept, muni, ips });
          }
        });
        
        setDepartments(Array.from(filters.depts).sort());
        setMunicipalities(Array.from(filters.munis).sort());
        setIpsList(Array.from(filters.ips).sort());
        setFilterData(filterRelation);
      }
      
      const filteredData = jsonData.filter(row => {
          const rowDept = String(row[departmentHeaderRaw] || '').trim().replace(/\s+/g, ' ').toUpperCase();
          const rowMuni = String(row[municipalityHeaderRaw] || '').trim().replace(/\s+/g, ' ').toUpperCase();
          const rowIps = String(row[ipsHeaderRaw] || '').trim().replace(/\s+/g, ' ').toUpperCase();
          
          const deptMatch = !selectedDepartment || rowDept === selectedDepartment;
          const muniMatch = !selectedMunicipality || rowMuni === selectedMunicipality;
          const ipsMatch = !selectedIps || rowIps === selectedIps;

          return deptMatch && muniMatch && ipsMatch;
      });

      const controlHeader = pickHeader(firstClean, ["identificacion"]);
      const captacionHeader = pickHeader(firstClean, ["edad", "gest", "inicio", "control"]);
      const vih1Header = pickHeader(firstClean, ["vih", "resultado", "primer"]);
      const vih2Header = pickHeader(firstClean, ["vih", "resultado", "segundo"]);
      const vih3Header = pickHeader(firstClean, ["vih", "resultado", "tercer"]);
      const sifilis1Header = pickHeader(firstClean, ["sifilis", "resultado", "primera"]);
      const sifilis2Header = pickHeader(firstClean, ["sifilis", "resultado", "segunda"]);
      const sifilis3Header = pickHeader(firstClean, ["sifilis", "resultado", "tercera"]);
      const toxoplasmaHeader = pickHeader(firstClean, ["toxoplasma", "resultado"]);
      const hbResultadoHeader = pickHeader(firstClean, ["hepatitis", "b", "resultado"]);
      const hbFechaHeader = pickHeader(firstClean, ["hepatitis", "b", "fecha"]);
      const chagasHeader = pickHeader(firstClean, ["chagas", "resultado"]);
      const eco1Header = pickHeader(firstClean, ["ecografia", "translucencia"]);
      const eco2Header = pickHeader(firstClean, ["ecografia", "anomalias"]);
      const eco3Header = pickHeader(firstClean, ["ecografia", "otras"]);
      const nutricionHeader = pickHeader(firstClean, ["nutricion"]);
      const odontologiaHeader = pickHeader(firstClean, ["odontolog", "fecha"]) || pickHeader(firstClean, ["odontolog"]);
      const ultimoControlHeader = pickHeader(firstClean, ["ultimo", "control", "prenatal"]);
      const edadGestacionalHeader = pickHeader(firstClean, ["edad", "gestacional", "actual"]);
      const numControlesHeader = pickHeader(firstClean, ["numero", "total", "controles", "prenatal"]);
      const hb1Header = pickHeader(firstClean, ["hemoglobin", "resultado", "1ra"]);
      const hb2Header = pickHeader(firstClean, ["hemoglobin", "resultado", "2da"]);
      const hb3Header = pickHeader(firstClean, ["hemoglobin", "resultado", "3ra"]);
      const controlFechaHeaders = [
        'fecha_1er_control', 'fecha_2do_control', 'fecha_3er_control',
        'fecha_4to_control', 'fecha_5to_control', 'fecha_6to_control',
        'fecha_7mo_control', 'fecha_8vo_control', 'fecha_9no_control'
      ].map(frag => pickHeader(firstClean, [frag])).filter(h => h !== '');
      
      let captacionCount = 0;
      let controlCount = 0;
      let sinDatosVihCount = 0;
      let sinDatosSifilisCount = 0;
      let sinDatosToxoplasmaCount = 0;
      let sinDatosHbCount = 0;
      let sinDatosChagasCount = 0;
      let sinDatosEcografiaCount = 0;
      let sinDatosNutricionCount = 0;
      let sinDatosOdontologiaCount = 0;
      let inPeriodCount = 0;
      let outOfPeriodCount = 0;
      let numer32Sem = 0;
      let denom32Sem = 0;
      let anemiaCount = 0;
      const totalRegistros = filteredData.length;

      const numeradorGinecologia = calcularNumeradorGinecologia(filteredData);
      setGinecologiaResult(numeradorGinecologia);

      const denominadorGinecologia = calcularDenominadorGinecologia(filteredData);
      setDenominadorGinecologiaResult(denominadorGinecologia);

      if (denominadorGinecologia > 0) {
        setPorcentajeGinecologiaResult((numeradorGinecologia / denominadorGinecologia) * 100);
      } else {
        setPorcentajeGinecologiaResult(0);
      }

      const selectedMonthName = selectedMonth.toUpperCase().trim() || '';
      const selectedMonthNumber = monthNameToNumber[selectedMonthName];
      const yearFromPath = selectedFile.match(/\/(\d{4})\//)?.[1];
      const yearNumber = yearFromPath ? parseInt(yearFromPath, 10) : parseInt(selectedYear || "0", 10);

      if (!yearNumber || isNaN(yearNumber)) {
        setError("No se pudo determinar el año. Selecciona un año en la interfaz.");
        setIsLoading(false);
        return;
      }

      filteredData.forEach((row: any) => {
        const cleanedRow: { [key: string]: any } = {};
        for (const key in row) {
            cleanedRow[cleanHeader(key)] = row[key];
        }

        const controlValue = cleanedRow[controlHeader];
        if (controlValue !== undefined && controlValue !== "") {
            controlCount++;
        }
        
        const captacionValue = cleanedRow[captacionHeader];
        if (captacionValue !== undefined && captacionValue !== "" && !isNaN(parseFloat(captacionValue)) && parseFloat(captacionValue) < 10) {
          captacionCount++;
        }

        const sd = (v: string) => v.trim() === '' || v.includes("sin datos") || v.includes("sin dato");
        const usarNuevoLab = metodoNuevoLab(selectedMonthNumber);

        const vih1Value = String(cleanedRow[vih1Header] || '').toLowerCase();
        const vih2Value = String(cleanedRow[vih2Header] || '').toLowerCase();
        const vih3Value = String(cleanedRow[vih3Header] || '').toLowerCase();
        if (usarNuevoLab) {
          if (esPosNeg(vih1Value) || esPosNeg(vih2Value) || esPosNeg(vih3Value)) sinDatosVihCount++;
        } else {
          if (sd(vih1Value) && sd(vih2Value) && sd(vih3Value)) sinDatosVihCount++;
        }

        const sif1Value = String(cleanedRow[sifilis1Header] || '').toLowerCase().trim();
        const sif2Value = String(cleanedRow[sifilis2Header] || '').toLowerCase().trim();
        const sif3Value = String(cleanedRow[sifilis3Header] || '').toLowerCase().trim();
        if (usarNuevoLab) {
          if (esPosNeg(sif1Value) || esPosNeg(sif2Value) || esPosNeg(sif3Value)) sinDatosSifilisCount++;
        } else {
          if (sd(sif1Value) && sd(sif2Value) && sd(sif3Value)) sinDatosSifilisCount++;
        }

        const toxoplasmaValue = String(cleanedRow[toxoplasmaHeader] || '').toLowerCase().trim();
        if (usarNuevoLab) {
          if (esToxoValido(toxoplasmaValue)) sinDatosToxoplasmaCount++;
        } else {
          if (sd(toxoplasmaValue)) sinDatosToxoplasmaCount++;
        }

        const hbResultadoValue = String(cleanedRow[hbResultadoHeader] || '').toLowerCase().trim();
        const hbFechaValue = cleanedRow[hbFechaHeader];
        if (usarNuevoLab) {
          if (esPosNeg(hbResultadoValue)) sinDatosHbCount++;
        } else {
          if (sd(hbResultadoValue) && !(hbFechaValue === undefined || hbFechaValue === "")) sinDatosHbCount++;
        }

        const chagasValue = String(cleanedRow[chagasHeader] || '').toLowerCase().trim();
        if (usarNuevoLab) {
          if (esPosNeg(chagasValue)) sinDatosChagasCount++;
        } else {
          if (sd(chagasValue)) sinDatosChagasCount++;
        }

        const eco1Value = String(cleanedRow[eco1Header] || '').toLowerCase().trim();
        const eco2Value = String(cleanedRow[eco2Header] || '').toLowerCase().trim();
        const eco3Value = String(cleanedRow[eco3Header] || '').toLowerCase().trim();
        if (usarNuevoLab
          ? (!esFechaValida(cleanedRow[eco1Header]) && !esFechaValida(cleanedRow[eco2Header]) && !esFechaValida(cleanedRow[eco3Header]))
          : (sd(eco1Value) && sd(eco2Value) && sd(eco3Value))) {
            sinDatosEcografiaCount++;
        }

        const nutricionValue = String(cleanedRow[nutricionHeader] || '').toLowerCase().trim();
        if (usarNuevoLab ? !esFechaValida(cleanedRow[nutricionHeader]) : sd(nutricionValue)) {
            sinDatosNutricionCount++;
        }

        const odontologiaValue = String(cleanedRow[odontologiaHeader] || '').toLowerCase().trim();
        if (usarNuevoLab ? !esFechaValida(cleanedRow[odontologiaHeader]) : sd(odontologiaValue)) {
            sinDatosOdontologiaCount++;
        }

        let ultimoControlValue = cleanedRow[ultimoControlHeader];
        if (!ultimoControlValue && controlFechaHeaders.length > 0) {
          for (let i = controlFechaHeaders.length - 1; i >= 0; i--) {
            const v = cleanedRow[controlFechaHeaders[i]];
            if (v !== undefined && v !== '') { ultimoControlValue = v; break; }
          }
        }
        if (ultimoControlValue) {
            let date: Date | null = null;
            if (typeof ultimoControlValue === 'number') {
                date = excelSerialDateToJSDate(ultimoControlValue);
            } else if (typeof ultimoControlValue === 'string') {
                const numVal = parseFloat(ultimoControlValue);
                if (!isNaN(numVal) && !ultimoControlValue.includes('/')) {
                    date = excelSerialDateToJSDate(numVal);
                } else {
                    const parts = ultimoControlValue.split('/');
                    if (parts.length === 3) {
                        const day = parseInt(parts[0], 10);
                        const month = parseInt(parts[1], 10) - 1;
                        const year = parseInt(parts[2], 10);
                        if (!isNaN(day) && !isNaN(month) && !isNaN(year)) {
                             date = new Date(Date.UTC(year, month, day));
                        }
                    }
                }
            }
            
            if (date instanceof Date && !isNaN(date.getTime())) {
                if (date.getUTCFullYear() === yearNumber && date.getUTCMonth() === selectedMonthNumber) {
                    inPeriodCount++;
                } else {
                    outOfPeriodCount++;
                }
            }
        }

        // KPI: proporción gestantes ≥32 sem con ≥4 controles
        const edadGest = parseFloat(String(cleanedRow[edadGestacionalHeader] ?? ''));
        const numControles = parseInt(String(cleanedRow[numControlesHeader] ?? ''));
        if (!isNaN(edadGest) && edadGest >= 32) {
          denom32Sem++;
          if (!isNaN(numControles) && numControles >= 4) numer32Sem++;
        }

        // KPI: Proporción gestantes con Anemia (cualquier Hb ≤11)
        const hb1Val = parseFloat(String(cleanedRow[hb1Header] ?? ''));
        const hb2Val = parseFloat(String(cleanedRow[hb2Header] ?? ''));
        const hb3Val = parseFloat(String(cleanedRow[hb3Header] ?? ''));
        if ((!isNaN(hb1Val) && hb1Val <= 11) || (!isNaN(hb2Val) && hb2Val <= 11) || (!isNaN(hb3Val) && hb3Val <= 11)) {
          anemiaCount++;
        }
      });

      setKpiResult(captacionCount);
      setGestantesControlResult(controlCount);
      
      const usarNuevoLabPost = metodoNuevoLab(selectedMonthNumber);
      // Nuevo método (sep+): sinDatos* acumuló conteos pos/neg directamente
      // Método anterior: válidos = total - sinDatos
      const examenesVihCompletos = usarNuevoLabPost ? sinDatosVihCount : totalRegistros - sinDatosVihCount;
      setExamenesVihCompletosResult(examenesVihCompletos);

      const examenesSifilisCompletos = usarNuevoLabPost ? sinDatosSifilisCount : totalRegistros - sinDatosSifilisCount;
      setExamenesSifilisCompletosResult(examenesSifilisCompletos);

      const toxoplasmaValidos = usarNuevoLabPost ? sinDatosToxoplasmaCount : totalRegistros - sinDatosToxoplasmaCount;
      setToxoplasmaValidosResult(toxoplasmaValidos);

      const examenesHbCompletos = usarNuevoLabPost ? sinDatosHbCount : totalRegistros - sinDatosHbCount;
      setExamenesHbCompletosResult(examenesHbCompletos);

      const chagasResultadosValidos = usarNuevoLabPost ? sinDatosChagasCount : totalRegistros - sinDatosChagasCount;
      setChagasResultadosValidosResult(chagasResultadosValidos);

      const ecografiasValidas = totalRegistros - sinDatosEcografiaCount;
      setEcografiasValidasResult(ecografiasValidas);

      const nutricionValidos = totalRegistros - sinDatosNutricionCount;
      setNutricionResult(nutricionValidos);

      const odontologiaValidos = totalRegistros - sinDatosOdontologiaCount;
      setOdontologiaResult(odontologiaValidos);
      
      if (controlCount > 0) {
        setControlPercentageResult((captacionCount / controlCount) * 100);
        setResultadoTamizajeVihResult((examenesVihCompletos / controlCount) * 100);
        setResultadoTamizajeSifilisResult((examenesSifilisCompletos / controlCount) * 100);
        setResultadoToxoplasmaResult((toxoplasmaValidos / controlCount) * 100);
        setResultadoTamizajeHbResult((examenesHbCompletos / controlCount) * 100);
        setResultadoChagasResult((chagasResultadosValidos / controlCount) * 100);
        setResultadoEcografiasResult((ecografiasValidas / controlCount) * 100);
        setResultadoNutricionResult((nutricionValidos / controlCount) * 100);
        setResultadoOdontologiaResult((odontologiaValidos / controlCount) * 100);
      } else {
        setControlPercentageResult(0);
        setResultadoTamizajeVihResult(0);
        setResultadoTamizajeSifilisResult(0);
        setResultadoToxoplasmaResult(0);
        setResultadoTamizajeHbResult(0);
        setResultadoChagasResult(0);
        setResultadoEcografiasResult(0);
        setResultadoNutricionResult(0);
        setResultadoOdontologiaResult(0);
      }

      setControlesEnMes(inPeriodCount);
      setControlesFueraMes(outOfPeriodCount);
      setNumerador32SemResult(numer32Sem);
      setDenominador32SemResult(denom32Sem);
      setProporcion32SemResult(denom32Sem > 0 ? (numer32Sem / denom32Sem) * 100 : 0);
      setAnemiaResult(anemiaCount);
      setProporcionAnemiaResult(controlCount > 0 ? (anemiaCount / controlCount) * 100 : 0);
      setHasCalculated(true);

    } catch (err: any) {
      console.error(err);
      setAllData([]);
      setError(err.message || "Ocurrió un error al leer o procesar el archivo. Asegúrate de que el formato sea correcto y que las columnas necesarias existan.");
    } finally {
      setIsLoading(false);
    }
  };

  const handleYearChange = (year: string) => {
    setSelectedYear(year);
    const yearMonths = (availableFiles as any)[year] ? Object.keys((availableFiles as any)[year]) : [];
    setMonths(yearMonths);
    setSelectedFile("");
    setSelectedMonth("");
    resetAll();
    setChartData([]);
  };

  const handleGenerateChart = async () => {
    if (!selectedYear || !months || months.length === 0) {
      setChartData([]);
      return;
    }
    
    setIsChartLoading(true);
    const dataPromises = months.map(async (monthName) => {
      try {
        const filePath = (availableFiles as any)[selectedYear]?.[monthName];
        if (!filePath) return null;

        const response = await fetch(filePath);
        if (!response.ok) return null;
        let workbook;
        if (filePath.endsWith('.csv')) {
          const text = await response.text();
          workbook = XLSX.read(text, { type: 'string' });
        } else {
          const data = await response.arrayBuffer();
          workbook = XLSX.read(data, { type: 'array' });
        }
        const jsonData: any[] = readWorkbookRows(workbook);
        
        const defaultResult = { 
            name: monthName, 
            'Captación Oportuna': 0,
            'Tamizaje VIH': 0,
            'Tamizaje Sífilis': 0,
            'Tamizaje Toxoplasma': 0,
            'Tamizaje Hepatitis B': 0,
            'Tamizaje Chagas': 0,
            'Ecografías': 0,
            'Nutrición': 0,
            'Odontología': 0,
        };
        if (jsonData.length === 0) return defaultResult;


        const firstClean: any = {};
        Object.keys(jsonData[0]).forEach(k => { firstClean[cleanHeader(k)] = jsonData[0][k]; });
        
        const pickHeader = (rowObj: Record<string, any>, includes: string[]) => {
          const keys = Object.keys(rowObj);
          return keys.find(k => includes.every(frag => k.includes(frag))) || "";
        };

        const controlHeader = pickHeader(firstClean, ["identificacion"]);
        const captacionHeader = pickHeader(firstClean, ["edad", "gest", "inicio", "control"]);
        const vih1Header = pickHeader(firstClean, ["vih", "resultado", "primer"]);
        const vih2Header = pickHeader(firstClean, ["vih", "resultado", "segundo"]);
        const vih3Header = pickHeader(firstClean, ["vih", "resultado", "tercer"]);
        const sifilis1Header = pickHeader(firstClean, ["sifilis", "resultado", "primera"]);
        const sifilis2Header = pickHeader(firstClean, ["sifilis", "resultado", "segunda"]);
        const sifilis3Header = pickHeader(firstClean, ["sifilis", "resultado", "tercera"]);
        const toxoplasmaHeader = pickHeader(firstClean, ["toxoplasma", "resultado"]);
        const hbResultadoHeader = pickHeader(firstClean, ["hepatitis", "b", "resultado"]);
        const hbFechaHeader = pickHeader(firstClean, ["hepatitis", "b", "fecha"]);
        const chagasHeader = pickHeader(firstClean, ["chagas", "resultado"]);
        const eco1Header = pickHeader(firstClean, ["ecografia", "translucencia"]);
        const eco2Header = pickHeader(firstClean, ["ecografia", "anomalias"]);
        const eco3Header = pickHeader(firstClean, ["ecografia", "otras"]);
        const nutricionHeader = pickHeader(firstClean, ["nutricion"]);
        const odontologiaHeader = pickHeader(firstClean, ["odontolog", "fecha"]) || pickHeader(firstClean, ["odontolog"]);
        
        let controlCount = 0;
        let captacionCount = 0;
        let sinDatosVihCount = 0;
        let sinDatosSifilisCount = 0;
        let sinDatosToxoplasmaCount = 0;
        let sinDatosHbCount = 0;
        let sinDatosChagasCount = 0;
        let sinDatosEcografiaCount = 0;
        let sinDatosNutricionCount = 0;
        let sinDatosOdontologiaCount = 0;
        
        jsonData.forEach((row: any) => {
            const cleanedRow: { [key: string]: any } = {};
            for (const key in row) { cleanedRow[cleanHeader(key)] = row[key]; }
            const sd2 = (v: string) => v.trim() === '' || v.includes("sin datos") || v.includes("sin dato");
            if (cleanedRow[controlHeader]) controlCount++;
            if (cleanedRow[captacionHeader] && parseFloat(cleanedRow[captacionHeader]) < 10) captacionCount++;

            if (sd2(String(cleanedRow[vih1Header] || '').toLowerCase()) && sd2(String(cleanedRow[vih2Header] || '').toLowerCase()) && sd2(String(cleanedRow[vih3Header] || '').toLowerCase())) sinDatosVihCount++;
            if (sd2(String(cleanedRow[sifilis1Header] || '').toLowerCase()) && sd2(String(cleanedRow[sifilis2Header] || '').toLowerCase()) && sd2(String(cleanedRow[sifilis3Header] || '').toLowerCase())) sinDatosSifilisCount++;
            if (sd2(String(cleanedRow[toxoplasmaHeader] || '').toLowerCase())) sinDatosToxoplasmaCount++;
            if (sd2(String(cleanedRow[hbResultadoHeader] || '').toLowerCase()) && cleanedRow[hbFechaHeader]) sinDatosHbCount++;
            if (sd2(String(cleanedRow[chagasHeader] || '').toLowerCase())) sinDatosChagasCount++;
            if (sd2(String(cleanedRow[eco1Header] || '').toLowerCase()) && sd2(String(cleanedRow[eco2Header] || '').toLowerCase()) && sd2(String(cleanedRow[eco3Header] || '').toLowerCase())) sinDatosEcografiaCount++;
            if (sd2(String(cleanedRow[nutricionHeader] || '').toLowerCase())) sinDatosNutricionCount++;
            if (sd2(String(cleanedRow[odontologiaHeader] || '').toLowerCase())) sinDatosOdontologiaCount++;
        });

        const totalRegistros = jsonData.length;
        const examenesVihCompletos = totalRegistros - sinDatosVihCount;
        const examenesSifilisCompletos = totalRegistros - sinDatosSifilisCount;
        const toxoplasmaValidos = totalRegistros - sinDatosToxoplasmaCount;
        const examenesHbCompletos = totalRegistros - sinDatosHbCount;
        const chagasResultadosValidos = totalRegistros - sinDatosChagasCount;
        const ecografiasValidas = totalRegistros - sinDatosEcografiaCount;
        const nutricionValidos = totalRegistros - sinDatosNutricionCount;
        const odontologiaValidos = totalRegistros - sinDatosOdontologiaCount;

        return {
            name: monthName,
            'Captación Oportuna': controlCount > 0 ? (captacionCount / controlCount) * 100 : 0,
            'Tamizaje VIH': controlCount > 0 ? (examenesVihCompletos / controlCount) * 100 : 0,
            'Tamizaje Sífilis': controlCount > 0 ? (examenesSifilisCompletos / controlCount) * 100 : 0,
            'Tamizaje Toxoplasma': controlCount > 0 ? (toxoplasmaValidos / controlCount) * 100 : 0,
            'Tamizaje Hepatitis B': controlCount > 0 ? (examenesHbCompletos / controlCount) * 100 : 0,
            'Tamizaje Chagas': controlCount > 0 ? (chagasResultadosValidos / controlCount) * 100 : 0,
            'Ecografías': controlCount > 0 ? (ecografiasValidas / controlCount) * 100 : 0,
            'Nutrición': controlCount > 0 ? (nutricionValidos / controlCount) * 100 : 0,
            'Odontología': controlCount > 0 ? (odontologiaValidos / controlCount) * 100 : 0,
        };

      } catch (error) {
        console.error(`Error processing file for chart: ${monthName}`, error);
        return null;
      }
    });

    const results = (await Promise.all(dataPromises)).filter(Boolean) as ChartDataItem[];
    setChartData(results);
    setIsChartLoading(false);
  };

  const chartGroups = [
      { title: 'Resumen Mensual de Captación', dataKey: 'Captación Oportuna', color: 'hsl(var(--chart-1))' },
      { title: 'Resumen Mensual de Tamizaje VIH', dataKey: 'Tamizaje VIH', color: 'hsl(var(--chart-2))' },
      { title: 'Resumen Mensual de Tamizaje Sífilis', dataKey: 'Tamizaje Sífilis', color: 'hsl(var(--chart-3))' },
      { title: 'Resumen Mensual de Tamizaje Toxoplasma', dataKey: 'Tamizaje Toxoplasma', color: 'hsl(var(--chart-4))' },
      { title: 'Resumen Mensual de Tamizaje Hepatitis B', dataKey: 'Tamizaje Hepatitis B', color: 'hsl(var(--chart-5))' },
      { title: 'Resumen Mensual de Tamizaje Chagas', dataKey: 'Tamizaje Chagas', color: 'hsl(var(--chart-1))' },
      { title: 'Resumen Mensual de Ecografías', dataKey: 'Ecografías', color: 'hsl(var(--chart-2))' },
      { title: 'Resumen Mensual de Nutrición', dataKey: 'Nutrición', color: 'hsl(var(--chart-3))' },
      { title: 'Resumen Mensual de Odontología', dataKey: 'Odontología', color: 'hsl(var(--chart-4))' },
  ];

  const handleFileChange = (value: string) => {
    const month = value;
    const filePath = (availableFiles as any)[selectedYear]?.[month];
    setSelectedFile(filePath || "");
    setSelectedMonth(month);
    setAllData([]);
    setHasCalculated(false);
    setDepartments([]);
    setMunicipalities([]);
    setIpsList([]);
    setSelectedDepartment("");
    setSelectedMunicipality("");
    setSelectedIps("");
  };

  const resetAll = () => {
    setAllData([]);
    setError(null);
    setHasCalculated(false);
    setDepartments([]);
    setMunicipalities([]);
    setIpsList([]);
    setSelectedDepartment("");
    setSelectedMunicipality("");
    setSelectedIps("");
  };
  
  const handleDepartmentChange = (value: string) => {
    const newDept = value === 'todos' ? '' : value;
    setSelectedDepartment(newDept);
    setSelectedMunicipality('');
    setSelectedIps('');
  
    let munis = new Set<string>();
    let ips = new Set<string>();

    if (newDept) {
        filterData.filter(d => d.dept === newDept).forEach(d => {
            munis.add(d.muni);
            ips.add(d.ips);
        });
    } else {
        filterData.forEach(d => {
            munis.add(d.muni);
            ips.add(d.ips);
        });
    }
    setMunicipalities(Array.from(munis).sort());
    setIpsList(Array.from(ips).sort());
  };

  const handleMunicipalityChange = (value: string) => {
    const newMuni = value === 'todos' ? '' : value;
    setSelectedMunicipality(newMuni);
    setSelectedIps('');

    let ips = new Set<string>();
    if(newMuni) {
        filterData.filter(d => d.muni === newMuni).forEach(d => ips.add(d.ips));
    } else {
        const deptFiltered = filterData.filter(d => !selectedDepartment || d.dept === selectedDepartment);
        deptFiltered.forEach(d => ips.add(d.ips));
    }
    setIpsList(Array.from(ips).sort());
  }

  const handleIpsChange = (value: string) => {
    const newIps = value === 'todos' ? '' : value;
    setSelectedIps(newIps);
  }
  
  const prepararDatosParaPdf = (kpiData: KpiResults, ips: string, recomendacionesAI?: string[], analisisAnual?: string, firmante?: { nombre: string; cargo: string; firma?: string }, dept?: string, muni?: string): InformeDatos => {
    const monthName = selectedMonth || 'N/A';
    const vigencia = [monthName, selectedYear].filter(Boolean).join(' ');
    return {
        encabezado: {
            proceso: "Seguimiento a la Gestión del Riesgo en Salud",
            formato: "Informe de Evaluación de Indicadores",
            entidad: [dept, muni, ips].filter(Boolean).join(' / '),
            vigencia,
            lugarFecha: `VALLEDUPAR, ${new Date().toLocaleDateString('es-CO')}`
        },
        referencia: "Análisis de indicadores de gestantes basado en el archivo cargado.",
        analisisResumido: [
            `Total de gestantes en control: ${kpiData.gestantesControlResult}`,
            `Gestantes con captación oportuna: ${kpiData.kpiResult} (${kpiData.controlPercentageResult?.toFixed(1)}%)`,
            `Tamizaje VIH: ${kpiData.examenesVihCompletosResult} (${kpiData.resultadoTamizajeVihResult?.toFixed(1)}%)`,
            `Tamizaje Sífilis: ${kpiData.examenesSifilisCompletosResult} (${kpiData.resultadoTamizajeSifilisResult?.toFixed(1)}%)`,
            `Tamizaje Toxoplasma: ${kpiData.toxoplasmaValidosResult} (${kpiData.resultadoToxoplasmaResult?.toFixed(1)}%)`,
            `Tamizaje Hepatitis B: ${kpiData.examenesHbCompletosResult} (${kpiData.resultadoTamizajeHbResult?.toFixed(1)}%)`,
            `Tamizaje Chagas: ${kpiData.chagasResultadosValidosResult} (${kpiData.resultadoChagasResult?.toFixed(1)}%)`,
            `Ecografías: ${kpiData.ecografiasValidasResult} (${kpiData.resultadoEcografiasResult?.toFixed(1)}%)`,
            `Nutrición: ${kpiData.nutricionResult} (${kpiData.resultadoNutricionResult?.toFixed(1)}%)`,
            `Odontología: ${kpiData.odontologiaResult} (${kpiData.resultadoOdontologiaResult?.toFixed(1)}%)`,
            `Ginecología (alto riesgo): ${kpiData.ginecologiaResult}/${kpiData.denominadorGinecologiaResult} (${kpiData.porcentajeGinecologiaResult?.toFixed(1)}%)`,
        ],
        datosAExtraer: [
            { label: "── Indicadores de Captación ──", valor: "" },
            { label: "Gestantes en Control", valor: String(kpiData.gestantesControlResult) },
            { label: "Captación Oportuna (< 10 sem)", valor: String(kpiData.kpiResult) },
            { label: "% Captación Oportuna", valor: `${kpiData.controlPercentageResult?.toFixed(2)}%` },
            { label: "── Indicadores de Tamizaje VIH ──", valor: "" },
            { label: "Exámenes VIH Completos", valor: String(kpiData.examenesVihCompletosResult) },
            { label: "% Tamizaje VIH", valor: `${kpiData.resultadoTamizajeVihResult?.toFixed(2)}%` },
            { label: "── Indicadores de Tamizaje Sífilis ──", valor: "" },
            { label: "Exámenes Sífilis Completos", valor: String(kpiData.examenesSifilisCompletosResult) },
            { label: "% Tamizaje Sífilis", valor: `${kpiData.resultadoTamizajeSifilisResult?.toFixed(2)}%` },
            { label: "── Indicadores de Tamizaje Toxoplasma ──", valor: "" },
            { label: "Toxoplasma Válidos", valor: String(kpiData.toxoplasmaValidosResult) },
            { label: "% Tamizaje Toxoplasma", valor: `${kpiData.resultadoToxoplasmaResult?.toFixed(2)}%` },
            { label: "── Indicadores de Tamizaje Hepatitis B ──", valor: "" },
            { label: "Exámenes Hepatitis B Completos", valor: String(kpiData.examenesHbCompletosResult) },
            { label: "% Tamizaje Hepatitis B", valor: `${kpiData.resultadoTamizajeHbResult?.toFixed(2)}%` },
            { label: "── Indicadores de Tamizaje Chagas ──", valor: "" },
            { label: "Chagas Resultados Válidos", valor: String(kpiData.chagasResultadosValidosResult) },
            { label: "% Tamizaje Chagas", valor: `${kpiData.resultadoChagasResult?.toFixed(2)}%` },
            { label: "── Indicadores de Ecografías ──", valor: "" },
            { label: "Ecografías Válidas", valor: String(kpiData.ecografiasValidasResult) },
            { label: "% Ecografías", valor: `${kpiData.resultadoEcografiasResult?.toFixed(2)}%` },
            { label: "── Indicadores de Nutrición ──", valor: "" },
            { label: "Consultas Nutrición", valor: String(kpiData.nutricionResult) },
            { label: "% Nutrición", valor: `${kpiData.resultadoNutricionResult?.toFixed(2)}%` },
            { label: "── Indicadores de Odontología ──", valor: "" },
            { label: "Consultas Odontología", valor: String(kpiData.odontologiaResult) },
            { label: "% Odontología", valor: `${kpiData.resultadoOdontologiaResult?.toFixed(2)}%` },
            { label: "── Indicadores de Ginecología (Alto Riesgo) ──", valor: "" },
            { label: "Numerador Ginecología", valor: String(kpiData.ginecologiaResult) },
            { label: "Denominador Ginecología", valor: String(kpiData.denominadorGinecologiaResult) },
            { label: "% Cobertura Ginecología", valor: `${kpiData.porcentajeGinecologiaResult?.toFixed(2)}%` },
            { label: "── Indicadores de Último Control Prenatal ──", valor: "" },
            { label: "Controles en el Mes", valor: String(kpiData.controlesEnMesResult ?? controlesEnMes) },
            { label: "Controles Fuera del Mes", valor: String(kpiData.controlesFueraMesResult ?? controlesFueraMes) },
            { label: "── Proporción ≥32 Sem con ≥4 Controles ──", valor: "" },
            { label: "Numerador (≥32 sem y ≥4 controles)", valor: String(kpiData.numerador32SemResult) },
            { label: "Denominador (≥32 semanas)", valor: String(kpiData.denominador32SemResult) },
            { label: "Proporción ≥32 sem con ≥4 controles", valor: `${kpiData.proporcion32SemResult?.toFixed(2)}%` },
            { label: "── Proporción de Gestantes con Anemia ──", valor: "" },
            { label: "Gestantes con Anemia (Hb ≤11)", valor: String(kpiData.anemiaResult) },
            { label: "Total Gestantes en Control", valor: String(kpiData.gestantesControlResult) },
            { label: "Proporción con Anemia", valor: `${kpiData.proporcionAnemiaResult?.toFixed(2)}%` },
        ],
        analisisAnual: analisisAnual,
        hallazgosCalidad: [
            "Completar datos clínicos clave que permitan el adecuado seguimiento de la gestante, tales como la fecha de última menstruación, fundamental para el cálculo gestacional.",
            "Asegurar la clasificación del riesgo obstétrico durante el control prenatal, de acuerdo con los lineamientos establecidos (ARO/BRO).",
            "Registrar adecuadamente los factores de riesgo identificados, especialmente en gestantes clasificadas como alto riesgo.",
            "Evitar la alteración o eliminación de fórmulas preestablecidas en las bases de datos, ya que comprometen la integridad del análisis.",
            "Verificar la coherencia en el diligenciamiento de resultados de tamizajes, como VIH y Sífilis, respetando las casillas correspondientes.",
            "Garantizar el registro completo y adecuado de exámenes de laboratorio, justificando cualquier omisión en las casillas de observaciones, conforme a los lineamientos institucionales.",
            "Asegurar la orden y realización oportuna de ecografías obstétricas, siguiendo el cronograma recomendado para cada trimestre.",
            "Normalizar el registro de pruebas serológicas como toxoplasma y rubéola, usando las categorías establecidas (Positivo o Negativo), evitando otros formatos o errores de digitación.",
            "Promover y documentar la realización de citología cervicouterina según edad gestacional y criterios clínicos establecidos.",
            "Registrar de manera oportuna la aplicación de vacunas correspondientes, conforme al esquema definido para gestantes.",
            "Garantizar y registrar la entrega de suplementos nutricionales, como hierro, ácido fólico y otros micronutrientes según protocolos.",
            "Actualizar los desenlaces obstétricos (nacimientos, abortos, muertes maternas y perinatales), migrando los casos cerrados a la pestaña correspondiente en la base de datos.",
            "Fortalecer la captación temprana de gestantes, priorizando el ingreso antes de la semana 12 de gestación y registrando las razones de ingreso tardío cuando aplique.",
        ],
        recomendaciones: recomendacionesAI || [
            "Diseñar y aplicar los procesos de evaluación y seguimiento a la ruta materno perinatal.",
            "Implementar las acciones de mejora para el fortalecimiento de la ruta materno perinatal.",
            "Fortalecer la demanda inducida institucional para la captación temprana de la gestante (antes de las 12 semanas) especificar en observaciones el ingreso tardío.",
            "Implementar la tamización con pruebas rápidas (VIH – Sífilis) para dar cumplimiento a la ruta de atención materno perinatal garantizando la tamización por trimestre.",
            "Garantizar la atención ginecológica, nutricional, odontológica y psicológica de todas las gestantes inscritas al programa de atención al control prenatal teniendo en cuenta la clasificación del riesgo y los tiempos establecidos en la resolución 3280/2018 para la consulta por especialista."
        ],
        observaciones: [
            "Se solicitan historias clínicas las cuales no han sido enviadas a la fecha por lo que no se realiza auditoria de historias durante el mes de junio.",
            "En base a los hallazgos y no conformidades encontradas queda el compromiso por parte de la IPS de enviar la base de datos del siguiente mes aplicando los correctivos para el mejoramiento continuo de la calidad y seguimiento oportuno a las gestantes."
        ],
        firmante: firmante,
    };
  };

  const handleGeneratePdf = () => {
    if (kpiResult === null) return;
    setPendingPdfAction('single');
    setShowFirmanteModal(true);
  };

  const handleGeneratePdfsEnMasa = () => {
    if (!allData.length || !ipsList.length) {
        setError("Por favor, primero calcula los indicadores para cargar los datos.");
        return;
    }
    setPendingPdfAction('bulk');
    setShowFirmanteModal(true);
  };

  const confirmarFirmante = async () => {
    const firmante = firmanteNombre.trim()
      ? { nombre: firmanteNombre.trim(), cargo: firmanteCargo.trim(), firma: firmanteImageDataUrl || undefined }
      : undefined;
    setShowFirmanteModal(false);

    if (pendingPdfAction === 'single') {
      setIsLoading(true);
      const currentKpiData: KpiResults = {
        kpiResult, gestantesControlResult, controlPercentageResult, examenesVihCompletosResult, resultadoTamizajeVihResult,
        examenesSifilisCompletosResult, resultadoTamizajeSifilisResult, toxoplasmaValidosResult, resultadoToxoplasmaResult,
        examenesHbCompletosResult, resultadoTamizajeHbResult, chagasResultadosValidosResult, resultadoChagasResult,
        ecografiasValidasResult, resultadoEcografiasResult, nutricionResult, resultadoNutricionResult, odontologiaResult,
        resultadoOdontologiaResult, ginecologiaResult, denominadorGinecologiaResult, porcentajeGinecologiaResult,
        controlesEnMesResult: controlesEnMes, controlesFueraMesResult: controlesFueraMes,
        numerador32SemResult, denominador32SemResult, proporcion32SemResult,
        anemiaResult, proporcionAnemiaResult
      };
      try {
        const datosParaPdf = prepararDatosParaPdf(currentKpiData, selectedIps || "Consolidado General", undefined, undefined, firmante);
        const images: PdfImages = { background: '/imagenes/IMAGENEN UNIFICADA.jpg' };
        await generarInformePDF(datosParaPdf, images);
      } finally {
        setIsLoading(false);
      }
    } else if (pendingPdfAction === 'bulk') {
      setIsLoading(true);
      const zip = new JSZip();

      // Combinaciones únicas Dept+Muni+IPS filtradas por departamentos seleccionados
      const seen = new Set<string>();
      const combos: { dept: string; muni: string; ips: string }[] = [];
      for (const fd of filterData) {
        if (selectedDeptsModal.length > 0 && !selectedDeptsModal.includes(fd.dept)) continue;
        const key = `${fd.dept}|${fd.muni}|${fd.ips}`;
        if (!seen.has(key)) { seen.add(key); combos.push(fd); }
      }

      if (combos.length === 0) {
        setError("No hay IPS para generar PDFs. Verifique que se calcularon los indicadores y que los departamentos seleccionados tienen datos.");
        setIsLoading(false);
        setPendingPdfAction(null);
        return;
      }

      const pdfErrors: string[] = [];
      let pdfCount = 0;
      for (const { dept, muni, ips } of combos) {
        try {
          const kpiDataForCombo = await calculateKpiForFilter(dept, muni, ips);
          const datosParaPdf = prepararDatosParaPdf(kpiDataForCombo, ips, undefined, undefined, firmante, dept, muni);
          const images: PdfImages = { background: '/imagenes/IMAGENEN UNIFICADA.jpg' };
          const blob = await generarInformePDF(datosParaPdf, images, '', true);
          if (blob) {
            const safe = (s: string) => s.replace(/[^a-zA-Z0-9_\-]/g, '_').replace(/_+/g, '_');
            const fileName = `${safe(dept)}_${safe(muni)}_${safe(ips)}_${selectedYear}.pdf`;
            zip.file(fileName, blob);
            pdfCount++;
          } else {
            pdfErrors.push(`${ips}: blob vacío`);
          }
        } catch (pdfError) {
          const msg = pdfError instanceof Error ? pdfError.message : String(pdfError);
          console.error(`Error generando PDF para ${dept}/${muni}/${ips}:`, pdfError);
          pdfErrors.push(`${ips}: ${msg}`);
        }
      }

      if (pdfCount === 0) {
        setError(`No se pudo generar ningún PDF. Error: ${pdfErrors[0] || 'desconocido'}`);
        setIsLoading(false);
        setPendingPdfAction(null);
        return;
      }

      zip.generateAsync({ type: "blob" }).then(content => {
        saveAs(content, `Informes_${selectedYear}_${new Date().toISOString().slice(0,10)}.zip`);
      });
      setIsLoading(false);
    }
    setPendingPdfAction(null);
  };


  const calculateKpiForFilter = async (department: string, municipality: string, ips: string): Promise<KpiResults> => {
    // This function requires allData to be populated from a single month's file.
    // It is used for the mass PDF generation, which depends on a single month context.
    const fileData = allData;
    
    return new Promise<KpiResults>(resolve => {
        const pickHeader = (rowObj: Record<string, any>, includes: string[]) => {
            const keys = Object.keys(rowObj);
            return keys.find(k => includes.every(frag => k.includes(frag))) || "";
        };

        const firstClean: any = {};
        const originalHeaders: Record<string, string> = {};
        if (fileData.length === 0) {
            resolve({} as KpiResults); // return empty if no data
            return;
        }
        for (const k in fileData[0]) {
            const cleanedK = cleanHeader(k);
            firstClean[cleanedK] = fileData[0][k];
            originalHeaders[cleanedK] = k;
        }

        const departmentHeaderRaw = originalHeaders[pickHeader(firstClean, ["departamento_residencia"])];
        const municipalityHeaderRaw = originalHeaders[pickHeader(firstClean, ["municipio_de_residencia"])];
        const ipsHeaderRaw = originalHeaders[pickHeader(firstClean, ["nombre", "ips", "primaria"])];


        const filteredData = fileData.filter(row => {
            const rowDept = String(row[departmentHeaderRaw] || '').trim().replace(/\s+/g, ' ').toUpperCase();
            const rowMuni = String(row[municipalityHeaderRaw] || '').trim().replace(/\s+/g, ' ').toUpperCase();
            const rowIps = String(row[ipsHeaderRaw] || '').trim().replace(/\s+/g, ' ').toUpperCase();

            const deptMatch = !department || rowDept === department;
            const muniMatch = !municipality || rowMuni === municipality;
            const ipsMatch = !ips || rowIps === ips;

            return deptMatch && muniMatch && ipsMatch;
        });

        const controlHeader = pickHeader(firstClean, ["identificacion"]);
        const captacionHeader = pickHeader(firstClean, ["edad", "gest", "inicio", "control"]);
        const vih1Header = pickHeader(firstClean, ["vih", "resultado", "primer"]);
        const vih2Header = pickHeader(firstClean, ["vih", "resultado", "segundo"]);
        const vih3Header = pickHeader(firstClean, ["vih", "resultado", "tercer"]);
        const sifilis1Header = pickHeader(firstClean, ["sifilis", "resultado", "primera"]);
        const sifilis2Header = pickHeader(firstClean, ["sifilis", "resultado", "segunda"]);
        const sifilis3Header = pickHeader(firstClean, ["sifilis", "resultado", "tercera"]);
        const toxoplasmaHeader = pickHeader(firstClean, ["toxoplasma", "resultado"]);
        const hbResultadoHeader = pickHeader(firstClean, ["hepatitis", "b", "resultado"]);
        const hbFechaHeader = pickHeader(firstClean, ["hepatitis", "b", "fecha"]);
        const chagasHeader = pickHeader(firstClean, ["chagas", "resultado"]);
        const eco1Header = pickHeader(firstClean, ["ecografia", "translucencia"]);
        const eco2Header = pickHeader(firstClean, ["ecografia", "anomalias"]);
        const eco3Header = pickHeader(firstClean, ["ecografia", "otras"]);
        const nutricionHeader = pickHeader(firstClean, ["nutricion"]);
        const odontologiaHeader = pickHeader(firstClean, ["odontolog", "fecha"]) || pickHeader(firstClean, ["odontolog"]);
        const ultimoControlHeaderKpi = pickHeader(firstClean, ["ultimo", "control", "prenatal"]);
        const edadGestacionalHeaderKpi = pickHeader(firstClean, ["edad", "gestacional", "actual"]);
        const numControlesHeaderKpi = pickHeader(firstClean, ["numero", "total", "controles", "prenatal"]);
        const hb1HeaderKpi = pickHeader(firstClean, ["hemoglobin", "resultado", "1ra"]);
        const hb2HeaderKpi = pickHeader(firstClean, ["hemoglobin", "resultado", "2da"]);
        const hb3HeaderKpi = pickHeader(firstClean, ["hemoglobin", "resultado", "3ra"]);
        const controlFechaHeadersKpi = ['fecha_1er_control','fecha_2do_control','fecha_3er_control','fecha_4to_control','fecha_5to_control','fecha_6to_control']
            .map(h => pickHeader(firstClean, h.split('_'))).filter(Boolean);

        const selectedMonthNumberKpi = monthNameToNumber[selectedMonth?.toUpperCase?.()?.trim() || ''] ?? -1;
        const yearNumberKpi = parseInt(selectedYear || "0", 10);
        const usarNuevoLabFinal = metodoNuevoLab(selectedMonthNumberKpi);

        let captacionCount = 0;
        let controlCount = 0;
        let sinDatosVihCount = 0;
        let sinDatosSifilisCount = 0;
        let sinDatosToxoplasmaCount = 0;
        let sinDatosHbCount = 0;
        let sinDatosChagasCount = 0;
        let sinDatosEcografiaCount = 0;
        let sinDatosNutricionCount = 0;
        let sinDatosOdontologiaCount = 0;
        let inPeriodCountKpi = 0;
        let outOfPeriodCountKpi = 0;
        let numer32SemKpi = 0;
        let denom32SemKpi = 0;
        let anemiaCountKpi = 0;
        const totalRegistros = filteredData.length;

        const numeradorGinecologia = calcularNumeradorGinecologia(filteredData);
        const denominadorGinecologia = calcularDenominadorGinecologia(filteredData);

        filteredData.forEach((row: any) => {
          const cleanedRow: { [key: string]: any } = {};
          for (const key in row) {
              cleanedRow[cleanHeader(key)] = row[key];
          }

          const controlValue = cleanedRow[controlHeader];
          if (controlValue !== undefined && controlValue !== "") {
              controlCount++;
          }
          
          const captacionValue = cleanedRow[captacionHeader];
          if (captacionValue !== undefined && captacionValue !== "" && !isNaN(parseFloat(captacionValue)) && parseFloat(captacionValue) < 10) {
            captacionCount++;
          }

          const sd = (v: string) => v.trim() === '' || v.includes("sin datos") || v.includes("sin dato");
          const usarNuevoLabKpi = metodoNuevoLab(selectedMonthNumberKpi);

          const vih1Value = String(cleanedRow[vih1Header] || '').toLowerCase();
          const vih2Value = String(cleanedRow[vih2Header] || '').toLowerCase();
          const vih3Value = String(cleanedRow[vih3Header] || '').toLowerCase();
          if (usarNuevoLabKpi) {
            if (esPosNeg(vih1Value) || esPosNeg(vih2Value) || esPosNeg(vih3Value)) sinDatosVihCount++;
          } else {
            if (sd(vih1Value) && sd(vih2Value) && sd(vih3Value)) sinDatosVihCount++;
          }

          const sif1Value = String(cleanedRow[sifilis1Header] || '').toLowerCase().trim();
          const sif2Value = String(cleanedRow[sifilis2Header] || '').toLowerCase().trim();
          const sif3Value = String(cleanedRow[sifilis3Header] || '').toLowerCase().trim();
          if (usarNuevoLabKpi) {
            if (esPosNeg(sif1Value) || esPosNeg(sif2Value) || esPosNeg(sif3Value)) sinDatosSifilisCount++;
          } else {
            if (sd(sif1Value) && sd(sif2Value) && sd(sif3Value)) sinDatosSifilisCount++;
          }

          const toxoplasmaValue = String(cleanedRow[toxoplasmaHeader] || '').toLowerCase().trim();
          if (usarNuevoLabKpi) {
            if (esToxoValido(toxoplasmaValue)) sinDatosToxoplasmaCount++;
          } else {
            if (sd(toxoplasmaValue)) sinDatosToxoplasmaCount++;
          }

          const hbResultadoValue = String(cleanedRow[hbResultadoHeader] || '').toLowerCase().trim();
          const hbFechaValue = cleanedRow[hbFechaHeader];
          if (usarNuevoLabKpi) {
            if (esPosNeg(hbResultadoValue)) sinDatosHbCount++;
          } else {
            if (sd(hbResultadoValue) && !(hbFechaValue === undefined || hbFechaValue === "")) sinDatosHbCount++;
          }

          const chagasValue = String(cleanedRow[chagasHeader] || '').toLowerCase().trim();
          if (usarNuevoLabKpi) {
            if (esPosNeg(chagasValue)) sinDatosChagasCount++;
          } else {
            if (sd(chagasValue)) sinDatosChagasCount++;
          }

          const eco1Value = String(cleanedRow[eco1Header] || '').toLowerCase().trim();
          const eco2Value = String(cleanedRow[eco2Header] || '').toLowerCase().trim();
          const eco3Value = String(cleanedRow[eco3Header] || '').toLowerCase().trim();
          if (usarNuevoLabFinal
            ? (!esFechaValida(cleanedRow[eco1Header]) && !esFechaValida(cleanedRow[eco2Header]) && !esFechaValida(cleanedRow[eco3Header]))
            : (sd(eco1Value) && sd(eco2Value) && sd(eco3Value))) {
              sinDatosEcografiaCount++;
          }

          const nutricionValue = String(cleanedRow[nutricionHeader] || '').toLowerCase().trim();
          if (usarNuevoLabFinal ? !esFechaValida(cleanedRow[nutricionHeader]) : sd(nutricionValue)) {
              sinDatosNutricionCount++;
          }

          const odontologiaValue = String(cleanedRow[odontologiaHeader] || '').toLowerCase().trim();
          if (usarNuevoLabFinal ? !esFechaValida(cleanedRow[odontologiaHeader]) : sd(odontologiaValue)) {
              sinDatosOdontologiaCount++;
          }

          let ultimoControlValKpi = cleanedRow[ultimoControlHeaderKpi];
          if (!ultimoControlValKpi && controlFechaHeadersKpi.length > 0) {
            for (let i = controlFechaHeadersKpi.length - 1; i >= 0; i--) {
              const v = cleanedRow[controlFechaHeadersKpi[i]];
              if (v !== undefined && v !== '') { ultimoControlValKpi = v; break; }
            }
          }
          if (ultimoControlValKpi) {
            let dateKpi: Date | null = null;
            if (typeof ultimoControlValKpi === 'number') {
              dateKpi = excelSerialDateToJSDate(ultimoControlValKpi);
            } else if (typeof ultimoControlValKpi === 'string') {
              const numVal = parseFloat(ultimoControlValKpi);
              if (!isNaN(numVal) && !ultimoControlValKpi.includes('/')) {
                dateKpi = excelSerialDateToJSDate(numVal);
              } else {
                const parts = ultimoControlValKpi.split('/');
                if (parts.length === 3) {
                  const d = parseInt(parts[0], 10), m = parseInt(parts[1], 10) - 1, y = parseInt(parts[2], 10);
                  if (!isNaN(d) && !isNaN(m) && !isNaN(y)) dateKpi = new Date(Date.UTC(y, m, d));
                }
              }
            }
            if (dateKpi instanceof Date && !isNaN(dateKpi.getTime())) {
              if (dateKpi.getUTCFullYear() === yearNumberKpi && dateKpi.getUTCMonth() === selectedMonthNumberKpi) {
                inPeriodCountKpi++;
              } else {
                outOfPeriodCountKpi++;
              }
            }
          }

          // KPI: proporción gestantes ≥32 sem con ≥4 controles
          const edadGestKpi = parseFloat(String(cleanedRow[edadGestacionalHeaderKpi] ?? ''));
          const numControlesKpi = parseInt(String(cleanedRow[numControlesHeaderKpi] ?? ''));
          if (!isNaN(edadGestKpi) && edadGestKpi >= 32) {
            denom32SemKpi++;
            if (!isNaN(numControlesKpi) && numControlesKpi >= 4) numer32SemKpi++;
          }

          // KPI: Proporción gestantes con Anemia (cualquier Hb ≤11)
          const hb1ValKpi = parseFloat(String(cleanedRow[hb1HeaderKpi] ?? ''));
          const hb2ValKpi = parseFloat(String(cleanedRow[hb2HeaderKpi] ?? ''));
          const hb3ValKpi = parseFloat(String(cleanedRow[hb3HeaderKpi] ?? ''));
          if ((!isNaN(hb1ValKpi) && hb1ValKpi <= 11) || (!isNaN(hb2ValKpi) && hb2ValKpi <= 11) || (!isNaN(hb3ValKpi) && hb3ValKpi <= 11)) {
            anemiaCountKpi++;
          }
        });

        const examenesVihCompletos = usarNuevoLabFinal ? sinDatosVihCount : totalRegistros - sinDatosVihCount;
        const examenesSifilisCompletos = usarNuevoLabFinal ? sinDatosSifilisCount : totalRegistros - sinDatosSifilisCount;
        const toxoplasmaValidos = usarNuevoLabFinal ? sinDatosToxoplasmaCount : totalRegistros - sinDatosToxoplasmaCount;
        const examenesHbCompletos = usarNuevoLabFinal ? sinDatosHbCount : totalRegistros - sinDatosHbCount;
        const chagasResultadosValidos = usarNuevoLabFinal ? sinDatosChagasCount : totalRegistros - sinDatosChagasCount;
        const ecografiasValidas = totalRegistros - sinDatosEcografiaCount;
        const nutricionValidos = totalRegistros - sinDatosNutricionCount;
        const odontologiaValidos = totalRegistros - sinDatosOdontologiaCount;

        const results: KpiResults = {
            kpiResult: captacionCount,
            gestantesControlResult: controlCount,
            controlPercentageResult: controlCount > 0 ? (captacionCount / controlCount) * 100 : 0,
            examenesVihCompletosResult: examenesVihCompletos,
            resultadoTamizajeVihResult: controlCount > 0 ? (examenesVihCompletos / controlCount) * 100 : 0,
            examenesSifilisCompletosResult: examenesSifilisCompletos,
            resultadoTamizajeSifilisResult: controlCount > 0 ? (examenesSifilisCompletos / controlCount) * 100 : 0,
            toxoplasmaValidosResult: toxoplasmaValidos,
            resultadoToxoplasmaResult: controlCount > 0 ? (toxoplasmaValidos / controlCount) * 100 : 0,
            examenesHbCompletosResult: examenesHbCompletos,
            resultadoTamizajeHbResult: controlCount > 0 ? (examenesHbCompletos / controlCount) * 100 : 0,
            chagasResultadosValidosResult: chagasResultadosValidos,
            resultadoChagasResult: controlCount > 0 ? (chagasResultadosValidos / controlCount) * 100 : 0,
            ecografiasValidasResult: ecografiasValidas,
            resultadoEcografiasResult: controlCount > 0 ? (ecografiasValidas / controlCount) * 100 : 0,
            nutricionResult: nutricionValidos,
            resultadoNutricionResult: controlCount > 0 ? (nutricionValidos / controlCount) * 100 : 0,
            odontologiaResult: odontologiaValidos,
            resultadoOdontologiaResult: controlCount > 0 ? (odontologiaValidos / controlCount) * 100 : 0,
            ginecologiaResult: numeradorGinecologia,
            denominadorGinecologiaResult: denominadorGinecologia,
            porcentajeGinecologiaResult: denominadorGinecologia > 0 ? (numeradorGinecologia / denominadorGinecologia) * 100 : 0,
            controlesEnMesResult: inPeriodCountKpi,
            controlesFueraMesResult: outOfPeriodCountKpi,
            numerador32SemResult: numer32SemKpi,
            denominador32SemResult: denom32SemKpi,
            proporcion32SemResult: denom32SemKpi > 0 ? (numer32SemKpi / denom32SemKpi) * 100 : 0,
            anemiaResult: anemiaCountKpi,
            proporcionAnemiaResult: controlCount > 0 ? (anemiaCountKpi / controlCount) * 100 : 0,
        };

        resolve(results);
    });
};

const handleDownloadConsolidatedXls = async () => {
    if (!allData.length || !filterData.length) {
      setError("Por favor, primero calcula los indicadores para un mes para poder generar el consolidado.");
      return;
    }
    setIsLoading(true);

    const consolidatedData: any[] = [];
    // Clave única = municipio + IPS → DUSAKAWI en 7 municipios = 7 filas separadas
    const seen = new Set<string>();
    const uniqueIpsEntries = filterData.filter(item => {
      const key = `${item.muni}||${item.ips}`;
      if (seen.has(key) || !item.ips) return false;
      seen.add(key);
      return true;
    });

    for (const entry of uniqueIpsEntries) {
      const { dept, muni, ips } = entry;
      if (!ips) continue;

      const kpiData = await calculateKpiForFilter(dept, muni, ips);

      consolidatedData.push({
        'DEPARTAMENTO': dept,
        'MUNICIPIO': muni,
        'IPS': ips,
        'Gestantes en Control': kpiData.gestantesControlResult,
        'Captación Oportuna (< 10 sem)': kpiData.kpiResult,
        '% Captación Oportuna': kpiData.controlPercentageResult,
        'Exámenes VIH Completos': kpiData.examenesVihCompletosResult,
        '% Tamizaje VIH': kpiData.resultadoTamizajeVihResult,
        'Exámenes Sífilis Completos': kpiData.examenesSifilisCompletosResult,
        '% Tamizaje Sífilis': kpiData.resultadoTamizajeSifilisResult,
        'Toxoplasma Válidos': kpiData.toxoplasmaValidosResult,
        '% Tamizaje Toxoplasma': kpiData.resultadoToxoplasmaResult,
        'Exámenes Hepatitis B Completos': kpiData.examenesHbCompletosResult,
        '% Tamizaje Hepatitis B': kpiData.resultadoTamizajeHbResult,
        'Chagas Válidos': kpiData.chagasResultadosValidosResult,
        '% Tamizaje Chagas': kpiData.resultadoChagasResult,
        'Ecografías Válidas': kpiData.ecografiasValidasResult,
        '% Ecografías': kpiData.resultadoEcografiasResult,
        'Consultas Nutrición': kpiData.nutricionResult,
        '% Nutrición': kpiData.resultadoNutricionResult,
        'Consultas Odontología': kpiData.odontologiaResult,
        '% Odontología': kpiData.resultadoOdontologiaResult,
        'Gestantes Alto Riesgo con Ginecología': kpiData.ginecologiaResult,
        'Total Gestantes Alto Riesgo': kpiData.denominadorGinecologiaResult,
        '% Cobertura Ginecología (Alto Riesgo)': kpiData.porcentajeGinecologiaResult,
      });
    }

    const worksheet = XLSX.utils.json_to_sheet(consolidatedData);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Consolidado Indicadores");
    
    // Format percentages
    const percentageCols = ['F', 'H', 'J', 'L', 'N', 'P', 'R', 'T', 'W'];
    for (let i = 2; i <= consolidatedData.length + 1; i++) {
        percentageCols.forEach(col => {
            const cellRef = `${col}${i}`;
            if (worksheet[cellRef] && worksheet[cellRef].v !== null) {
                worksheet[cellRef].z = '0.00%';
                worksheet[cellRef].v = (worksheet[cellRef].v as number) / 100;
            }
        });
    }

    const xlsBuffer = XLSX.write(workbook, { bookType: "xlsx", type: "array" });
    const data = new Blob([xlsBuffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;charset=UTF-8" });
    
    const monthName = selectedMonth || 'mes';
    saveAs(data, `Consolidado_Indicadores_${monthName}_${selectedYear}.xlsx`);

    setIsLoading(false);
  };
  
  const handleGenerateAnnualReport = async () => {
    if (!chartData.length || !selectedYear) {
      setError("Por favor, genera primero los gráficos de la vigencia para tener los datos anuales.");
      return;
    }
    setIsLoading(true);
    setError(null);

    try {
        // 1. Análisis automático basado en datos reales
        const promedios: Record<string, number> = {};
        const indicadores = ['Captación Oportuna','Tamizaje VIH','Tamizaje Sífilis','Tamizaje Toxoplasma','Tamizaje Hepatitis B','Tamizaje Chagas','Ecografías','Nutrición','Odontología'];
        indicadores.forEach(ind => {
            const vals = chartData.map((d: any) => d[ind] ?? 0).filter((v: number) => v > 0);
            promedios[ind] = vals.length ? vals.reduce((a: number, b: number) => a + b, 0) / vals.length : 0;
        });
        const mejores = indicadores.filter(i => promedios[i] >= 80).join(', ') || 'Ninguno supera el 80%';
        const criticos = indicadores.filter(i => promedios[i] < 60).join(', ') || 'Todos superan el 60%';
        const meses = chartData.map((d: any) => d.name).join(', ');
        const analysis = `INFORME DE VIGENCIA ${selectedYear} — ${selectedIps || 'Consolidado General'}\n\n` +
            `Meses analizados: ${meses}.\n\n` +
            `RESUMEN DE PROMEDIOS:\n${indicadores.map(i => `• ${i}: ${promedios[i].toFixed(1)}%`).join('\n')}\n\n` +
            `INDICADORES CON BUEN DESEMPEÑO (≥80%): ${mejores}.\n\n` +
            `INDICADORES CRÍTICOS (<60%): ${criticos}.\n\n` +
            `RECOMENDACIÓN: Fortalecer los procesos de seguimiento en los indicadores críticos mediante estrategias de demanda inducida, verificación de registros y articulación con las IPS prestadoras de servicios materno-perinatales.`;

        // 2. Capturar imágenes de gráficos
        const chartImages: { id: string; dataUrl: string }[] = [];
        if (chartContainerRef.current) {
            const chartElements = chartContainerRef.current.querySelectorAll('.recharts-responsive-container');
            for (let i = 0; i < chartElements.length; i++) {
                const canvas = await html2canvas(chartElements[i] as HTMLElement);
                chartImages.push({ id: `chart${i + 1}`, dataUrl: canvas.toDataURL('image/png') });
            }
        }

        const images: PdfImages = {
            background: '/imagenes/IMAGENEN UNIFICADA.jpg',
            charts: chartImages.length > 0 ? chartImages : undefined
        };

        const datosParaPdf = prepararDatosParaPdf({} as KpiResults, selectedIps || "Dusakawi EPSI (Consolidado)", undefined, analysis);
        const fileName = `Informe_Anual_${selectedYear}.pdf`;
        await generarInformePDF(datosParaPdf, images, fileName);

    } catch (err: any) {
        console.error("Error generating annual report:", err);
        setError(err.message || "Ocurrió un error al generar el informe anual.");
    } finally {
        setIsLoading(false);
    }
  };

  const kpiGroups = [
    {
      title: "Indicadores de Captación",
      kpis: [
        { title: "Gestantes en Control", value: gestantesControlResult, description: "Total de gestantes registradas." },
        { title: "Captación Oportuna", value: kpiResult, description: "Gestantes con control antes de la semana 10." },
        { title: "Control de Gestantes", value: controlPercentageResult, isPercentage: true, description: "Porcentaje de control." },
      ]
    },
    {
      title: "Indicadores de Tamizaje VIH",
      kpis: [
        { title: "Gestantes en Control", value: gestantesControlResult, description: "Total de gestantes registradas." },
        { title: "Exámenes VIH Completos", value: examenesVihCompletosResult, description: "Gestantes con al menos 1 tamizaje VIH." },
        { title: "Resultado Tamizaje VIH", value: resultadoTamizajeVihResult, isPercentage: true, description: "Porcentaje de tamizaje VIH." },
      ]
    },
    {
      title: "Indicadores de Tamizaje Sífilis",
      kpis: [
        { title: "Gestantes en Control", value: gestantesControlResult, description: "Total de gestantes registradas." },
        { title: "Exámenes Sífilis Completos", value: examenesSifilisCompletosResult, description: "Gestantes con al menos 1 tamizaje Sífilis." },
        { title: "Resultado Tamizaje Sífilis", value: resultadoTamizajeSifilisResult, isPercentage: true, description: "Porcentaje de tamizaje Sífilis." },
      ]
    },
    {
      title: "Indicadores de Tamizaje Toxoplasma",
      kpis: [
        { title: "Gestantes en Control", value: gestantesControlResult, description: "Total de gestantes registradas." },
        { title: "Toxoplasma Válidos", value: toxoplasmaValidosResult, description: "Gestantes con tamizaje Toxoplasma válido." },
        { title: "Resultado de Toxoplasma", value: resultadoToxoplasmaResult, isPercentage: true, description: "Porcentaje de tamizaje Toxoplasma." },
      ]
    },
    {
      title: "Indicadores de Tamizaje Hepatitis B",
      kpis: [
        { title: "Gestantes en Control", value: gestantesControlResult, description: "Total de gestantes registradas." },
        { title: "Exámenes HB Completos", value: examenesHbCompletosResult, description: "Gestantes con tamizaje Hepatitis B válido." },
        { title: "Resultado Tamizaje HB", value: resultadoTamizajeHbResult, isPercentage: true, description: "Porcentaje de tamizaje Hepatitis B." },
      ]
    },
    {
      title: "Indicadores de Tamizaje Chagas",
      kpis: [
        { title: "Gestantes en Control", value: gestantesControlResult, description: "Total de gestantes registradas." },
        { "title": "Chagas Resultados Válidos", "value": chagasResultadosValidosResult, "description": "Gestantes con tamizaje de Chagas válido." },
        { title: "Resultado Chagas", value: resultadoChagasResult, isPercentage: true, description: "Porcentaje de tamizaje de Chagas." },
      ]
    },
    {
      title: "Indicadores de Ecografías",
      kpis: [
        { title: "Gestantes en Control", value: gestantesControlResult, description: "Total de gestantes registradas." },
        { title: "Ecografías Válidas", value: ecografiasValidasResult, description: "Gestantes con ecografías válidas." },
        { title: "Resultado Ecografías", value: resultadoEcografiasResult, isPercentage: true, description: "Porcentaje de ecografías." },
      ]
    },
    {
      title: "Indicadores de Nutrición",
      kpis: [
        { title: "Gestantes en Control", value: gestantesControlResult, description: "Total de gestantes registradas." },
        { title: "Nutrición", value: nutricionResult, description: "Gestantes con consulta de nutrición." },
        { title: "Resultado Nutrición", value: resultadoNutricionResult, isPercentage: true, description: "Porcentaje de consulta de nutrición." },
      ]
    },
     {
      title: "Indicadores de Odontología",
      kpis: [
        { title: "Gestantes en Control", value: gestantesControlResult, description: "Total de gestantes registradas." },
        { title: "Odontología", value: odontologiaResult, description: "Gestantes con consulta de odontología." },
        { title: "Resultado Odontología", value: resultadoOdontologiaResult, isPercentage: true, description: "Porcentaje de consulta de odontología." },
      ]
    },
    {
      title: "Indicadores de Ginecología (Alto Riesgo)",
      kpis: [
        { title: "Numerador Ginecología", value: ginecologiaResult, description: "Gestantes de alto riesgo con consulta de ginecología válida." },
        { title: "Denominador Ginecología", value: denominadorGinecologiaResult, description: "Total de gestantes con clasificación de 'Alto Riesgo Obstétrico'." },
        { title: "Cobertura Ginecología", value: porcentajeGinecologiaResult, isPercentage: true, description: "Porcentaje de gestantes de alto riesgo con consulta de ginecología." },
      ]
    },
    {
      title: "Indicadores de Último Control Prenatal",
      kpis: [
        { title: "Controles en el Mes", value: controlesEnMes, description: "Controles prenatales realizados en el mes seleccionado." },
        { title: "Controles Fuera del Mes", value: controlesFueraMes, description: "Controles prenatales realizados fuera del mes seleccionado." },
      ]
    },
    {
      title: "Proporción Gestantes ≥32 Sem con ≥4 Controles",
      kpis: [
        { title: "Numerador (≥32 sem y ≥4 controles)", value: numerador32SemResult, description: "Gestantes con ≥32 semanas de gestación y ≥4 controles prenatales." },
        { title: "Denominador (≥32 semanas)", value: denominador32SemResult, description: "Total de gestantes con edad gestacional actual ≥32 semanas." },
        { title: "Proporción ≥32 sem con ≥4 controles", value: proporcion32SemResult, isPercentage: true, description: "% de gestantes con ≥32 sem que tienen ≥4 controles prenatales." },
      ]
    },
    {
      title: "Proporción de Gestantes con Anemia",
      kpis: [
        { title: "Gestantes con Anemia (Hb ≤11)", value: anemiaResult, description: "Gestantes con al menos un resultado de Hemoglobina ≤11 g/dL." },
        { title: "Total Gestantes en Control", value: gestantesControlResult, description: "Total de gestantes en control (denominador)." },
        { title: "Proporción con Anemia", value: proporcionAnemiaResult, isPercentage: true, description: "% de gestantes en control con Hemoglobina ≤11 g/dL." },
      ]
    },
  ];

  const groupPalette = [
    { accent: "text-teal-300",   border: "border-teal-500/25",   bg: "bg-teal-500/8",    bar: "bg-teal-400",    dot: "bg-teal-400"   },
    { accent: "text-purple-300", border: "border-purple-500/25", bg: "bg-purple-500/8",  bar: "bg-purple-400",  dot: "bg-purple-400" },
    { accent: "text-rose-300",   border: "border-rose-500/25",   bg: "bg-rose-500/8",    bar: "bg-rose-400",    dot: "bg-rose-400"   },
    { accent: "text-orange-300", border: "border-orange-500/25", bg: "bg-orange-500/8",  bar: "bg-orange-400",  dot: "bg-orange-400" },
    { accent: "text-yellow-300", border: "border-yellow-500/25", bg: "bg-yellow-500/8",  bar: "bg-yellow-400",  dot: "bg-yellow-400" },
    { accent: "text-red-300",    border: "border-red-500/25",    bg: "bg-red-500/8",     bar: "bg-red-400",     dot: "bg-red-400"    },
    { accent: "text-blue-300",   border: "border-blue-500/25",   bg: "bg-blue-500/8",    bar: "bg-blue-400",    dot: "bg-blue-400"   },
    { accent: "text-green-300",  border: "border-green-500/25",  bg: "bg-green-500/8",   bar: "bg-green-400",   dot: "bg-green-400"  },
    { accent: "text-cyan-300",   border: "border-cyan-500/25",   bg: "bg-cyan-500/8",    bar: "bg-cyan-400",    dot: "bg-cyan-400"   },
    { accent: "text-violet-300", border: "border-violet-500/25", bg: "bg-violet-500/8",  bar: "bg-violet-400",  dot: "bg-violet-400" },
    { accent: "text-indigo-300", border: "border-indigo-500/25", bg: "bg-indigo-500/8",  bar: "bg-indigo-400",  dot: "bg-indigo-400" },
  ];

  const groupEmojis = ["🤰","🔬","🧫","🦠","🧪","🩸","📡","🥗","🦷","👩‍⚕️","📅"];

  return (
    <div className="min-h-screen w-full" style={{ background: "linear-gradient(135deg, #0f172a 0%, #0c1a2e 40%, #0f2027 70%, #0f172a 100%)" }}>

      {/* ── MODAL FIRMANTE ─────────────────────────────────────────── */}
      {showFirmanteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: 'rgba(0,0,0,0.75)', backdropFilter: 'blur(6px)' }}>
          <div className="rounded-2xl p-7 w-full max-w-md shadow-2xl border" style={{ background: '#1a2744', borderColor: 'rgba(99,179,237,0.25)' }}>
            <h2 className="text-white font-bold text-lg mb-1">Datos del Funcionario</h2>
            <p className="text-slate-400 text-sm mb-5">Esta información aparecerá como firma en el informe PDF.</p>

            <div className="space-y-4">
              <div>
                <label className="text-slate-300 text-sm font-medium block mb-1">Nombre del Funcionario <span className="text-red-400">*</span></label>
                <input
                  type="text"
                  value={firmanteNombre}
                  onChange={e => setFirmanteNombre(e.target.value)}
                  placeholder="Ej: Dr. Juan Pérez"
                  className="w-full rounded-lg px-3 py-2 text-white text-sm border outline-none"
                  style={{ background: 'rgba(255,255,255,0.07)', borderColor: 'rgba(99,179,237,0.3)' }}
                />
              </div>
              <div>
                <label className="text-slate-300 text-sm font-medium block mb-1">Cargo</label>
                <input
                  type="text"
                  value={firmanteCargo}
                  onChange={e => setFirmanteCargo(e.target.value)}
                  placeholder="Ej: Coordinador de Salud Pública"
                  className="w-full rounded-lg px-3 py-2 text-white text-sm border outline-none"
                  style={{ background: 'rgba(255,255,255,0.07)', borderColor: 'rgba(99,179,237,0.3)' }}
                />
              </div>
              <div>
                <label className="text-slate-300 text-sm font-medium block mb-1">Firma (imagen opcional)</label>
                <input
                  ref={firmanteFileRef}
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={e => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onloadend = () => setFirmanteImageDataUrl(reader.result as string);
                    reader.readAsDataURL(file);
                  }}
                />
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => firmanteFileRef.current?.click()}
                    className="px-3 py-1.5 rounded-lg text-sm border text-slate-300 hover:text-white transition"
                    style={{ borderColor: 'rgba(99,179,237,0.3)', background: 'rgba(255,255,255,0.05)' }}
                  >
                    {firmanteImageDataUrl ? '✅ Firma cargada' : '📁 Subir imagen de firma'}
                  </button>
                  {firmanteImageDataUrl && (
                    <button type="button" onClick={() => setFirmanteImageDataUrl('')} className="text-red-400 text-xs hover:text-red-300">Quitar</button>
                  )}
                </div>
                {firmanteImageDataUrl && (
                  <img src={firmanteImageDataUrl} alt="Firma" className="mt-2 h-14 object-contain rounded border" style={{ borderColor: 'rgba(99,179,237,0.2)' }} />
                )}
              </div>
            </div>

            {/* Selección de departamentos — solo en modo masivo */}
            {pendingPdfAction === 'bulk' && (
              <div className="mt-5">
                <label className="text-slate-300 text-sm font-medium block mb-2">Departamentos a incluir</label>
                <div className="space-y-2">
                  {DEPARTAMENTOS.map(dept => (
                    <label key={dept} className="flex items-center gap-3 cursor-pointer group">
                      <div className="relative">
                        <input
                          type="checkbox"
                          checked={selectedDeptsModal.includes(dept)}
                          onChange={e => {
                            if (e.target.checked) setSelectedDeptsModal(prev => [...prev, dept]);
                            else setSelectedDeptsModal(prev => prev.filter(d => d !== dept));
                          }}
                          className="sr-only"
                        />
                        <div className="w-5 h-5 rounded flex items-center justify-center border transition"
                          style={{
                            background: selectedDeptsModal.includes(dept) ? 'linear-gradient(135deg,#3b82f6,#14b8a6)' : 'rgba(255,255,255,0.05)',
                            borderColor: selectedDeptsModal.includes(dept) ? '#3b82f6' : 'rgba(99,179,237,0.3)'
                          }}>
                          {selectedDeptsModal.includes(dept) && <span className="text-white text-xs font-bold">✓</span>}
                        </div>
                      </div>
                      <span className="text-slate-300 text-sm group-hover:text-white transition">{dept}</span>
                    </label>
                  ))}
                </div>
                {selectedDeptsModal.length === 0 && (
                  <p className="text-red-400 text-xs mt-2">Selecciona al menos un departamento.</p>
                )}
              </div>
            )}

            <div className="flex gap-3 mt-6">
              <button
                type="button"
                onClick={() => { setShowFirmanteModal(false); setPendingPdfAction(null); }}
                className="flex-1 py-2 rounded-lg text-sm text-slate-400 hover:text-white border transition"
                style={{ borderColor: 'rgba(255,255,255,0.15)', background: 'rgba(255,255,255,0.04)' }}
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={confirmarFirmante}
                disabled={!firmanteNombre.trim() || (pendingPdfAction === 'bulk' && selectedDeptsModal.length === 0)}
                className="flex-1 py-2 rounded-lg text-sm font-semibold text-white transition disabled:opacity-40"
                style={{ background: 'linear-gradient(135deg, #3b82f6, #14b8a6)' }}
              >
                Generar PDF
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── TOP HEADER ────────────────────────────────────────────── */}
      <header style={{ background: "rgba(255,255,255,0.03)", backdropFilter: "blur(20px)", borderBottom: "1px solid rgba(255,255,255,0.08)" }}
        className="sticky top-0 z-30 shadow-xl">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 flex items-center gap-4">
          <div className="w-12 h-12 rounded-2xl flex items-center justify-center text-2xl flex-shrink-0 shadow-lg"
            style={{ background: "linear-gradient(135deg, #14b8a6, #3b82f6)", boxShadow: "0 0 20px rgba(20,184,166,0.4)" }}>
            🤰
          </div>
          <div className="flex-1 min-w-0">
            <h1 className="text-white font-bold text-lg sm:text-xl tracking-tight leading-tight">
              Sistema de Indicadores Materno-Perinatales
            </h1>
            <p className="text-blue-300/70 text-xs sm:text-sm truncate">
              Seguimiento a la Gestión del Riesgo en Salud · Dusakawi EPSI
            </p>
          </div>
          {hasCalculated && gestantesControlResult !== null && (
            <div className="hidden sm:flex flex-col items-end flex-shrink-0">
              <span className="text-white/40 text-xs uppercase tracking-widest">Gestantes</span>
              <span className="text-teal-300 text-2xl font-bold leading-none">{gestantesControlResult.toLocaleString()}</span>
            </div>
          )}
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 sm:px-6 py-8 space-y-5">

        {/* ── SELECCIÓN ─────────────────────────────────────────────── */}
        <section className="rounded-3xl p-6 shadow-2xl"
          style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)", backdropFilter: "blur(16px)" }}>
          <p className="text-white/40 text-xs font-semibold uppercase tracking-widest mb-5">📁 Selección de Datos</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-5">
            <div className="space-y-2">
              <Label className="text-blue-200/80 text-sm font-medium">Año</Label>
              <Select onValueChange={handleYearChange} value={selectedYear}>
                <SelectTrigger className="h-11 rounded-xl border-white/15 text-white" style={{ background: "rgba(255,255,255,0.08)" }}>
                  <SelectValue placeholder="Elige un año..." />
                </SelectTrigger>
                <SelectContent style={{ background: "#1e293b", border: "1px solid rgba(255,255,255,0.1)" }} className="text-white">
                  {Object.keys(availableFiles).map(year => (
                    <SelectItem key={year} value={year}>{year}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label className="text-blue-200/80 text-sm font-medium">Mes</Label>
              <Select onValueChange={handleFileChange} value={selectedMonth} disabled={!selectedYear}>
                <SelectTrigger className="h-11 rounded-xl border-white/15 text-white disabled:opacity-40" style={{ background: "rgba(255,255,255,0.08)" }}>
                  <SelectValue placeholder="Elige un mes..." />
                </SelectTrigger>
                <SelectContent style={{ background: "#1e293b", border: "1px solid rgba(255,255,255,0.1)" }} className="text-white">
                  {months.map(month => (
                    <SelectItem key={month} value={month}>{month}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="flex flex-col sm:flex-row gap-3">
            <Button onClick={handleGenerateChart} disabled={isChartLoading || !selectedYear}
              className="flex-1 h-12 rounded-xl font-semibold text-white transition-all disabled:opacity-40"
              style={{ background: "linear-gradient(135deg, #2563eb, #1d4ed8)", boxShadow: "0 4px 15px rgba(37,99,235,0.35)" }}>
              {isChartLoading ? "⏳ Generando..." : "📊 Gráficos de Vigencia"}
            </Button>
            <Button onClick={() => calculateKpi(true)} disabled={isLoading || !selectedFile}
              className="flex-1 h-12 rounded-xl font-semibold text-white transition-all disabled:opacity-40"
              style={{ background: "linear-gradient(135deg, #14b8a6, #059669)", boxShadow: "0 4px 15px rgba(20,184,166,0.35)" }}>
              {isLoading ? "⏳ Calculando..." : "✅ Calcular Indicadores"}
            </Button>
          </div>
        </section>

        {/* ── ERROR ─────────────────────────────────────────────────── */}
        {error && (
          <div className="rounded-2xl px-5 py-4 flex items-start gap-3"
            style={{ background: "rgba(239,68,68,0.1)", border: "1px solid rgba(239,68,68,0.3)" }}>
            <span className="text-red-400 text-xl flex-shrink-0 mt-0.5">⚠️</span>
            <div>
              <p className="text-red-300 font-semibold text-sm">Error</p>
              <p className="text-red-400/80 text-sm mt-0.5">{error}</p>
            </div>
          </div>
        )}

        {/* ── LOADING ───────────────────────────────────────────────── */}
        {(isLoading || isChartLoading) && (
          <div className="rounded-2xl px-5 py-4 flex items-center gap-3"
            style={{ background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.08)" }}>
            <div className="w-5 h-5 border-2 border-teal-400 border-t-transparent rounded-full animate-spin flex-shrink-0" />
            <p className="text-blue-200/80 text-sm">
              {isChartLoading ? "Cargando datos de gráficos..." : "Procesando datos, por favor espera..."}
            </p>
          </div>
        )}

        {/* ── GRÁFICOS ──────────────────────────────────────────────── */}
        {chartData.length > 0 && !isChartLoading && (
          <section className="rounded-3xl p-6 shadow-2xl"
            style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)", backdropFilter: "blur(16px)" }}
            ref={chartContainerRef}>
            <p className="text-white/40 text-xs font-semibold uppercase tracking-widest mb-4">
              📈 Tendencia Mensual · {selectedYear}
            </p>
            <Carousel opts={{ align: "start" }} className="w-full">
              <CarouselContent>
                {chartGroups.map((chartInfo, index) => (
                  <CarouselItem key={index} className="md:basis-1/1">
                    <div className="p-1">
                      <h3 className="text-white/70 text-sm font-semibold mb-3 text-center">{chartInfo.title} ({selectedYear})</h3>
                      <MonthlyKpiChart data={chartData} dataKey={chartInfo.dataKey} fillColor={chartInfo.color} />
                    </div>
                  </CarouselItem>
                ))}
              </CarouselContent>
              <CarouselPrevious className="text-white border-white/20 hover:bg-white/10" style={{ background: "rgba(255,255,255,0.08)" }} />
              <CarouselNext className="text-white border-white/20 hover:bg-white/10" style={{ background: "rgba(255,255,255,0.08)" }} />
            </Carousel>
          </section>
        )}

        {/* ── FILTROS ───────────────────────────────────────────────── */}
        {hasCalculated && (
          <section className="rounded-3xl p-6 shadow-2xl"
            style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)", backdropFilter: "blur(16px)" }}>
            <p className="text-white/40 text-xs font-semibold uppercase tracking-widest mb-5">🔍 Filtros</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              {[
                { label: "Departamento", value: selectedDepartment, onChange: handleDepartmentChange, options: departments, placeholder: "Todos", disabled: departments.length === 0 },
                { label: "Municipio",    value: selectedMunicipality, onChange: handleMunicipalityChange, options: municipalities, placeholder: "Todos", disabled: municipalities.length === 0 },
                { label: "IPS Primaria", value: selectedIps,          onChange: handleIpsChange,          options: ipsList,         placeholder: "Todas", disabled: ipsList.length === 0 },
              ].map(({ label, value, onChange, options, placeholder, disabled }) => (
                <div key={label} className="space-y-2">
                  <Label className="text-blue-200/80 text-sm font-medium">{label}</Label>
                  <Select onValueChange={onChange} value={value} disabled={disabled}>
                    <SelectTrigger className="h-11 rounded-xl border-white/15 text-white disabled:opacity-40" style={{ background: "rgba(255,255,255,0.08)" }}>
                      <SelectValue placeholder={placeholder} />
                    </SelectTrigger>
                    <SelectContent style={{ background: "#1e293b", border: "1px solid rgba(255,255,255,0.1)" }} className="text-white">
                      <SelectItem value="todos">{placeholder}</SelectItem>
                      {options.map(opt => <SelectItem key={opt} value={opt}>{opt}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* ── KPI RESULTS ───────────────────────────────────────────── */}
        {hasCalculated && (
          <div className="space-y-4">
            <p className="text-white/40 text-xs font-semibold uppercase tracking-widest">📋 Resultados de Indicadores</p>
            {kpiGroups.map((group, groupIdx) => {
              const c = groupPalette[groupIdx % groupPalette.length];
              const emoji = groupEmojis[groupIdx % groupEmojis.length];
              const validKpis = group.kpis.filter(k => k.value !== null);
              if (validKpis.length === 0) return null;
              return (
                <section key={groupIdx} className={`rounded-3xl p-5 shadow-xl border ${c.border}`}
                  style={{ background: "rgba(255,255,255,0.04)", backdropFilter: "blur(12px)" }}>
                  {/* Section Header */}
                  <div className="flex items-center gap-2 mb-4">
                    <span className="text-lg">{emoji}</span>
                    <h3 className={`${c.accent} text-sm font-bold uppercase tracking-widest`}>{group.title}</h3>
                  </div>
                  {/* Cards Grid */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {group.kpis.map((kpi, kpiIdx) => {
                      if (kpi.value === null) return null;
                      const pct = kpi.isPercentage ? Math.min(Math.max(kpi.value, 0), 100) : null;
                      const valueColor = pct !== null
                        ? pct >= 80 ? "#34d399" : pct >= 50 ? "#fbbf24" : "#f87171"
                        : "#f8fafc";
                      const barColor = pct !== null
                        ? pct >= 80 ? "#34d399" : pct >= 50 ? "#fbbf24" : "#f87171"
                        : "";
                      return (
                        <div key={kpiIdx}
                          className="rounded-2xl p-4 transition-all hover:scale-[1.02] cursor-default"
                          style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.09)" }}>
                          <p className="text-white/45 text-xs font-medium mb-2 leading-tight">{kpi.title}</p>
                          <p className="text-3xl font-black leading-none mb-2" style={{ color: valueColor }}>
                            {kpi.isPercentage
                              ? `${kpi.value.toFixed(1)}%`
                              : kpi.value.toLocaleString('es-CO')}
                          </p>
                          {pct !== null && (
                            <div className="h-1.5 w-full rounded-full overflow-hidden mb-2" style={{ background: "rgba(255,255,255,0.1)" }}>
                              <div className="h-full rounded-full transition-all duration-700"
                                style={{ width: `${pct}%`, background: barColor }} />
                            </div>
                          )}
                          <p className="text-white/25 text-xs leading-snug">{kpi.description}</p>
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        )}

        {/* ── EXPORT BUTTONS ────────────────────────────────────────── */}
        {hasCalculated && (
          <section className="rounded-3xl p-6 shadow-2xl"
            style={{ background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.1)", backdropFilter: "blur(16px)" }}>
            <p className="text-white/40 text-xs font-semibold uppercase tracking-widest mb-4">📤 Exportar Resultados</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
              {[
                { id: "pdf",   label: "📄 Informe PDF",                                          onClick: handleGeneratePdf,            disabled: isLoading },
                { id: "masa",  label: isLoading ? "⏳ Generando..." : "📦 PDFs por IPS",          onClick: handleGeneratePdfsEnMasa,     disabled: isLoading || !ipsList.length },
                { id: "xlsx",  label: isLoading ? "⏳ Generando..." : "📊 Consolidado XLSX",      onClick: handleDownloadConsolidatedXls, disabled: isLoading || !hasCalculated },
                { id: "anual", label: isLoading ? "⏳ Generando..." : "📋 Informe Anual",  onClick: handleGenerateAnnualReport,   disabled: isLoading || !chartData || chartData.length === 0 },
              ].map(({ id, label, onClick, disabled }) => (
                <Button key={id} onClick={onClick} disabled={disabled} variant="outline"
                  className="h-12 rounded-xl font-semibold text-white border-white/15 transition-all hover:scale-[1.02] disabled:opacity-40"
                  style={{ background: "rgba(255,255,255,0.06)" }}>
                  {label}
                </Button>
              ))}
            </div>
          </section>
        )}

        {/* ── CONSOLIDADO ANUAL ───────────────────────────────────────── */}
        <section className="rounded-3xl p-6 shadow-2xl"
          style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.08)" }}>
          <p className="text-white/40 text-xs font-semibold uppercase tracking-widest mb-3">📊 Herramientas Adicionales</p>
          <a href="/consolidado-anual">
            <button className="w-full h-12 rounded-xl font-semibold text-white transition-all hover:scale-[1.01]"
              style={{ background: "linear-gradient(135deg, #6366f1, #8b5cf6)" }}>
              📋 Consolidado Anual por IPS
            </button>
          </a>
        </section>

        {/* ── FOOTER ────────────────────────────────────────────────── */}
        <footer className="text-center pb-6 pt-2">
          <p className="text-white/15 text-xs">Sistema de Indicadores Materno-Perinatales · Dusakawi EPSI · {new Date().getFullYear()}</p>
        </footer>

      </main>
    </div>
  );
}

    