import { BigQuery } from '@google-cloud/bigquery'

import type { BigQueryColumn, BigQueryContactsPayload } from '@/lib/types'
import retencionRetadorPhones from '@/lib/retencion-retador-phones.json'

const BIGQUERY_PROJECT_ID = 'peak-emitter-350713'
const BIGQUERY_DATASET_ID = 'CDV_COL'
const TABLE_NAME_PATTERN = /^[A-Za-z0-9_]+$/

const RETENCION_RETADOR_PHONES: Record<string, string> = retencionRetadorPhones

// Filtro por fecha de último pago. Se evalúa fila por fila, según el frente del
// contrato, porque las dos reglas conviven:
//
// - Admisión Inaugural: entra quien tenga un pago registrado anterior al inicio
//   del ciclo siguiente. Es un corte laxo — en la práctica no excluye a nadie
//   que ya haya pagado alguna vez — y es el comportamiento que ese frente pidió.
// - Resto de frentes (Fidelización, Retención, Admisión, M1/M2/M3): entra solo
//   quien AÚN NO ha pagado la cuota del ciclo vigente, es decir sin pago
//   registrado o con el último pago anterior al inicio del ciclo actual. Si el
//   asociado paga durante el ciclo, sale del universo y deja de recibir envíos.
//
// El CASE manda un `Frente` NULL al ELSE, que es la regla estricta.
const FILTRO_PAGO_POR_FRENTE = `(
          CASE
            WHEN CAST(src.\`Frente\` AS STRING) = 'Admision Inaugural'
              THEN (
                src.\`Fec_Ult_Pag_CCAP\` IS NOT NULL
                AND src.\`Fec_Ult_Pag_CCAP\` < sig.fecha_inicio_siguiente
              )
            ELSE (
              src.\`Fec_Ult_Pag_CCAP\` IS NULL
              OR src.\`Fec_Ult_Pag_CCAP\` < ciclo.fecha_inicio_ciclo
            )
          END
        )`

type BigQueryCredentialShape = {
  project_id?: string
  private_key?: string
  client_email?: string
}

export type BigQueryTableInfo = {
  id: string
  name: string
}

export type BigQueryContactFilters = {
  segmento?: string | string[]
  estrategia?: string | string[]
  frente?: string | string[]
  rangoMonto?: string | string[]
  // Fechas "YYYY-MM-DD" de la columna Fec_1raAsamb (fecha de 1ra asamblea).
  fecha1raAsamblea?: string | string[]
}

// Las fechas del filtro viajan como texto "YYYY-MM-DD" y se comparan contra la
// columna ya formateada: mandar el parámetro como DATE hace que el cliente lo
// envíe mal y la consulta vuelva vacía sin error (ver `cicloDeAsamblea`).
const FECHA_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function toFechaFilterList(value?: string | string[]): string[] {
  return toFilterList(value).filter((v) => FECHA_ISO_PATTERN.test(v))
}

// Normaliza un filtro (string único, arreglo o undefined) a una lista de
// valores no vacíos. Permite seleccionar varios valores por filtro.
function toFilterList(value?: string | string[]): string[] {
  if (value == null) return []
  const arr = Array.isArray(value) ? value : [value]
  return arr.map((v) => String(v).trim()).filter((v) => v.length > 0)
}

let bigQueryClient: BigQuery | null = null

function parseBigQueryCredentials(): BigQueryCredentialShape {
  const rawCredentials = process.env.BIG_QUERY_KEY

  if (!rawCredentials) {
    throw new Error('BIG_QUERY_KEY is not defined')
  }

  let normalizedCredentials = rawCredentials.trim()

  if (
    (normalizedCredentials.startsWith("'") && normalizedCredentials.endsWith("'")) ||
    (normalizedCredentials.startsWith('"') && normalizedCredentials.endsWith('"'))
  ) {
    normalizedCredentials = normalizedCredentials.slice(1, -1)
  }

  const credentials = JSON.parse(normalizedCredentials) as BigQueryCredentialShape

  if (credentials.private_key) {
    credentials.private_key = credentials.private_key.replace(/\\n/g, '\n')
  }

  return credentials
}

export function getBigQueryClient() {
  if (!bigQueryClient) {
    const credentials = parseBigQueryCredentials()

    bigQueryClient = new BigQuery({
      projectId: credentials.project_id ?? BIGQUERY_PROJECT_ID,
      credentials,
    })
  }

  return bigQueryClient
}

function validateTableName(tableName: string) {
  if (!TABLE_NAME_PATTERN.test(tableName)) {
    throw new Error('Invalid BigQuery table name')
  }
}

