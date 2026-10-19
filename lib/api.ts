/**
 * API Client for Cloud Run integration
 * This file contains functions to communicate with the Cloud Run backend
 */

import type { ContactoExcluidoBot } from '@/lib/exclusiones-bot-texto'
import type { EtapaBot } from '@/lib/types'

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'https://your-cloud-run-url.run.app'

export interface ApiResponse<T> {
  success: boolean
  data?: T
  error?: string
}

/**
 * Generic fetch wrapper with error handling
 */
async function apiCall<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<ApiResponse<T>> {
  try {
    const url = `${API_BASE_URL}${endpoint}`
    const response = await fetch(url, {
      headers: {
        'Content-Type': 'application/json',
        ...options.headers,
      },
      ...options,
    })

    if (!response.ok) {
      throw new Error(`API error: ${response.status} ${response.statusText}`)
    }

    const data = await response.json()
    return { success: true, data }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'
    console.error(`API call failed: ${errorMessage}`)
    return { success: false, error: errorMessage }
  }
}

async function internalApiCall<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<ApiResponse<T>> {
  try {
    const response = await fetch(endpoint, {
      headers: {
        'Content-Type': 'application/json',
        ...options.headers,
      },
      ...options,
    })

    const data = await response.json()

    if (!response.ok) {
      throw new Error(data.error || `API error: ${response.status} ${response.statusText}`)
    }

    return { success: true, data: data.data }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'
    console.error(`Internal API call failed: ${errorMessage}`)
    return { success: false, error: errorMessage }
  }
}

/**
 * Fetch campaigns from Cloud Run
 */
export async function getCampaigns() {
  return apiCall('/api/campaigns')
}

/**
 * Fetch campaign by ID
 */
export async function getCampaignById(id: string) {
  return apiCall(`/api/campaigns/${id}`)
}

/**
 * Create a new campaign
 */
export async function createCampaign(campaignData: any) {
  return internalApiCall('/api/campaigns', {
    method: 'POST',
    body: JSON.stringify(campaignData),
  })
}

/**
 * Contactos que se quitarán si la campaña va al Bot Educador (retiro, o
 * contrato en Admisión si es Pre-admisión)
 */
export async function getExclusionesBot(
  contacts: Array<{ numDoc: string; codigoAsociado: string; nombre: string }>,
  etapaBot: EtapaBot,
) {
  return internalApiCall<ContactoExcluidoBot[]>('/api/campaigns/exclusiones-bot', {
    method: 'POST',
    body: JSON.stringify({ contacts, etapaBot }),
  })
}

/**
 * Send campaign
 */
export async function sendCampaign(campaignId: string) {
  return apiCall(`/api/campaigns/${campaignId}/send`, {
    method: 'POST',
  })
}

export async function scheduleCampaign(campaignId: string, scheduledAt: string) {
  return internalApiCall(`/api/campaigns/${campaignId}/schedule`, {
    method: 'POST',
    body: JSON.stringify({ scheduledAt }),
  })
}

export async function cancelScheduledCampaign(campaignId: string) {
  return internalApiCall(`/api/campaigns/${campaignId}/schedule`, {
    method: 'DELETE',
  })
}

export async function deleteCampaign(campaignId: string) {
  return internalApiCall(`/api/campaigns/${campaignId}`, {
    method: 'DELETE',
  })
}

export type CampaignSendStats = { enviados: number; fallidos: number }

/**
 * Métricas de envío de un puñado de campañas (las visibles en la tabla).
 */
export async function getCampaignSendStats(ids: string[]) {
  return internalApiCall<Record<string, CampaignSendStats>>('/api/campaigns/stats', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  })
}

/**
 * Fetch templates from Cloud Run
 */
export async function getTemplates() {
  return apiCall('/api/templates')
}

/**
 * Fetch template by ID
 */
export async function getTemplateById(id: string) {
  return apiCall(`/api/templates/${id}`)
}

/**
 * Create a new template
 */
export async function createTemplate(templateData: any) {
  return apiCall('/api/templates', {
    method: 'POST',
    body: JSON.stringify(templateData),
  })
}

/**
 * Fetch contacts based on filters from BigQuery via Cloud Run
 */
export async function getContactsByFilters(filters: {
  segmento?: string
  estrategia?: string
}) {
  const queryParams = new URLSearchParams()
  if (filters.segmento) queryParams.append('segmento', filters.segmento)
  if (filters.estrategia) queryParams.append('estrategia', filters.estrategia)

  return apiCall(`/api/contacts?${queryParams.toString()}`)
}

/**
 * Fetch campaign metrics
 */
export async function getCampaignMetrics(campaignId: string) {
  return apiCall(`/api/campaigns/${campaignId}/metrics`)
}

export async function getBigQueryDatabases() {
  return internalApiCall('/api/bigquery/databases')
}

export async function getBigQueryContacts(filters: {
  databaseName: string
  segmento?: string | string[]
  estrategia?: string | string[]
  frente?: string | string[]
  rangoMonto?: string | string[]
  fecha1raAsamblea?: string | string[]
  gestionType?: 'gestion_m0' | 'gestion_cobranza'
}) {
  const queryParams = new URLSearchParams({
    databaseName: filters.databaseName,
  })

  // Cada filtro puede llevar varios valores: se envían como parámetros repetidos
  // (?segmento=A&segmento=B) para que el backend los lea con getAll().
  const appendMulti = (key: string, value?: string | string[]) => {
    if (!value) return
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item) queryParams.append(key, item)
    }
  }

  appendMulti('segmento', filters.segmento)
  appendMulti('estrategia', filters.estrategia)
  appendMulti('frente', filters.frente)
  appendMulti('rangoMonto', filters.rangoMonto)
  appendMulti('fecha1raAsamblea', filters.fecha1raAsamblea)
  if (filters.gestionType) queryParams.append('gestionType', filters.gestionType)

  return internalApiCall(`/api/bigquery/contacts?${queryParams.toString()}`)
}

export async function getBigQueryFrentes(databaseName: string) {
  const queryParams = new URLSearchParams({ databaseName })
  return internalApiCall(`/api/bigquery/frentes?${queryParams.toString()}`)
}

export async function getBigQueryEstrategias(databaseName: string) {
  const queryParams = new URLSearchParams({ databaseName })
  return internalApiCall(`/api/bigquery/estrategias?${queryParams.toString()}`)
}

export async function getBigQueryRangoMontos(databaseName: string) {
  const queryParams = new URLSearchParams({ databaseName })
  return internalApiCall(`/api/bigquery/rango-montos?${queryParams.toString()}`)
}

// Fechas distintas de Fec_1raAsamb en la tabla ("YYYY-MM-DD"). Con `frentes`,
// solo las que existen para esos frentes.
export async function getBigQueryFechas1raAsamblea(databaseName: string, frentes: string[] = []) {
  const queryParams = new URLSearchParams({ databaseName })
  for (const frente of frentes) {
    if (frente) queryParams.append('frente', frente)
  }
  return internalApiCall(`/api/bigquery/fechas-1ra-asamblea?${queryParams.toString()}`)
}
