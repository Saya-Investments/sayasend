export interface Variable {
  id: string
  name: string
  placeholder: string
  type: 'text' | 'number' | 'date'
}

export interface Template {
  id: string
  name: string
  description: string
  content: string
  variables: Variable[]
  createdAt: Date
  updatedAt: Date
}

export interface CampaignContact {
  [key: string]: unknown
  codigoAsociado: string
  numDoc: string
  probabilidadPago?: number
  segmento: string
  rangoMonto?: string | null
  gestion?: string
  frente?: string | null
  nombre: string
  telefono: string
  telefono3?: string | null
  monto: number
  monto1?: number | null
  monto2?: number | null
  monto3?: number | null
  ctaActPag?: number | null
  fechaAsamblea?: string | Date | null
  fechaVencimiento?: string | Date | null
  mes?: string
  fecUltPagCcap?: string | Date | null
  fechaUltimoPago: string | Date | null
  mesPasado?: string | null
  fechaVencimientoPasado?: string | Date | null
  // Fec_1raAsamb y Fec_Inscripcion de la tabla de BigQuery seleccionada.
  fecha1raAsamblea?: string | Date | null
  fechaInscripcion?: string | Date | null
}

export interface Campaign {
  id: string
  name: string
  templateId: string | null
  databaseName: string
  sendMode?: 'M0' | 'M1' | null
  segmentFilters: {
    segmento?: string | string[]
    estrategia?: string | string[]
    frente?: string | string[]
    rangoMonto?: string | string[]
    fecha1raAsamblea?: string | string[]
  }
  variableMappings: {
    [variablePlaceholder: string]: string
  }
  totalContacts: number
  createdAt: Date
  status: 'draft' | 'scheduled' | 'sending' | 'completed' | 'failed'
}

export interface ContactabilityMetrics {
  total: number
  // Acumulados (un leído también cuenta como entregado y enviado). Sirven para
  // el funnel y las tasas, pero se solapan entre sí.
  sent: number
  delivered: number
  read: number
  failed: number
  // Excluyentes: cada contacto cae en un solo balde y
  // sentOnly + deliveredOnly + read + failed + pending = total.
  sentOnly: number
  deliveredOnly: number
  pending: number
  deliveryRate: number
  readRate: number
  failureRate: number
}

export interface CampaignDetail extends Campaign {
  template: Template
  contacts: CampaignContact[]
  metrics: ContactabilityMetrics
}

export interface BigQueryDatabase {
  id: string
  name: string
}

export interface BigQueryColumn {
  name: string
  type: string
}

export interface BigQueryContactsPayload {
  columns: BigQueryColumn[]
  contacts: CampaignContact[]
}

export type CampaignSource = 'bigquery' | 'excel'

export type GestionType = 'gestion_m0' | 'gestion_cobranza'

// Etapa del Bot Educador a la que va la campaña (`campaigns.etapa_bot`). El bot
// atiende a quien le responda a una campaña marcada; sin marca, no la toma.
// Los valores los fija el check `ck_campaigns_etapa_bot` de la base.
export type EtapaBot = 'PRE_ADMISION' | 'ADMISION'

export interface CreateCampaignPayload {
  name: string
  templateId?: string | null
  source?: CampaignSource
  databaseName: string
  segmentFilters: {
    segmento?: string | string[]
    estrategia?: string | string[]
    frente?: string | string[]
    rangoMonto?: string | string[]
    // Fechas "YYYY-MM-DD" de Fec_1raAsamb (fecha de 1ra asamblea).
    fecha1raAsamblea?: string | string[]
  }
  variableMappings: {
    [variablePlaceholder: string]: string
  }
  contacts: CampaignContact[]
  // Tipo de gestión usado al consultar BigQuery — se persiste para poder
  // reconstruir la consulta el día del envío cuando refreshOnSend es true.
  gestionType?: GestionType
  // "Usar base actualizada del día de envío": si es true, el scheduler
  // re-consulta BigQuery el día del envío en vez de usar la foto de creación.
  refreshOnSend?: boolean
  // Fechas manuales ("YYYY-MM-DD"): si vienen, sobrescriben la fecha que
  // BigQuery derivó de `ciclos_pago` para todos los contactos de la campaña.
  manualDates?: ManualCampaignDates
  // Pre-admisión o Admisión del Bot Educador. Sin valor, la campaña no va al bot.
  etapaBot?: EtapaBot | null
}

// Sobrescritura manual de fechas. Cada campo es "YYYY-MM-DD" o null (= usar el
// valor que trae el contacto desde BigQuery/Excel).
export interface ManualCampaignDates {
  fechaVencimiento?: string | null
  fechaAsamblea?: string | null
}