function serializeBigQueryValue(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null
  }

  if (Array.isArray(value)) {
    return value.map(serializeBigQueryValue)
  }

  if (value instanceof Date) {
    return value.toISOString()
  }

  if (typeof value === 'object') {
    if ('value' in (value as Record<string, unknown>) && typeof (value as { value?: unknown }).value !== 'object') {
      return (value as { value?: unknown }).value ?? null
    }

    if (typeof (value as { toJSON?: () => unknown }).toJSON === 'function') {
      return (value as { toJSON: () => unknown }).toJSON()
    }

    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, nestedValue]) => [
        key,
        serializeBigQueryValue(nestedValue),
      ]),
    )
  }

  return value
}

function toStringValue(value: unknown) {
  if (value === null || value === undefined) {
    return ''
  }

  return String(value)
}

function toNullableString(value: unknown) {
  if (value === null || value === undefined || value === '') {
    return null
  }

  return String(value)
}

function toNumber(value: unknown) {
  if (typeof value === 'number') {
    return value
  }

  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isNaN(parsed) ? 0 : parsed
  }

  return 0
}

// A diferencia de `toNumber`, distingue "sin dato" (null) de "cero", que para
// un entero de negocio como Cta_Act_Pag son cosas distintas.
function toNullableInt(value: unknown) {
  if (value === null || value === undefined || value === '') {
    return null
  }

  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null
}

const SPANISH_MONTHS = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
]

const COMBINING_DIACRITICS = new RegExp('[\\u0300-\\u036f]', 'g')

function stripAccents(value: string): string {
  return value.normalize('NFD').replace(COMBINING_DIACRITICS, '')
}

function matchOriginalCase(original: string, replacement: string): string {
  if (original === original.toUpperCase()) return replacement.toUpperCase()
  if (original[0] === original[0].toUpperCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1)
  }
  return replacement
}

