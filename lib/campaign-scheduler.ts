import { Prisma } from '@prisma/client'

import { queryBigQueryContacts, queryBigQueryContactsCobranza } from '@/lib/bigquery'
import { freezeCampaignContacts } from '@/lib/campaign-contacts'
import { excludeForBot } from '@/lib/exclusiones-bot'
import { sendCampaignFailedEmail } from '@/lib/email'
import { applyManualDates } from '@/lib/manual-dates'
import { prisma } from '@/lib/prisma'
import { parseFilterValue } from '@/lib/segment-filters'

type SendScheduledCampaignResult = {
  campaignId: string
  status: 'sent' | 'skipped' | 'failed'
  error?: string
}

function getCampaignSenderBaseUrl() {
  const value = process.env.CLOUD_RUN_API_URL || process.env.NEXT_PUBLIC_API_URL
  if (!value || value.includes('your-cloud-run-url.run.app')) {
    throw new Error('Configura CLOUD_RUN_API_URL o NEXT_PUBLIC_API_URL para disparar envios.')
  }
  return value.replace(/\/$/, '')
}

async function triggerCampaignSend(campaignId: string) {
  const baseUrl = getCampaignSenderBaseUrl()
  const response = await fetch(`${baseUrl}/api/campaigns/${campaignId}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  })

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`Send API respondio ${response.status}: ${text || response.statusText}`)
  }
}

type DueCampaign = {
  id: string
  nombre: string
  refreshOnSend: boolean
  gestionType: string | null
  databaseName: string
  segmentoFilter: string | null
  estrategiaFilter: string | null
  frenteFilter: string | null
  rangoMontoFilter: string | null
  fecha1raAsambleaFilter: string | null
  fechaVencimientoManual: Date | null
  fechaAsambleaManual: Date | null
  etapa_bot: string | null
}

// Date (columna @db.Date, guardada en UTC) -> "YYYY-MM-DD", el formato que
// esperan los contactos.
function toDateString(value: Date | null) {
  return value ? value.toISOString().slice(0, 10) : null
}

/**
 * Reescribe las fechas manuales de la campaña sobre sus clientes, justo antes
 * de disparar el envío.
 *
 * Hace falta porque `clientes` es una tabla global compartida entre campañas:
 * entre la creación de una campaña programada y su envío, otra campaña puede
 * haber tocado los mismos clientes desde BigQuery y pisado la fecha que el
 * usuario fijó a mano. El motor de envío arma los {{n}} leyendo `clientes`, así
 * que esta pasada es la que garantiza que el mensaje salga con la fecha manual.
 *
 * Es idempotente y no hace nada si la campaña no tiene fechas manuales.
 */
async function applyManualDatesToClientes(campaign: DueCampaign): Promise<void> {
  const data: Prisma.ClienteUncheckedUpdateManyInput = {}

  if (campaign.fechaVencimientoManual) {
    data.fechaVencimiento = campaign.fechaVencimientoManual
  }
  if (campaign.fechaAsambleaManual) {
    data.fechaAsamblea = campaign.fechaAsambleaManual
  }

  if (Object.keys(data).length === 0) {
    return
  }

  await prisma.cliente.updateMany({
    where: { campaignContacts: { some: { campaignId: campaign.id } } },
    data,
  })
}

// Para campañas con "base actualizada del día de envío": re-consulta BigQuery
// con los filtros guardados y reemplaza los contactos congelados por la base
// fresca de hoy. Devuelve cuántos contactos quedaron. Si devuelve 0, el caller
// debe marcar la campaña como fallida.
async function refreshCampaignContacts(campaign: DueCampaign): Promise<number> {
  const segmento = parseFilterValue(campaign.segmentoFilter)
  const estrategia = parseFilterValue(campaign.estrategiaFilter)
  const frente = parseFilterValue(campaign.frenteFilter)
  const rangoMonto = parseFilterValue(campaign.rangoMontoFilter)
  const fecha1raAsamblea = parseFilterValue(campaign.fecha1raAsambleaFilter)
  const filters = {
    segmento: segmento.length > 0 ? segmento : undefined,
    estrategia: estrategia.length > 0 ? estrategia : undefined,
    frente: frente.length > 0 ? frente : undefined,
    rangoMonto: rangoMonto.length > 0 ? rangoMonto : undefined,
    fecha1raAsamblea: fecha1raAsamblea.length > 0 ? fecha1raAsamblea : undefined,
  }

  const payload =
    campaign.gestionType === 'gestion_cobranza'
      ? await queryBigQueryContactsCobranza(campaign.databaseName, filters)
      : await queryBigQueryContacts(campaign.databaseName, filters)

  // La base es nueva, pero las fechas que el usuario fijó a mano al crear la
  // campaña siguen mandando sobre las que BigQuery deriva de `ciclos_pago`.
  let contacts = applyManualDates(payload.contacts, {
    fechaVencimiento: toDateString(campaign.fechaVencimientoManual),
    fechaAsamblea: toDateString(campaign.fechaAsambleaManual),
  })

  // Igual que al crearla: si va al Bot Educador, fuera los marcados como retiro
  // y, en Pre-admisión, los que ya tienen un contrato en Admisión.
  const etapaBot = campaign.etapa_bot === 'PRE_ADMISION' || campaign.etapa_bot === 'ADMISION' ? campaign.etapa_bot : null
  let excluidosBot: Prisma.InputJsonValue | typeof Prisma.DbNull = Prisma.DbNull
  if (etapaBot) {
    const { kept, excluded } = await excludeForBot(contacts, etapaBot)
    contacts = kept
    excluidosBot = excluded as unknown as Prisma.InputJsonValue
  }

  const linked = await prisma.$transaction(
    async (tx) => {
      const count = await freezeCampaignContacts(tx, campaign.id, contacts, {
        isExcelSource: false,
        replace: true,
      })
      await tx.campaign.update({
        where: { id: campaign.id },
        data: { totalContacts: count, excluidos_bot: excluidosBot },
      })
      return count
    },
    { timeout: 180000, maxWait: 15000 },
  )

  return linked
}

export async function sendDueScheduledCampaigns(limit = 5) {
  const now = new Date()

  const dueCampaigns = await prisma.campaign.findMany({
    where: {
      status: 'scheduled',
      scheduledAt: { lte: now },
      startedAt: null,
    },
    orderBy: { scheduledAt: 'asc' },
    take: limit,
    select: {
      id: true,
      nombre: true,
      refreshOnSend: true,
      gestionType: true,
      databaseName: true,
      segmentoFilter: true,
      estrategiaFilter: true,
      frenteFilter: true,
      rangoMontoFilter: true,
      fecha1raAsambleaFilter: true,
      fechaVencimientoManual: true,
      fechaAsambleaManual: true,
      etapa_bot: true,
    },
  })

  const results: SendScheduledCampaignResult[] = []

  for (const campaign of dueCampaigns) {
    const claimed = await prisma.campaign.updateMany({
      where: {
        id: campaign.id,
        status: 'scheduled',
        scheduledAt: { lte: now },
        startedAt: null,
      },
      data: {
        startedAt: new Date(),
      },
    })

    if (claimed.count === 0) {
      results.push({ campaignId: campaign.id, status: 'skipped' })
      continue
    }

    try {
      // Base actualizada del día de envío: re-consultar BigQuery y reemplazar
      // los contactos congelados por la base fresca de hoy.
      if (campaign.refreshOnSend) {
        const count = await refreshCampaignContacts(campaign)

        if (count === 0) {
          // La base del día no arrojó contactos: marcar como fallida y avisar.
          await prisma.campaign.update({
            where: { id: campaign.id },
            data: { status: 'failed', finishedAt: new Date() },
          })

          await sendCampaignFailedEmail({
            campaignId: campaign.id,
            campaignName: campaign.nombre,
            reason: 'La base actualizada del día de envío no arrojó contactos (0 destinatarios).',
            failedAt: new Date(),
          }).catch((err) => {
            console.error(`[CampaignScheduler] Error notificando fallo ${campaign.id}:`, err)
          })

          results.push({
            campaignId: campaign.id,
            status: 'failed',
            error: '0 contactos en la base del día de envío',
          })
          continue
        }
      }

      // Siempre, con o sin refresco: las fechas manuales mandan sobre lo que
      // haya quedado en `clientes` desde que se creó la campaña.
      await applyManualDatesToClientes(campaign)

      await triggerCampaignSend(campaign.id)
      results.push({ campaignId: campaign.id, status: 'sent' })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Error desconocido'
      // Error recuperable (BigQuery caído, Cloud Run no responde): liberar el
      // claim para reintentar en el siguiente tick.
      await prisma.campaign.update({
        where: { id: campaign.id },
        data: {
          startedAt: null,
        },
      })
      results.push({ campaignId: campaign.id, status: 'failed', error: message })
    }
  }

  return {
    checkedAt: now.toISOString(),
    dueCount: dueCampaigns.length,
    results,
  }
}
