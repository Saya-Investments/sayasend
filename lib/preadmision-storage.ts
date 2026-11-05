import { Storage } from '@google-cloud/storage'

import { parseServiceAccountKey } from '@/lib/gcs'
import { contratosDelSorteo, mensajeDeError } from '@/lib/preadmision-bigquery'
import { prisma } from '@/lib/prisma'

// Copia del sorteo de la bienvenida de Pre-admisión en Cloud Storage, además
// de BigQuery: UN solo CSV con todos los sorteos, una fila por contrato, con
// solo cuatro columnas: Mes_Corte, Codigo_Asociado, Fecha_Asamblea (la asamblea
// objetivo del sorteo) y Grupo (RETADOR o CONVENCIONAL). Cada día con sorteados
// nuevos se reescribe completo.
//
// Env vars:
// - DATALAKE_GCS_KEY (opcional): service account con permiso de escritura en
//   el bucket. Sin ella se usa la de BIG_QUERY_KEY, que necesita
//   roles/storage.objectAdmin sobre el bucket (objectCreator no alcanza: el
//   archivo se sobreescribe).

const BUCKET = 'etl-raw-reclamos-csv-colombia'
const ARCHIVO = 'preadmision/preadmision_retador_convencional.csv'
const COLUMNAS = ['Mes_Corte', 'Codigo_Asociado', 'Fecha_Asamblea', 'Grupo'] as const

export type SincronizacionStorage = { archivo: string | null; filas: number; error: string | null }

let storageClient: Storage | null = null

function getDatalakeStorage() {
  if (storageClient) return storageClient
  const credentials = parseServiceAccountKey(process.env.DATALAKE_GCS_KEY ? 'DATALAKE_GCS_KEY' : 'BIG_QUERY_KEY')
  storageClient = new Storage({ credentials, projectId: credentials.project_id })
  return storageClient
}

function celda(value: unknown) {
  if (value === null || value === undefined) return ''
  const texto = typeof value === 'object' ? JSON.stringify(value) : String(value)
  return /[",\r\n]/.test(texto) ? `"${texto.replace(/"/g, '""')}"` : texto
}

function aCsv(filas: Record<string, unknown>[]) {
  const lineas = filas.map((fila) => COLUMNAS.map((c) => celda(fila[c])).join(','))
  return [COLUMNAS.join(','), ...lineas].join('\n') + '\n'
}

// Si hay sorteados que aún no están en el CSV (o el archivo no existe), lo
// reescribe con TODOS los sorteados, así un reintento nunca lo deja a medias.
export async function sincronizarSorteoStorage(): Promise<SincronizacionStorage> {
  try {
    const file = getDatalakeStorage().bucket(BUCKET).file(ARCHIVO)

    const pendientes = await prisma.preadmision_sorteo.count({ where: { sincronizado_gcs_at: null } })
    if (pendientes === 0 && (await file.exists())[0]) return { archivo: null, filas: 0, error: null }

    const sorteados = await prisma.preadmision_sorteo.findMany({
      include: { campaigns: { select: { nombre: true } } },
      orderBy: [{ fecha_corrida: 'asc' }, { grupo: 'desc' }, { dni: 'asc' }],
    })
    const ahora = new Date()
    const contratos = await contratosDelSorteo(sorteados, () => ahora.toISOString())
    const filas = contratos.map(({ fila }) => ({
      Mes_Corte: fila.Mes_Corte,
      Codigo_Asociado: fila.Codigo_Asociado,
      Fecha_Asamblea: fila.Asamblea_Objetivo,
      Grupo: fila.Grupo,
    }))

    await file.save(aCsv(filas), {
      contentType: 'text/csv; charset=utf-8',
      resumable: false,
    })
    await prisma.preadmision_sorteo.updateMany({
      where: { id: { in: sorteados.map((s) => s.id) }, sincronizado_gcs_at: null },
      data: { sincronizado_gcs_at: ahora },
    })

    return { archivo: `gs://${BUCKET}/${ARCHIVO}`, filas: filas.length, error: null }
  } catch (error) {
    console.error('[PreadmisionStorage] No se pudo escribir el sorteo:', error)
    return { archivo: null, filas: 0, error: mensajeDeError(error) }
  }
}