// El valor de `mes` que devuelve BigQuery corresponde al mes de corte actual,
// pero la campaña se envía pensando en el ciclo siguiente, así que mostramos
// y guardamos el mes posterior.
function addOneMonthToMes(value: string): string {
  if (!value) return value

  const trimmed = value.trim()
  if (!trimmed) return value

  const yearMonthMatch = trimmed.match(/^(\d{4})(\d{2})$/)
  if (yearMonthMatch) {
    const [, yearText, monthText] = yearMonthMatch
    const date = new Date(Number(yearText), Number(monthText) - 1, 1)
    date.setMonth(date.getMonth() + 1)
    return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}`
  }

  const normalized = stripAccents(trimmed.toLowerCase())
  const index = SPANISH_MONTHS.indexOf(normalized)
  if (index !== -1) {
    return matchOriginalCase(trimmed, SPANISH_MONTHS[(index + 1) % 12])
  }

  return value
}

export async function listBigQueryTables(): Promise<BigQueryTableInfo[]> {
  const dataset = getBigQueryClient().dataset(BIGQUERY_DATASET_ID)
  const [tables] = await dataset.getTables()

  return tables
    .map((table) => ({
      id: table.id ?? '',
      name: table.id ?? '',
    }))
    .filter((table) => table.id)
    .sort((left, right) => left.name.localeCompare(right.name))
}

export async function listBigQueryFrentes(tableName: string): Promise<string[]> {
  validateTableName(tableName)

  const query = `
    SELECT DISTINCT CAST(\`Frente\` AS STRING) AS frente
    FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${tableName}\`
    WHERE \`Frente\` IS NOT NULL
      AND CAST(\`Frente\` AS STRING) != ''
    ORDER BY frente
  `

  const [rows] = await getBigQueryClient().query({ query })

  return rows
    .map((row) => {
      const serialized = serializeBigQueryValue(row) as Record<string, unknown>
      return toNullableString(serialized.frente)
    })
    .filter((value): value is string => value !== null)
}

export async function listBigQueryEstrategias(tableName: string): Promise<string[]> {
  validateTableName(tableName)

  const query = `
    SELECT DISTINCT CAST(\`estrategia\` AS STRING) AS estrategia
    FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${tableName}\`
    WHERE \`estrategia\` IS NOT NULL
      AND CAST(\`estrategia\` AS STRING) != ''
    ORDER BY estrategia
  `

  const [rows] = await getBigQueryClient().query({ query })

  return rows
    .map((row) => {
      const serialized = serializeBigQueryValue(row) as Record<string, unknown>
      return toNullableString(serialized.estrategia)
    })
    .filter((value): value is string => value !== null)
}

export async function listBigQueryRangoMontos(tableName: string): Promise<string[]> {
  validateTableName(tableName)

  const query = `
    SELECT DISTINCT CAST(\`rango_monto\` AS STRING) AS rango_monto
    FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${tableName}\`
    WHERE \`rango_monto\` IS NOT NULL
      AND CAST(\`rango_monto\` AS STRING) != ''
    ORDER BY rango_monto
  `

  const [rows] = await getBigQueryClient().query({ query })

  return rows
    .map((row) => {
      const serialized = serializeBigQueryValue(row) as Record<string, unknown>
      return toNullableString(serialized.rango_monto)
    })
    .filter((value): value is string => value !== null)
}

// Fechas distintas de 1ra asamblea en la tabla, como "YYYY-MM-DD" y de la más
// reciente a la más antigua (las próximas asambleas son las que se filtran).
// Si vienen `frentes`, solo se devuelven las fechas que existen para esos
// frentes (filtro en cascada, como en Excel). Igual que la consulta de
// contactos, solo mira las filas del ciclo de pago vigente (`mes_corte` igual
// al ciclo activo de `ciclos_pago`): la tabla guarda un corte por mes y las
// fechas de otros meses no producirían contactos.
export async function listBigQueryFechas1raAsamblea(
  tableName: string,
  frentes: string[] = [],
): Promise<string[]> {
  validateTableName(tableName)

  const frenteList = toFilterList(frentes)
  const frenteClause = frenteList.length > 0 ? 'AND CAST(src.`Frente` AS STRING) IN UNNEST(@frente)' : ''
  const params: Record<string, string[]> = frenteList.length > 0 ? { frente: frenteList } : {}

  const query = `
    WITH ciclo_activo AS (
      SELECT mes_corte_label
      FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.ciclos_pago\`
      WHERE CURRENT_DATE('America/Bogota') BETWEEN fecha_inicio_ciclo AND fecha_fin_ciclo
      QUALIFY ROW_NUMBER() OVER (ORDER BY fecha_inicio_ciclo DESC) = 1
    )
    SELECT DISTINCT FORMAT_DATE('%Y-%m-%d', SAFE_CAST(src.\`Fec_1raAsamb\` AS DATE)) AS fecha
    FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${tableName}\` src
    JOIN ciclo_activo ciclo
      ON CAST(src.\`mes_corte\` AS STRING) = CAST(ciclo.mes_corte_label AS STRING)
    WHERE SAFE_CAST(src.\`Fec_1raAsamb\` AS DATE) IS NOT NULL
      ${frenteClause}
    ORDER BY fecha DESC
  `

  const [rows] = await getBigQueryClient().query({ query, params })

  return rows
    .map((row) => {
      const serialized = serializeBigQueryValue(row) as Record<string, unknown>
      return toNullableString(serialized.fecha)
    })
    .filter((value): value is string => value !== null)
}

export async function queryBigQueryContactsCobranza(
  tableName: string,
  filters: BigQueryContactFilters,
): Promise<BigQueryContactsPayload> {
  validateTableName(tableName)

  const clauses: string[] = []
  const params: Record<string, string | string[]> = {}

  const segmentos = toFilterList(filters.segmento)
  if (segmentos.length > 0) {
    clauses.push('CAST(src.`segmento` AS STRING) IN UNNEST(@segmento)')
    params.segmento = segmentos
  }

  const estrategias = toFilterList(filters.estrategia)
  if (estrategias.length > 0) {
    clauses.push('CAST(src.`estrategia` AS STRING) IN UNNEST(@estrategia)')
    params.estrategia = estrategias
  }

  const frentes = toFilterList(filters.frente)
  if (frentes.length > 0) {
    clauses.push('CAST(src.`Frente` AS STRING) IN UNNEST(@frente)')
    params.frente = frentes
  }

  const rangoMontos = toFilterList(filters.rangoMonto)
  if (rangoMontos.length > 0) {
    clauses.push('CAST(src.`rango_monto` AS STRING) IN UNNEST(@rangoMonto)')
    params.rangoMonto = rangoMontos
  }

  const fechas1raAsamblea = toFechaFilterList(filters.fecha1raAsamblea)
  if (fechas1raAsamblea.length > 0) {
    clauses.push(
      "FORMAT_DATE('%Y-%m-%d', SAFE_CAST(src.`Fec_1raAsamb` AS DATE)) IN UNNEST(@fecha1raAsamblea)",
    )
    params.fecha1raAsamblea = fechas1raAsamblea
  }

  const whereClause = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : ''

  const query = `
    WITH ciclo_activo AS (
      SELECT
        fecha_inicio_ciclo,
        fecha_fin_ciclo,
        mes_corte,
        mes_corte_label
      FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.ciclos_pago\`
      WHERE CURRENT_DATE('America/Bogota') BETWEEN fecha_inicio_ciclo AND fecha_fin_ciclo
      QUALIFY ROW_NUMBER() OVER (ORDER BY fecha_inicio_ciclo DESC) = 1
    ),
    ciclo_siguiente AS (
      SELECT
        fecha_inicio_ciclo AS fecha_inicio_siguiente
      FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.ciclos_pago\`
      WHERE fecha_inicio_ciclo > (SELECT fecha_fin_ciclo FROM ciclo_activo)
      QUALIFY ROW_NUMBER() OVER (ORDER BY fecha_inicio_ciclo ASC) = 1
    ),
    ciclo_anterior AS (
      SELECT
        SPLIT(mes_corte_label, ' ')[SAFE_OFFSET(0)] AS mes_pasado,
        fecha_fin_ciclo AS fecha_vencimiento_pasado
      FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.ciclos_pago\`
      WHERE fecha_fin_ciclo < (SELECT fecha_inicio_ciclo FROM ciclo_activo)
      QUALIFY ROW_NUMBER() OVER (ORDER BY fecha_fin_ciclo DESC) = 1
    ),
    fondos_dedup AS (
      SELECT *
      FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.BD_FONDOS_COL\`
      QUALIFY ROW_NUMBER() OVER (PARTITION BY CAST(\`Codigo_Asociado\` AS STRING) ORDER BY 1) = 1
    ),
    -- La tabla guarda un snapshot por día y por asociado: nos quedamos con el
    -- más reciente. Ordenar por constante dejaba la fila al azar y los
    -- snapshots anteriores a mayo 2026 traen \`Cta_Act_Pag\` en NULL.
    snap_dedup AS (
      SELECT *
      FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.BDfondos_snapshots\`
      QUALIFY ROW_NUMBER() OVER (
        PARTITION BY CAST(\`Codigo_Asociado\` AS STRING)
        ORDER BY \`fecha_snapshot\` DESC
      ) = 1
    ),
    contratos_pendientes AS (
      SELECT
        CAST(src.\`Contrato\` AS STRING) AS contrato,
        CAST(src.\`DNI\` AS STRING) AS dni,
        SAFE_CAST(src.\`probabilidad\` AS NUMERIC) AS probabilidad,
        CAST(src.\`segmento\` AS STRING) AS segmento,
        CAST(src.\`estrategia\` AS STRING) AS estrategia,
        CAST(src.\`Frente\` AS STRING) AS frente,
        CAST(src.\`rango_monto\` AS STRING) AS rango_monto,
        sig.fecha_inicio_siguiente AS fecha_asamblea,
        ciclo.fecha_fin_ciclo AS fecha_vencimiento,
        CAST(src.\`mes\` AS STRING) AS mes,
        src.\`Fec_Ult_Pag_CCAP\` AS fec_ult_pag_ccap,
        SAFE_CAST(src.\`Mora\` AS NUMERIC) AS mora,
        SAFE_CAST(src.\`Fec_1raAsamb\` AS DATE) AS fecha_1ra_asamblea,
        SAFE_CAST(src.\`Fec_Inscripcion\` AS DATE) AS fecha_inscripcion,
        ant.mes_pasado,
        ant.fecha_vencimiento_pasado
      FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${tableName}\` src
      JOIN ciclo_activo ciclo
        ON CAST(src.\`mes_corte\` AS STRING) = CAST(ciclo.mes_corte_label AS STRING)
      CROSS JOIN ciclo_siguiente sig
      CROSS JOIN ciclo_anterior ant
      WHERE ${FILTRO_PAGO_POR_FRENTE}
        ${whereClause}
      QUALIFY ROW_NUMBER() OVER (
        PARTITION BY CAST(src.\`Contrato\` AS STRING)
        ORDER BY src.\`Fec_Ult_Pag_CCAP\` DESC NULLS LAST
      ) = 1
    ),
    contratos_con_fondos AS (
      SELECT
        c.*,
        CAST(fondos.\`Nombres\` AS STRING) AS nombre,
        CAST(fondos.\`Telefono_2\` AS STRING) AS telefono,
        NULLIF(TRIM(CAST(fondos.\`Telefono_3\` AS STRING)), '') AS telefono3,
        SAFE_CAST(snap.\`C_Adm\` AS NUMERIC) AS c_adm,
        SAFE_CAST(snap.\`C_Cap\` AS NUMERIC) AS c_cap,
        SAFE_CAST(snap.\`Cta_Act_Pag\` AS INT64) AS cta_act_pag
      FROM contratos_pendientes c
      LEFT JOIN fondos_dedup fondos
        ON c.contrato = CAST(fondos.\`Codigo_Asociado\` AS STRING)
      LEFT JOIN snap_dedup snap
        ON c.contrato = CAST(snap.\`Codigo_Asociado\` AS STRING)
    )
    SELECT
      STRING_AGG(DISTINCT contrato ORDER BY contrato) AS codigoAsociado,
      dni AS numDoc,
      ANY_VALUE(probabilidad) AS probabilidadPago,
      ANY_VALUE(segmento) AS segmento,
      ANY_VALUE(estrategia) AS gestion,
      ANY_VALUE(frente) AS frente,
      ANY_VALUE(rango_monto) AS rangoMonto,
      ANY_VALUE(nombre) AS nombre,
      ANY_VALUE(telefono) AS telefono,
      -- Telefono_3 casi siempre viene vacío: nos quedamos con el primero de los
      -- contratos del DNI que sí lo tenga (los NULL se ignoran en ANY_VALUE).
      ANY_VALUE(telefono3) AS telefono3,
      SUM(IFNULL(c_adm + c_cap, 0)) AS monto,
      SUM(IFNULL(2 * (c_adm + c_cap), 0)) AS monto_1,
      SUM(IFNULL(3 * (c_adm + c_cap), 0)) AS monto_2,
      SUM(IFNULL(4 * (c_adm + c_cap), 0)) AS monto_3,
      -- Un DNI puede tener varios Codigo_Asociado y cada uno su propio
      -- Cta_Act_Pag; el envío es por persona, así que nos quedamos con el mayor.
      MAX(cta_act_pag) AS ctaActPag,
      ANY_VALUE(fecha_asamblea) AS fechaAsamblea,
      ANY_VALUE(fecha_vencimiento) AS fechaVencimiento,
      ANY_VALUE(mes) AS mes,
      ANY_VALUE(fec_ult_pag_ccap) AS fecUltPagCcap,
      ANY_VALUE(fec_ult_pag_ccap) AS fechaUltimoPago,
      ANY_VALUE(mes_pasado) AS mesPasado,
      ANY_VALUE(fecha_vencimiento_pasado) AS fechaVencimientoPasado,
      -- Cada contrato tiene su propia 1ra asamblea e inscripción: tomamos las
      -- del primer contrato de \`codigoAsociado\` para que sean coherentes.
      ANY_VALUE(fecha_1ra_asamblea HAVING MIN contrato) AS fecha1raAsamblea,
      ANY_VALUE(fecha_inscripcion HAVING MIN contrato) AS fechaInscripcion
    FROM contratos_con_fondos
    GROUP BY dni
    ORDER BY segmento, monto DESC
  `

  const [rows] = await getBigQueryClient().query({ query, params })
  const serializedRows = rows.map((row) => serializeBigQueryValue(row) as Record<string, unknown>)

  const contacts = serializedRows.map((row) => {
    const numDoc = toStringValue(row.numDoc)
    let telefono = toStringValue(row.telefono)

    if (!telefono && numDoc) {
      const fallback = RETENCION_RETADOR_PHONES[numDoc]
      if (fallback) {
        telefono = fallback
      }
    }

    return {
      codigoAsociado: toStringValue(row.codigoAsociado),
      numDoc,
      probabilidadPago: toNumber(row.probabilidadPago),
      segmento: toStringValue(row.segmento),
      gestion: toStringValue(row.gestion),
      frente: toNullableString(row.frente),
      rangoMonto: toNullableString(row.rangoMonto),
      nombre: toStringValue(row.nombre),
      telefono,
      telefono3: toNullableString(row.telefono3),
      monto: toNumber(row.monto),
      monto1: toNumber(row.monto_1),
      monto2: toNumber(row.monto_2),
      monto3: toNumber(row.monto_3),
      ctaActPag: toNullableInt(row.ctaActPag),
      fechaAsamblea: toNullableString(row.fechaAsamblea),
      fechaVencimiento: toNullableString(row.fechaVencimiento),
      mes: addOneMonthToMes(toNullableString(row.mes) ?? ''),
      fecUltPagCcap: toNullableString(row.fecUltPagCcap),
      fechaUltimoPago: toNullableString(row.fechaUltimoPago),
      mesPasado: toNullableString(row.mesPasado),
      fechaVencimientoPasado: toNullableString(row.fechaVencimientoPasado),
      fecha1raAsamblea: toNullableString(row.fecha1raAsamblea),
      fechaInscripcion: toNullableString(row.fechaInscripcion),
    }
  })

  const columns: BigQueryColumn[] = [
    { name: 'codigoAsociado', type: 'STRING' },
    { name: 'numDoc', type: 'STRING' },
    { name: 'probabilidadPago', type: 'NUMERIC' },
    { name: 'segmento', type: 'STRING' },
    { name: 'gestion', type: 'STRING' },
    { name: 'frente', type: 'STRING' },
    { name: 'rangoMonto', type: 'STRING' },
    { name: 'nombre', type: 'STRING' },
    { name: 'telefono', type: 'STRING' },
    { name: 'telefono3', type: 'STRING' },
    { name: 'monto', type: 'NUMERIC' },
    { name: 'monto1', type: 'NUMERIC' },
    { name: 'monto2', type: 'NUMERIC' },
    { name: 'monto3', type: 'NUMERIC' },
    { name: 'ctaActPag', type: 'INTEGER' },
    { name: 'fechaAsamblea', type: 'DATE' },
    { name: 'fechaVencimiento', type: 'DATE' },
    { name: 'mes', type: 'STRING' },
    { name: 'fecUltPagCcap', type: 'DATE' },
    { name: 'mesPasado', type: 'STRING' },
    { name: 'fechaVencimientoPasado', type: 'DATE' },
  ]

  return {
    columns,
    contacts,
  }
}

export async function queryBigQueryContacts(
  tableName: string,
  filters: BigQueryContactFilters,
): Promise<BigQueryContactsPayload> {
  validateTableName(tableName)

  const clauses: string[] = []
  const params: Record<string, string | string[]> = {}

  const segmentos = toFilterList(filters.segmento)
  if (segmentos.length > 0) {
    clauses.push('CAST(src.`segmento` AS STRING) IN UNNEST(@segmento)')
    params.segmento = segmentos
  }

  const estrategias = toFilterList(filters.estrategia)
  if (estrategias.length > 0) {
    clauses.push('CAST(src.`estrategia` AS STRING) IN UNNEST(@estrategia)')
    params.estrategia = estrategias
  }

  const frentes = toFilterList(filters.frente)
  if (frentes.length > 0) {
    clauses.push('CAST(src.`Frente` AS STRING) IN UNNEST(@frente)')
    params.frente = frentes
  }

  const rangoMontos = toFilterList(filters.rangoMonto)
  if (rangoMontos.length > 0) {
    clauses.push('CAST(src.`rango_monto` AS STRING) IN UNNEST(@rangoMonto)')
    params.rangoMonto = rangoMontos
  }

  const fechas1raAsamblea = toFechaFilterList(filters.fecha1raAsamblea)
  if (fechas1raAsamblea.length > 0) {
    clauses.push(
      "FORMAT_DATE('%Y-%m-%d', SAFE_CAST(src.`Fec_1raAsamb` AS DATE)) IN UNNEST(@fecha1raAsamblea)",
    )
    params.fecha1raAsamblea = fechas1raAsamblea
  }

  const whereClause = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : ''

  const query = `
    WITH ciclo_activo AS (
      SELECT
        fecha_inicio_ciclo,
        fecha_fin_ciclo,
        mes_corte,
        mes_corte_label
      FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.ciclos_pago\`
      WHERE CURRENT_DATE('America/Bogota') BETWEEN fecha_inicio_ciclo AND fecha_fin_ciclo
      QUALIFY ROW_NUMBER() OVER (ORDER BY fecha_inicio_ciclo DESC) = 1
    ),
    ciclo_siguiente AS (
      SELECT
        fecha_inicio_ciclo AS fecha_inicio_siguiente
      FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.ciclos_pago\`
      WHERE fecha_inicio_ciclo > (SELECT fecha_fin_ciclo FROM ciclo_activo)
      QUALIFY ROW_NUMBER() OVER (ORDER BY fecha_inicio_ciclo ASC) = 1
    ),
    fondos_dedup AS (
      SELECT *
      FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.BD_FONDOS_COL\`
      QUALIFY ROW_NUMBER() OVER (PARTITION BY CAST(\`Codigo_Asociado\` AS STRING) ORDER BY 1) = 1
    ),
    -- La tabla guarda un snapshot por día y por asociado: nos quedamos con el
    -- más reciente. Ordenar por constante dejaba la fila al azar y los
    -- snapshots anteriores a mayo 2026 traen \`Cta_Act_Pag\` en NULL.
    snap_dedup AS (
      SELECT *
      FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.BDfondos_snapshots\`
      QUALIFY ROW_NUMBER() OVER (
        PARTITION BY CAST(\`Codigo_Asociado\` AS STRING)
        ORDER BY \`fecha_snapshot\` DESC
      ) = 1
    ),
    contratos_pendientes AS (
      SELECT
        CAST(src.\`Contrato\` AS STRING) AS contrato,
        CAST(src.\`DNI\` AS STRING) AS dni,
        SAFE_CAST(src.\`probabilidad\` AS NUMERIC) AS probabilidad,
        CAST(src.\`segmento\` AS STRING) AS segmento,
        CAST(src.\`estrategia\` AS STRING) AS estrategia,
        CAST(src.\`Frente\` AS STRING) AS frente,
        CAST(src.\`rango_monto\` AS STRING) AS rango_monto,
        SAFE_CAST(src.\`Cuota\` AS NUMERIC) AS cuota,
        sig.fecha_inicio_siguiente AS fecha_asamblea,
        ciclo.fecha_fin_ciclo AS fecha_vencimiento,
        CAST(src.\`mes\` AS STRING) AS mes,
        src.\`Fec_Ult_Pag_CCAP\` AS fec_ult_pag_ccap,
        SAFE_CAST(src.\`Fec_1raAsamb\` AS DATE) AS fecha_1ra_asamblea,
        SAFE_CAST(src.\`Fec_Inscripcion\` AS DATE) AS fecha_inscripcion
      FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.${tableName}\` src
      JOIN ciclo_activo ciclo
        ON CAST(src.\`mes_corte\` AS STRING) = CAST(ciclo.mes_corte_label AS STRING)
      CROSS JOIN ciclo_siguiente sig
      WHERE ${FILTRO_PAGO_POR_FRENTE}
        ${whereClause}
      QUALIFY ROW_NUMBER() OVER (
        PARTITION BY CAST(src.\`Contrato\` AS STRING)
        ORDER BY src.\`Fec_Ult_Pag_CCAP\` DESC NULLS LAST
      ) = 1
    ),
    contratos_con_fondos AS (
      SELECT
        c.*,
        CAST(fondos.\`Nombres\` AS STRING) AS nombre,
        CAST(fondos.\`Telefono_2\` AS STRING) AS telefono,
        NULLIF(TRIM(CAST(fondos.\`Telefono_3\` AS STRING)), '') AS telefono3,
        SAFE_CAST(snap.\`Cta_Act_Pag\` AS INT64) AS cta_act_pag
      FROM contratos_pendientes c
      LEFT JOIN fondos_dedup fondos
        ON c.contrato = CAST(fondos.\`Codigo_Asociado\` AS STRING)
      LEFT JOIN snap_dedup snap
        ON c.contrato = CAST(snap.\`Codigo_Asociado\` AS STRING)
    )
    SELECT
      STRING_AGG(contrato, ', ' ORDER BY IFNULL(cuota, 0) DESC) AS codigoAsociado,
      dni AS numDoc,
      ANY_VALUE(probabilidad HAVING MAX IFNULL(cuota, 0)) AS probabilidadPago,
      ANY_VALUE(segmento HAVING MAX IFNULL(cuota, 0)) AS segmento,
      ANY_VALUE(estrategia HAVING MAX IFNULL(cuota, 0)) AS gestion,
      ANY_VALUE(frente HAVING MAX IFNULL(cuota, 0)) AS frente,
      ANY_VALUE(rango_monto HAVING MAX IFNULL(cuota, 0)) AS rangoMonto,
      ANY_VALUE(nombre HAVING MAX IFNULL(cuota, 0)) AS nombre,
      ANY_VALUE(telefono HAVING MAX IFNULL(cuota, 0)) AS telefono,
      -- Telefono_3 casi siempre viene vacío: en vez de atarlo al contrato de
      -- mayor cuota, tomamos el primero de los contratos del DNI que lo tenga.
      ANY_VALUE(telefono3) AS telefono3,
      SUM(IFNULL(cuota, 0)) AS monto,
      -- Un DNI puede tener varios Codigo_Asociado y cada uno su propio
      -- Cta_Act_Pag; el envío es por persona, así que nos quedamos con el mayor.
      MAX(cta_act_pag) AS ctaActPag,
      ANY_VALUE(fecha_asamblea HAVING MAX IFNULL(cuota, 0)) AS fechaAsamblea,
      ANY_VALUE(fecha_vencimiento HAVING MAX IFNULL(cuota, 0)) AS fechaVencimiento,
      ANY_VALUE(mes HAVING MAX IFNULL(cuota, 0)) AS mes,
      ANY_VALUE(fec_ult_pag_ccap HAVING MAX IFNULL(cuota, 0)) AS fecUltPagCcap,
      ANY_VALUE(fec_ult_pag_ccap HAVING MAX IFNULL(cuota, 0)) AS fechaUltimoPago,
      ANY_VALUE(fecha_1ra_asamblea HAVING MAX IFNULL(cuota, 0)) AS fecha1raAsamblea,
      ANY_VALUE(fecha_inscripcion HAVING MAX IFNULL(cuota, 0)) AS fechaInscripcion
    FROM contratos_con_fondos
    GROUP BY dni
    ORDER BY segmento, monto DESC
  `

  const [rows] = await getBigQueryClient().query({ query, params })
  const serializedRows = rows.map((row) => serializeBigQueryValue(row) as Record<string, unknown>)

  const contacts = serializedRows.map((row) => {
    const numDoc = toStringValue(row.numDoc)
    let telefono = toStringValue(row.telefono)

    if (!telefono && numDoc) {
      const fallback = RETENCION_RETADOR_PHONES[numDoc]
      if (fallback) {
        telefono = fallback
      }
    }

    return {
      codigoAsociado: toStringValue(row.codigoAsociado),
      numDoc,
      probabilidadPago: toNumber(row.probabilidadPago),
      segmento: toStringValue(row.segmento),
      gestion: toStringValue(row.gestion),
      frente: toNullableString(row.frente),
      rangoMonto: toNullableString(row.rangoMonto),
      nombre: toStringValue(row.nombre),
      telefono,
      telefono3: toNullableString(row.telefono3),
      monto: toNumber(row.monto),
      ctaActPag: toNullableInt(row.ctaActPag),
      fechaAsamblea: toNullableString(row.fechaAsamblea),
      fechaVencimiento: toNullableString(row.fechaVencimiento),
      mes: addOneMonthToMes(toNullableString(row.mes) ?? ''),
      fecUltPagCcap: toNullableString(row.fecUltPagCcap),
      fechaUltimoPago: toNullableString(row.fechaUltimoPago),
      fecha1raAsamblea: toNullableString(row.fecha1raAsamblea),
      fechaInscripcion: toNullableString(row.fechaInscripcion),
    }
  })

  const columns: BigQueryColumn[] = [
    { name: 'codigoAsociado', type: 'STRING' },
    { name: 'numDoc', type: 'STRING' },
    { name: 'probabilidadPago', type: 'NUMERIC' },
    { name: 'segmento', type: 'STRING' },
    { name: 'gestion', type: 'STRING' },
    { name: 'frente', type: 'STRING' },
    { name: 'rangoMonto', type: 'STRING' },
    { name: 'nombre', type: 'STRING' },
    { name: 'telefono', type: 'STRING' },
    { name: 'telefono3', type: 'STRING' },
    { name: 'monto', type: 'NUMERIC' },
    { name: 'ctaActPag', type: 'INTEGER' },
    { name: 'fechaAsamblea', type: 'DATE' },
    { name: 'fechaVencimiento', type: 'DATE' },
    { name: 'mes', type: 'STRING' },
    { name: 'fecUltPagCcap', type: 'DATE' },
  ]

  return {
    columns,
    contacts,
  }
}

// Inscritos ACTIVOS cuya 1ra asamblea es `asamblea` ("YYYY-MM-DD"), con TODAS
// las columnas de BD_FONDOS_COL: una fila por contrato, ya serializada.
export async function queryInscritosPreadmision(asamblea: string): Promise<Record<string, unknown>[]> {
  const query = `
    SELECT *
    FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.BD_FONDOS_COL\`
    WHERE \`Estado_Asociado\` = 'ACTIVO'
      AND DATE(\`Fec_1raAsamb\`) = @asamblea
      AND \`Num_Doc\` IS NOT NULL
  `

  const [rows] = await getBigQueryClient().query({ query, params: { asamblea } })
  return rows.map((row) => serializeBigQueryValue(row) as Record<string, unknown>)
}

// Tabla donde se acumula, ciclo a ciclo, cada contrato que entró al sorteo de
// la bienvenida de Pre-admisión (retador o convencional).
export const TABLA_SORTEO_PREADMISION = 'Preadmision_Bienvenida_Sorteo'

// El ciclo de pago al que pertenece una asamblea objetivo: el que termina justo
// antes de ella (la asamblea del 10/11 cierra el ciclo 202610 "Octubre 2026").
export async function cicloDeAsamblea(asamblea: string): Promise<{ mesCorte: string; ciclo: string }> {
  const query = `
    SELECT mes_corte, mes_corte_label
    FROM \`${BIGQUERY_PROJECT_ID}.${BIGQUERY_DATASET_ID}.ciclos_pago\`
    WHERE fecha_inicio_ciclo < DATE(@asamblea)
    ORDER BY fecha_inicio_ciclo DESC
    LIMIT 1
  `
  // El parámetro va como texto y se convierte en el SQL: con `types: DATE` el
  // cliente lo manda mal y la consulta vuelve vacía sin error.
  const [rows] = await getBigQueryClient().query({ query, params: { asamblea } })
  if (rows.length === 0) {
    throw new Error(`ciclos_pago no tiene un ciclo anterior a la asamblea ${asamblea}`)
  }
  return { mesCorte: toStringValue(rows[0].mes_corte), ciclo: toStringValue(rows[0].mes_corte_label) }
}

// Streaming insert: solo agrega filas. `insertId` evita duplicados si un
// reintento manda la misma fila dos veces.
export async function insertarSorteoPreadmision(filas: Array<{ insertId: string; json: Record<string, unknown> }>) {
  if (filas.length === 0) return
  await getBigQueryClient().dataset(BIGQUERY_DATASET_ID).table(TABLA_SORTEO_PREADMISION).insert(filas, { raw: true })
}
